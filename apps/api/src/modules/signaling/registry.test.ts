/**
 * Unit tests for the connection registry and the connection handler
 * (R5.6, R5.7, R5.12, R14.4).
 */
import { RATE_LIMIT_BURST } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../infrastructure/logger';
import type { SessionInfo } from '../auth/session';
import { createSignalingConnectionHandler, type SignalingConnection } from './connection';
import { POLICY_CLOSE } from './inbound';
import { createConnectionRegistry, REPLACED_CLOSE, type ConnectionLease } from './registry';

/** In-memory socket double that records closes; closing does not call back by itself. */
function fakeConn() {
  const closes: { code?: number; reason?: string }[] = [];
  let open = true;
  const conn: SignalingConnection = {
    send: () => undefined,
    close: (code, reason) => {
      closes.push({ code, reason });
      open = false;
    },
    isOpen: () => open,
  };
  return { conn, closes };
}

const PONG = JSON.stringify({ v: 1, type: 'pong' });
const session = (userId: string): SessionInfo => ({
  userId,
  email: `${userId}@example.com`,
  expiresAt: new Date(Date.now() + 60_000),
});

describe('connection registry', () => {
  it('replaces an older socket: new generation, old closed with 4000 replaced and released once', () => {
    const disconnected: ConnectionLease[] = [];
    const registry = createConnectionRegistry({ onTesterDisconnected: (lease) => disconnected.push(lease) });
    const a = fakeConn();
    const b = fakeConn();
    const first = registry.register('t1', a.conn);
    const releases: string[] = [];
    first.onRelease((cause) => releases.push(cause));

    const second = registry.register('t1', b.conn);

    expect(second.generation).toBeGreaterThan(first.generation);
    expect(a.closes).toEqual([{ code: REPLACED_CLOSE.code, reason: REPLACED_CLOSE.reason }]);
    expect(b.closes).toEqual([]);
    expect(releases).toEqual(['replaced']);
    expect(registry.isCurrent('t1', first.generation)).toBe(false);
    expect(second.isCurrent()).toBe(true);
    expect(disconnected).toEqual([]);
  });

  it('unregister is compare-and-delete: a stale generation changes nothing', () => {
    const disconnected: ConnectionLease[] = [];
    const registry = createConnectionRegistry({ onTesterDisconnected: (lease) => disconnected.push(lease) });
    const first = registry.register('t1', fakeConn().conn);
    const second = registry.register('t1', fakeConn().conn);

    expect(registry.unregister('t1', first.generation)).toBe(false);
    expect(registry.current('t1')).toBe(second);
    expect(second.isReleased()).toBe(false);
    expect(disconnected).toEqual([]);
  });

  it('closing the current socket releases connection state, then the tester', () => {
    const order: string[] = [];
    const registry = createConnectionRegistry({ onTesterDisconnected: () => order.push('tester') });
    const lease = registry.register('t1', fakeConn().conn);
    lease.onRelease((cause) => order.push(`conn:${cause}`));

    expect(registry.unregister('t1', lease.generation)).toBe(true);
    expect(registry.unregister('t1', lease.generation)).toBe(false);
    expect(order).toEqual(['conn:closed', 'tester']);
    expect(registry.size).toBe(0);
    // A cleanup attached after release runs immediately.
    lease.onRelease((cause) => order.push(`late:${cause}`));
    expect(order.at(-1)).toBe('late:closed');
  });

  it('never reuses a generation after a tester fully disconnected', () => {
    const registry = createConnectionRegistry();
    const first = registry.register('t1', fakeConn().conn);
    registry.unregister('t1', first.generation);
    const next = registry.register('t1', fakeConn().conn);
    expect(next.generation).not.toBe(first.generation);
    expect(registry.isCurrent('t1', first.generation)).toBe(false);
  });

  it('testerIds and isOnline follow register, replace and unregister', () => {
    const registry = createConnectionRegistry();
    expect(registry.testerIds()).toEqual([]);
    expect(registry.isOnline('t1')).toBe(false);

    const first = registry.register('t1', fakeConn().conn);
    const other = registry.register('t2', fakeConn().conn);
    expect([...registry.testerIds()].sort()).toEqual(['t1', 't2']);
    expect(registry.isOnline('t1')).toBe(true);
    expect(registry.isOnline('t3')).toBe(false);

    // A replacing socket keeps the tester online exactly once.
    const second = registry.register('t1', fakeConn().conn);
    expect([...registry.testerIds()].sort()).toEqual(['t1', 't2']);

    // A stale unregister changes nothing; the current one removes the tester.
    registry.unregister('t1', first.generation);
    expect(registry.isOnline('t1')).toBe(true);
    registry.unregister('t1', second.generation);
    expect(registry.isOnline('t1')).toBe(false);
    expect(registry.testerIds()).toEqual(['t2']);

    // The returned list is a snapshot, not live state.
    const snapshot = registry.testerIds();
    registry.unregister('t2', other.generation);
    expect(snapshot).toEqual(['t2']);
    expect(registry.size).toBe(0);
  });

  it('keeps running release callbacks when one throws', () => {
    const errors: unknown[] = [];
    const registry = createConnectionRegistry({ onCallbackError: (error) => errors.push(error) });
    const lease = registry.register('t1', fakeConn().conn);
    let ran = false;
    lease.onRelease(() => {
      throw new Error('boom');
    });
    lease.onRelease(() => (ran = true));
    registry.unregister('t1', lease.generation);
    expect(ran).toBe(true);
    expect(errors).toHaveLength(1);
  });
});

describe('signaling connection handler', () => {
  function setup() {
    const disconnected: ConnectionLease[] = [];
    const registry = createConnectionRegistry({ onTesterDisconnected: (lease) => disconnected.push(lease) });
    const delivered: { generation: number; data: unknown }[] = [];
    const handler = createSignalingConnectionHandler({
      registry,
      logger: createLogger({ sink: () => undefined }),
      dispatch: (lease, message) => delivered.push({ generation: lease.generation, data: message }),
      onPong: (lease) => delivered.push({ generation: lease.generation, data: { v: 1, type: 'pong' } }),
    });
    return { registry, handler, delivered, disconnected };
  }

  it('stale onClose and onMessage of a replaced socket do not touch the new connection', () => {
    const { registry, handler, delivered, disconnected } = setup();
    const a = fakeConn();
    const b = fakeConn();
    handler.onOpen(a.conn, session('t1'), new Headers());
    handler.onOpen(b.conn, session('t1'), new Headers());
    const current = registry.current('t1');
    expect(current?.conn).toBe(b.conn);
    expect(a.closes[0]?.code).toBe(4000);

    // The old socket's callbacks arrive after the replacement.
    handler.onMessage(a.conn, PONG);
    handler.onClose(a.conn, REPLACED_CLOSE.code, REPLACED_CLOSE.reason);

    expect(delivered).toEqual([]);
    expect(registry.current('t1')).toBe(current);
    expect(current?.isReleased()).toBe(false);
    expect(disconnected).toEqual([]);

    handler.onMessage(b.conn, PONG);
    expect(delivered).toEqual([{ generation: current?.generation, data: { v: 1, type: 'pong' } }]);
  });

  it('current socket close unregisters and disconnects the tester; later frames are ignored', () => {
    const { registry, handler, delivered, disconnected } = setup();
    const a = fakeConn();
    handler.onOpen(a.conn, session('t1'), new Headers());
    handler.onClose(a.conn, 1006, '');
    handler.onMessage(a.conn, PONG);

    expect(registry.size).toBe(0);
    expect(disconnected.map((lease) => lease.testerId)).toEqual(['t1']);
    expect(delivered).toEqual([]);
  });

  it('a synchronous onClose fired while the old socket is being replaced is stale', () => {
    const { registry, handler, disconnected } = setup();
    const a = fakeConn();
    // Some runtimes call the close handler synchronously from close().
    const closeA = a.conn.close;
    a.conn.close = (code, reason) => {
      closeA(code, reason);
      handler.onClose(a.conn, code ?? 1005, reason ?? '');
    };
    const b = fakeConn();
    handler.onOpen(a.conn, session('t1'), new Headers());
    handler.onOpen(b.conn, session('t1'), new Headers());
    expect(a.closes).toEqual([{ code: REPLACED_CLOSE.code, reason: REPLACED_CLOSE.reason }]);
    expect(registry.current('t1')?.conn).toBe(b.conn);
    expect(registry.current('t1')?.isReleased()).toBe(false);
    expect(disconnected).toEqual([]);
  });
  it('does not close a replaced socket that is already closing', () => {
    const registry = createConnectionRegistry();
    const a = fakeConn();
    registry.register('t1', a.conn);
    a.conn.close(1001, 'going away');
    registry.register('t1', fakeConn().conn);
    expect(a.closes).toEqual([{ code: 1001, reason: 'going away' }]);
  });
  it('keeps testers independent', () => {
    const { registry, handler, disconnected } = setup();
    const a = fakeConn();
    const b = fakeConn();
    handler.onOpen(a.conn, session('t1'), new Headers());
    handler.onOpen(b.conn, session('t2'), new Headers());
    expect(a.closes).toEqual([]);
    handler.onClose(a.conn, 1000, '');
    expect(registry.current('t2')?.conn).toBe(b.conn);
    expect(disconnected.map((lease) => lease.testerId)).toEqual(['t1']);
  });
});
describe('signaling connection handler rate limiting', () => {
  function setup() {
    let t = 0;
    const disconnected: ConnectionLease[] = [];
    const registry = createConnectionRegistry({ onTesterDisconnected: (lease) => disconnected.push(lease) });
    let pongs = 0;
    const handler = createSignalingConnectionHandler({
      registry,
      logger: createLogger({ sink: () => undefined }),
      onPong: () => pongs++,
      now: () => t,
    });
    return { registry, handler, disconnected, pongs: () => pongs, advance: (ms: number) => (t += ms) };
  }
  const flood = (handler: ReturnType<typeof setup>['handler'], conn: SignalingConnection, count: number) => {
    for (let i = 0; i < count; i++) handler.onMessage(conn, PONG);
  };
  it('a replacing socket starts with a fresh limiter, not the replaced socket\'s violation', () => {
    const ctx = setup();
    const a = fakeConn();
    ctx.handler.onOpen(a.conn, session('t1'), new Headers());
    flood(ctx.handler, a.conn, RATE_LIMIT_BURST + 1); // first violation on the old socket
    const b = fakeConn();
    ctx.handler.onOpen(b.conn, session('t1'), new Headers());
    flood(ctx.handler, b.conn, RATE_LIMIT_BURST + 1);
    expect(ctx.pongs()).toBe(RATE_LIMIT_BURST * 2);
    // Only a first violation on the new socket: no policy close.
    expect(b.closes).toEqual([]);
  });
  it('a repeat violation closes with 4008; its onClose releases the tester', () => {
    const ctx = setup();
    const a = fakeConn();
    ctx.handler.onOpen(a.conn, session('t1'), new Headers());
    flood(ctx.handler, a.conn, RATE_LIMIT_BURST + 1);
    ctx.advance(50);
    flood(ctx.handler, a.conn, 2);
    expect(a.closes).toEqual([POLICY_CLOSE]);
    ctx.handler.onClose(a.conn, POLICY_CLOSE.code, POLICY_CLOSE.reason);
    expect(ctx.registry.size).toBe(0);
    expect(ctx.disconnected.map((lease) => lease.testerId)).toEqual(['t1']);
    // A new socket after the close is limited independently.
    const b = fakeConn();
    ctx.handler.onOpen(b.conn, session('t1'), new Headers());
    flood(ctx.handler, b.conn, RATE_LIMIT_BURST);
    expect(b.closes).toEqual([]);
    expect(ctx.pongs()).toBe(RATE_LIMIT_BURST * 2 + 1);
  });
});
