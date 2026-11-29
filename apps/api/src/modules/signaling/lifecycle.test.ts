/**
 * Sanity tests for `hello`, heartbeat and session revalidation (R3.11, R5.8)
 * with fake timers and in-memory sockets.
 */
import { HEARTBEAT_INTERVAL_MS, SESSION_CLOSE_DEADLINE_MS, type HelloState } from '@josschat/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../infrastructure/logger';
import type { SessionInfo } from '../auth/session';
import { createSignalingConnectionHandler, type SignalingConnection } from './connection';
import { createSignalingLifecycle, HEARTBEAT_CLOSE, INTERNAL_CLOSE, UNAUTHORIZED_CLOSE } from './lifecycle';
import { createConnectionRegistry } from './registry';

function fakeConn() {
  const sent: { type: string; [key: string]: unknown }[] = [];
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
  return { conn, sent, closes, pings: () => sent.filter((message) => message.type === 'ping').length };
}

const PONG = JSON.stringify({ v: 1, type: 'pong' });
const COOKIE = 'better-auth.session_token=abc';

function upgradeHeaders(): Headers {
  return new Headers({ cookie: COOKIE, origin: 'http://localhost:5173', 'user-agent': 'test' });
}

function setup(overrides: { relayAvailable?: boolean; helloState?: HelloState } = {}) {
  const expiresAt = new Date(Date.now() + 24 * 3_600_000);
  const session: SessionInfo = { userId: 't1', email: 't1@example.com', expiresAt };
  let liveSession: SessionInfo | null = session;
  let enabled = true;
  let lookupError = false;
  const lookups: Headers[] = [];
  const registry = createConnectionRegistry();
  const lifecycle = createSignalingLifecycle({
    logger: createLogger({ sink: () => undefined }),
    ice: { relayAvailable: overrides.relayAvailable ?? false },
    getSession: async (headers) => {
      lookups.push(headers);
      if (lookupError) throw new Error('db down');
      return liveSession;
    },
    isAccountEnabled: () => enabled,
    ...(overrides.helloState === undefined ? {} : { getHelloState: () => overrides.helloState as HelloState }),
  });
  const handler = createSignalingConnectionHandler({
    registry,
    logger: createLogger({ sink: () => undefined }),
    onAccepted: lifecycle.onAccepted,
    onPong: lifecycle.onPong,
  });
  const open = () => {
    const socket = fakeConn();
    handler.onOpen(socket.conn, session, upgradeHeaders());
    return socket;
  };
  return {
    handler,
    registry,
    session,
    lookups,
    open,
    revoke: () => (liveSession = null),
    disable: () => (enabled = false),
    failLookups: () => (lookupError = true),
  };
}

describe('signaling lifecycle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends hello first with relayAvailable and the default idle state', () => {
    const socket = setup().open();
    expect(socket.sent).toEqual([{ v: 1, type: 'hello', relayAvailable: false, state: { kind: 'idle' } }]);
  });

  it('reports the injected hello state and relay availability', () => {
    const state: HelloState = { kind: 'resumable', matchId: 'm_0123456789abcdef', role: 'offerer' };
    const socket = setup({ relayAvailable: true, helloState: state }).open();
    expect(socket.sent[0]).toMatchObject({ type: 'hello', relayAvailable: true, state });
  });

  it('pings every interval and stays open while pongs arrive', async () => {
    const ctx = setup();
    const socket = ctx.open();
    for (let i = 1; i <= 5; i++) {
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
      expect(socket.pings()).toBe(i);
      ctx.handler.onMessage(socket.conn, PONG);
    }
    expect(socket.closes).toEqual([]);
  });

  it('closes after two consecutive missed pongs, not after one', async () => {
    const ctx = setup();
    const socket = ctx.open();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS); // ping 1, unanswered
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS); // missed 1, ping 2
    ctx.handler.onMessage(socket.conn, PONG); // resets the count
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS); // ping 3
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS); // missed 1, ping 4
    expect(socket.closes).toEqual([]);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS); // missed 2
    expect(socket.closes).toEqual([HEARTBEAT_CLOSE]);
    expect(socket.pings()).toBe(4);
  });

  it('closes with 4001 within 60 s of session revocation and re-checks with the cookie only', async () => {
    const ctx = setup();
    const socket = ctx.open();
    ctx.revoke();
    await vi.advanceTimersByTimeAsync(SESSION_CLOSE_DEADLINE_MS);
    expect(socket.closes).toEqual([UNAUTHORIZED_CLOSE]);
    expect([...(ctx.lookups[0]?.entries() ?? [])]).toEqual([['cookie', COOKIE]]);
  });

  it('closes with 4001 when the account becomes disabled', async () => {
    const ctx = setup();
    const socket = ctx.open();
    ctx.disable();
    await vi.advanceTimersByTimeAsync(SESSION_CLOSE_DEADLINE_MS);
    expect(socket.closes).toEqual([UNAUTHORIZED_CLOSE]);
  });

  it('closes with 4001 once the session has expired, without a lookup', async () => {
    const ctx = setup();
    const socket = ctx.open();
    vi.setSystemTime(ctx.session.expiresAt);
    await vi.advanceTimersByTimeAsync(SESSION_CLOSE_DEADLINE_MS);
    expect(socket.closes).toEqual([UNAUTHORIZED_CLOSE]);
    expect(ctx.lookups).toEqual([]);
  });

  it('fails closed with a non-terminal code when the session check throws', async () => {
    const ctx = setup();
    const socket = ctx.open();
    ctx.failLookups();
    await vi.advanceTimersByTimeAsync(SESSION_CLOSE_DEADLINE_MS);
    expect(socket.closes).toEqual([INTERNAL_CLOSE]);
  });

  it("a replaced socket's timers never act and are cleared", async () => {
    const ctx = setup();
    const first = ctx.open();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS / 2);
    const second = ctx.open();
    expect(first.closes).toEqual([{ code: 4000, reason: 'replaced' }]);
    const firstPings = first.pings();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS * 2);
    expect(first.pings()).toBe(firstPings);
    expect(first.closes).toHaveLength(1);
    // The current socket runs its own heartbeat from its own open time.
    expect(second.pings()).toBe(2);
    expect(second.closes).toEqual([]);
    expect(vi.getTimerCount()).toBe(2);
    // The replaced socket's late onClose leaves the current socket's timers running.
    ctx.handler.onClose(first.conn, 4000, 'replaced');
    expect(vi.getTimerCount()).toBe(2);
    ctx.handler.onMessage(second.conn, PONG);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(second.pings()).toBe(3);
    expect(second.closes).toEqual([]);
  });

  it('clears all timers when the current socket closes', async () => {
    const ctx = setup();
    const socket = ctx.open();
    expect(vi.getTimerCount()).toBe(2);
    ctx.handler.onClose(socket.conn, 1000, '');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(SESSION_CLOSE_DEADLINE_MS * 2);
    expect(socket.sent).toHaveLength(1);
  });

  it('ignores a session result that arrives after the socket was replaced', async () => {
    const ctx = setup();
    const first = ctx.open();
    ctx.revoke();
    // Start the check, then replace the socket before the lookup resolves.
    vi.advanceTimersByTime(SESSION_CLOSE_DEADLINE_MS / 2);
    const second = ctx.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.closes).toEqual([{ code: 4000, reason: 'replaced' }]);
    expect(second.closes).toEqual([]);
  });
});
