/**
 * Connection registry (R5.7, R5.12, R14.4): `testerId → { conn, generation }`.
 *
 * Every accepted Signaling_Socket gets a `ConnectionLease` carrying its socket
 * generation. A newer socket for the same Tester replaces the older one, which
 * is closed with `Replaced_Close` (4000 `replaced`). Every socket callback
 * must check `isCurrent(testerId, generation)` before acting, and `unregister`
 * is compare-and-delete by generation, so callbacks of a replaced or closed
 * socket can never touch the Tester's current connection or Match.
 *
 * Generations come from one registry-wide counter, so they never repeat for a
 * Tester even after the Tester's entry was removed. A per-tester counter that
 * restarted at 1 would let a late callback of an old socket match a new one.
 *
 * Release has two levels:
 * - Per connection (`lease.onRelease`): rate-limit state, heartbeat timer and
 *   other socket-scoped resources. Runs exactly once, when the socket is
 *   replaced or closes.
 * - Per Tester (`onTesterDisconnected`): queue entry and Matchmaker
 *   disconnect/grace. Runs only when the Tester's current socket closes, never
 *   for a replaced socket, because the Tester continues on the newer socket.
 */
import type { SignalingConnection } from './connection';

/** Close code and reason sent to a socket replaced by a newer one of the same Tester (R5.7). */
export const REPLACED_CLOSE = { code: 4000, reason: 'replaced' } as const;

export type ReleaseCause = 'replaced' | 'closed';

export type ReleaseCallback = (cause: ReleaseCause) => void;

/** One registered socket. Handlers keep it for the socket's lifetime. */
export interface ConnectionLease {
  readonly testerId: string;
  readonly generation: number;
  readonly conn: SignalingConnection;
  /** True while this socket is the Tester's current connection. */
  isCurrent(): boolean;
  /** True once the socket was replaced or closed and its release callbacks ran. */
  isReleased(): boolean;
  /**
   * Registers a socket-scoped cleanup (rate limiter, heartbeat timer). Runs
   * once on replace or close; runs immediately when the lease is already released.
   */
  onRelease(callback: ReleaseCallback): void;
}

export interface ConnectionRegistryOptions {
  /**
   * The Tester's current socket closed without being replaced: release the
   * queue entry and notify the Matchmaker (Reconnect_Grace). Never called for
   * a replaced socket or a stale close.
   */
  readonly onTesterDisconnected?: (lease: ConnectionLease) => void;
  /** A release callback threw. Other callbacks still run. Must not log message data. */
  readonly onCallbackError?: (error: unknown, lease: ConnectionLease) => void;
}

export interface ConnectionRegistry {
  /**
   * Registers a new socket as the Tester's current connection. A previous
   * socket of the Tester is released (`replaced`) and closed with `REPLACED_CLOSE`.
   */
  register(testerId: string, conn: SignalingConnection): ConnectionLease;
  /** True when `generation` is the Tester's current socket generation. */
  isCurrent(testerId: string, generation: number): boolean;
  /** The Tester's current lease, if any. */
  current(testerId: string): ConnectionLease | undefined;
  /**
   * Compare-and-delete: removes the entry only when `generation` is current,
   * then releases the lease (`closed`) and calls `onTesterDisconnected`.
   * Returns false and changes nothing for a stale generation.
   */
  unregister(testerId: string, generation: number): boolean;
  /** Number of Testers with a current socket. */
  readonly size: number;
  /** Ids of Testers with a current socket. Read-only snapshot; no new state. */
  testerIds(): readonly string[];
  /** True when the Tester has a current socket. */
  isOnline(testerId: string): boolean;
}

interface LeaseRecord extends ConnectionLease {
  release(cause: ReleaseCause): void;
}

export function createConnectionRegistry(options: ConnectionRegistryOptions = {}): ConnectionRegistry {
  const { onTesterDisconnected, onCallbackError } = options;
  const entries = new Map<string, LeaseRecord>();
  let nextGeneration = 1;

  const isCurrent = (testerId: string, generation: number): boolean =>
    entries.get(testerId)?.generation === generation;

  function safely(lease: ConnectionLease, run: () => void): void {
    try {
      run();
    } catch (error) {
      onCallbackError?.(error, lease);
    }
  }

  function createLease(testerId: string, conn: SignalingConnection): LeaseRecord {
    const generation = nextGeneration++;
    const callbacks: ReleaseCallback[] = [];
    let releasedCause: ReleaseCause | null = null;
    const lease: LeaseRecord = {
      testerId,
      generation,
      conn,
      isCurrent: () => isCurrent(testerId, generation),
      isReleased: () => releasedCause !== null,
      onRelease(callback) {
        if (releasedCause !== null) {
          const cause = releasedCause;
          safely(lease, () => callback(cause));
          return;
        }
        callbacks.push(callback);
      },
      release(cause) {
        if (releasedCause !== null) return;
        releasedCause = cause;
        for (const callback of callbacks.splice(0)) safely(lease, () => callback(cause));
      },
    };
    return lease;
  }

  return {
    register(testerId, conn) {
      const previous = entries.get(testerId);
      const lease = createLease(testerId, conn);
      // The new entry is in place before the old socket is touched, so even a
      // synchronous close callback of the old socket sees itself as stale.
      entries.set(testerId, lease);
      if (previous !== undefined) {
        previous.release('replaced');
        if (previous.conn.isOpen()) {
          safely(previous, () => previous.conn.close(REPLACED_CLOSE.code, REPLACED_CLOSE.reason));
        }
      }
      return lease;
    },

    isCurrent,

    current: (testerId) => entries.get(testerId),

    unregister(testerId, generation) {
      const lease = entries.get(testerId);
      if (lease === undefined || lease.generation !== generation) return false;
      entries.delete(testerId);
      lease.release('closed');
      if (onTesterDisconnected !== undefined) safely(lease, () => onTesterDisconnected(lease));
      return true;
    },

    get size() {
      return entries.size;
    },

    testerIds: () => [...entries.keys()],

    isOnline: (testerId) => entries.has(testerId),
  };
}
