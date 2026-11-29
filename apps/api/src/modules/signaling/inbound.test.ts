/**
 * Unit tests for the signaling rate limiter and inbound validation
 * (R5.4-R5.6, R14.4) with an injected clock.
 */
import { describe, expect, it } from 'vitest';
import { RATE_LIMIT_BURST, type ClientMessage } from '@josschat/shared';
import { createLogger } from '../../infrastructure/logger';
import type { SignalingConnection } from './connection';
import { createInboundMessageHandler, POLICY_CLOSE } from './inbound';
import { createSignalingRateLimiter, createTokenBucket } from './rateLimiter';
import { createConnectionRegistry } from './registry';

function fakeConn() {
  const sent: unknown[] = [];
  const closes: { code?: number; reason?: string }[] = [];
  let open = true;
  const conn: SignalingConnection = {
    send: (data) => sent.push(JSON.parse(data)),
    close: (code, reason) => {
      closes.push({ code, reason });
      open = false;
    },
    isOpen: () => open,
  };
  return { conn, sent, closes };
}

const PONG = JSON.stringify({ v: 1, type: 'pong' });

function setup() {
  let t = 0;
  const now = () => t;
  const registry = createConnectionRegistry();
  const dispatched: ClientMessage[] = [];
  const inbound = createInboundMessageHandler({
    logger: createLogger({ sink: () => undefined }),
    now,
    dispatch: (_lease, message) => dispatched.push(message),
  });
  const socket = fakeConn();
  const lease = registry.register('t1', socket.conn);
  return { registry, inbound, lease, socket, dispatched, advance: (ms: number) => (t += ms) };
}

describe('token bucket', () => {
  it('admits the burst, refills at the rate and caps at the burst', () => {
    let t = 0;
    const bucket = createTokenBucket({ ratePerSec: 20, burst: 40, now: () => t });
    for (let i = 0; i < 40; i++) expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
    t += 50; // one token at 20/s
    expect(bucket.tryTake()).toBe(true);
    expect(bucket.tryTake()).toBe(false);
    t += 60_000;
    let taken = 0;
    while (bucket.tryTake()) taken++;
    expect(taken).toBe(40);
  });

  it('counts one violation per run of rejected messages (reply only for the first); a second run within 10 s closes, after 10 s does not', () => {
    let t = 0;
    const limiter = createSignalingRateLimiter({ now: () => t, ratePerSec: 1, burst: 1 });
    expect(limiter.check()).toBe('allow');
    expect(limiter.check()).toBe('violation');
    expect(limiter.check()).toBe('discard');
    t += 1_000;
    expect(limiter.check()).toBe('allow');
    expect(limiter.check()).toBe('close');

    const later = createSignalingRateLimiter({ now: () => t, ratePerSec: 1, burst: 1 });
    later.check();
    expect(later.check()).toBe('violation');
    t += 10_001;
    expect(later.check()).toBe('allow');
    expect(later.check()).toBe('violation');
  });
  it('measures the 10 s window from the start of the previous violation, inclusive', () => {
    let t = 0;
    const limiter = createSignalingRateLimiter({ now: () => t, ratePerSec: 1, burst: 1 });
    limiter.check();
    expect(limiter.check()).toBe('violation'); // starts at t = 0
    // A long run of rejections stays one violation and does not move its start.
    t += 900;
    expect(limiter.check()).toBe('discard');
    t += 100; // refill ends the run
    expect(limiter.check()).toBe('allow');
    t = 10_000;
    expect(limiter.check()).toBe('allow');
    expect(limiter.check()).toBe('close');
  });
});

describe('inbound message handler', () => {
  it('dispatches valid messages and answers invalid ones with a typed error', () => {
    const { inbound, lease, socket, dispatched } = setup();
    inbound.handle(lease, PONG);
    // Binary frames arrive as ArrayBuffer from @hono/node-server.
    inbound.handle(lease, new TextEncoder().encode(PONG).buffer);
    inbound.handle(lease, '{not json');
    inbound.handle(lease, JSON.stringify({ v: 2, type: 'pong' }));
    inbound.handle(lease, JSON.stringify({ v: 1, type: 'pong', extra: true }));
    inbound.handle(lease, 'x'.repeat(16 * 1024 + 1));
    expect(dispatched).toEqual([
      { v: 1, type: 'pong' },
      { v: 1, type: 'pong' },
    ]);
    expect(socket.sent.map((m) => (m as { code: string }).code)).toEqual([
      'invalid-json',
      'unsupported-version',
      'schema',
      'oversize',
    ]);
    expect(socket.sent[0]).toMatchObject({ v: 1, type: 'error' });
  });

  it('discards excess with one rate-limited reply and closes with 4008 on a repeat', () => {
    const { inbound, lease, socket, dispatched, advance } = setup();
    for (let i = 0; i < RATE_LIMIT_BURST + 5; i++) inbound.handle(lease, PONG);
    expect(dispatched).toHaveLength(RATE_LIMIT_BURST);
    expect(socket.sent).toEqual([{ v: 1, type: 'error', code: 'rate-limited', message: 'Rate limited' }]);
    advance(50);
    inbound.handle(lease, PONG);
    inbound.handle(lease, PONG);
    expect(dispatched).toHaveLength(RATE_LIMIT_BURST + 1);
    expect(socket.closes).toEqual([POLICY_CLOSE]);
  });

  it('ignores every frame after the policy close, without further replies', () => {
    const { inbound, lease, socket, dispatched, advance } = setup();
    for (let i = 0; i < RATE_LIMIT_BURST + 1; i++) inbound.handle(lease, PONG);
    advance(50);
    inbound.handle(lease, PONG);
    inbound.handle(lease, PONG);
    expect(socket.closes).toEqual([POLICY_CLOSE]);
    const sentAtClose = socket.sent.length;
    advance(60_000);
    inbound.handle(lease, PONG);
    inbound.handle(lease, '{not json');
    expect(dispatched).toHaveLength(RATE_LIMIT_BURST + 1);
    expect(socket.sent).toHaveLength(sentAtClose);
    expect(socket.closes).toHaveLength(1);
  });
  it('a violation more than 10 s after the previous one replies again and keeps the socket open', () => {
    const { inbound, lease, socket, advance } = setup();
    for (let i = 0; i < RATE_LIMIT_BURST + 1; i++) inbound.handle(lease, PONG);
    advance(10_001);
    for (let i = 0; i < RATE_LIMIT_BURST + 1; i++) inbound.handle(lease, PONG);
    expect(socket.sent.map((m) => (m as { code: string }).code)).toEqual(['rate-limited', 'rate-limited']);
    expect(socket.closes).toEqual([]);
  });
  it('counts invalid frames against the rate limit and rejects unreadable frames as invalid-json', () => {
    const { inbound, lease, socket, dispatched } = setup();
    inbound.handle(lease, new Blob([PONG]));
    for (let i = 1; i < RATE_LIMIT_BURST; i++) inbound.handle(lease, '{not json');
    inbound.handle(lease, PONG);
    expect(dispatched).toEqual([]);
    const codes = socket.sent.map((m) => (m as { code: string }).code);
    expect(codes).toHaveLength(RATE_LIMIT_BURST + 1);
    expect(codes.slice(0, RATE_LIMIT_BURST).every((code) => code === 'invalid-json')).toBe(true);
    expect(codes.at(-1)).toBe('rate-limited');
  });
  it('releases limiter state with the lease and ignores non-current leases', () => {
    const { registry, inbound, lease, dispatched } = setup();
    inbound.handle(lease, PONG);
    expect(inbound.size).toBe(1);
    registry.unregister('t1', lease.generation);
    expect(inbound.size).toBe(0);
    inbound.handle(lease, PONG);
    expect(inbound.size).toBe(0);
    expect(dispatched).toHaveLength(1);
  });
});
