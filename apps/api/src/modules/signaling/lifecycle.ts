/**
 * Per-socket lifecycle after an accepted upgrade (R3.11, R5.8):
 * - `hello` with `relayAvailable` and the Tester's state, as the first message.
 * - Heartbeat: `ping` every `HEARTBEAT_INTERVAL_MS`; the socket is closed with
 *   `HEARTBEAT_CLOSE` after two consecutive pings without a `pong`.
 * - Session revalidation: the session cookie captured at upgrade is re-checked
 *   every `SESSION_RECHECK_INTERVAL_MS`. A revoked or expired session, or a
 *   disabled account, closes the socket with `UNAUTHORIZED_CLOSE` well within
 *   `SESSION_CLOSE_DEADLINE_MS`.
 *
 * All timers belong to the socket's lease and are cleared through
 * `lease.onRelease`, and every timer callback checks `lease.isCurrent()`, so a
 * replaced or closed socket's timers never act on the Tester's current connection.
 */
import {
  HEARTBEAT_INTERVAL_MS,
  PROTOCOL_VERSION,
  SESSION_CLOSE_DEADLINE_MS,
  serializeSignalingMessage,
  type HelloState,
  type ServerMessage,
} from '@josschat/shared';
import type { IceCredentialProvider } from '../../infrastructure/ice/iceCredentialProvider';
import type { Logger } from '../../infrastructure/logger';
import type { SessionInfo, SessionLookup } from '../auth/session';
import type { ConnectionLease } from './registry';

/** Close code and reason for a revoked or expired session or a disabled account (design close codes). */
export const UNAUTHORIZED_CLOSE = { code: 4001, reason: 'unauthorized' } as const;
/** Close code and reason after two consecutive unanswered heartbeats (R5.8). Non-terminal for the client. */
export const HEARTBEAT_CLOSE = { code: 4002, reason: 'heartbeat-timeout' } as const;
/** Close code when the session check itself fails; the client reconnects and the upgrade re-checks. */
export const INTERNAL_CLOSE = { code: 1011, reason: 'internal' } as const;

/** Consecutive unanswered pings that close the socket (R5.8). */
export const MAX_MISSED_PONGS = 2;
/**
 * Session re-check interval. Half the close deadline, so a revocation is seen
 * within 30 s plus one lookup, inside the 60 s of R3.11.
 */
export const SESSION_RECHECK_INTERVAL_MS = SESSION_CLOSE_DEADLINE_MS / 2;

/** Injectable interval timers (real `setInterval` by default, fakes in tests). */
export interface IntervalTimers {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const realTimers: IntervalTimers = {
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface SignalingLifecycleOptions {
  readonly logger: Logger;
  readonly ice: Pick<IceCredentialProvider, 'relayAvailable'>;
  /** Session lookup used for re-checks. Should not refresh the session, so an open tab cannot keep it alive. */
  readonly getSession: SessionLookup;
  /** False when the account is missing, banned or disabled. */
  readonly isAccountEnabled: (userId: string, now: Date) => boolean;
  /** Tester state for `hello` (the signaling dispatcher reads the Matchmaker). Defaults to idle. */
  readonly getHelloState?: (testerId: string) => HelloState;
  readonly timers?: IntervalTimers;
  /** Wall clock in milliseconds, compared with the session expiry. Defaults to `Date.now`. */
  readonly now?: () => number;
  readonly heartbeatIntervalMs?: number;
  readonly sessionRecheckMs?: number;
}

export interface SignalingLifecycle {
  /** Sends `hello` and starts heartbeat and session re-check for an accepted socket. */
  onAccepted(lease: ConnectionLease, session: SessionInfo, headers: Headers): void;
  /** A validated `pong` from the lease's socket. */
  onPong(lease: ConnectionLease): void;
}

interface HeartbeatState {
  awaitingPong: boolean;
  missed: number;
}

const IDLE: HelloState = { kind: 'idle' };

/** Keeps only the cookie header, so no other request data outlives the upgrade. */
function sessionHeaders(headers: Headers): Headers {
  const kept = new Headers();
  const cookie = headers.get('cookie');
  if (cookie !== null) kept.set('cookie', cookie);
  return kept;
}

export function createSignalingLifecycle(options: SignalingLifecycleOptions): SignalingLifecycle {
  const {
    logger,
    ice,
    getSession,
    isAccountEnabled,
    getHelloState = () => IDLE,
    timers = realTimers,
    now = () => Date.now(),
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    sessionRecheckMs = SESSION_RECHECK_INTERVAL_MS,
  } = options;
  const heartbeats = new Map<ConnectionLease, HeartbeatState>();
  const ids = (lease: ConnectionLease) => ({ testerId: lease.testerId, socketGeneration: lease.generation });

  function send(lease: ConnectionLease, message: ServerMessage): void {
    if (lease.conn.isOpen()) lease.conn.send(serializeSignalingMessage(message));
  }

  function close(lease: ConnectionLease, close: { code: number; reason: string }, event: string, code?: string) {
    logger.info(event, { ...ids(lease), statusCode: close.code, ...(code === undefined ? {} : { code }) });
    if (lease.conn.isOpen()) lease.conn.close(close.code, close.reason);
  }

  function startHeartbeat(lease: ConnectionLease, stop: () => void): unknown {
    const state: HeartbeatState = { awaitingPong: false, missed: 0 };
    heartbeats.set(lease, state);
    return timers.setInterval(() => {
      if (!lease.isCurrent()) return;
      state.missed = state.awaitingPong ? state.missed + 1 : 0;
      if (state.missed >= MAX_MISSED_PONGS) {
        stop();
        close(lease, HEARTBEAT_CLOSE, 'ws.heartbeat-timeout');
        return;
      }
      state.awaitingPong = true;
      send(lease, { v: PROTOCOL_VERSION, type: 'ping' });
    }, heartbeatIntervalMs);
  }

  function startSessionRecheck(lease: ConnectionLease, session: SessionInfo, headers: Headers, stop: () => void) {
    let inFlight = false;
    const revoke = (code: string) => {
      stop();
      close(lease, UNAUTHORIZED_CLOSE, 'ws.session-closed', code);
    };
    const check = async () => {
      if (now() >= session.expiresAt.getTime()) return revoke('session-expired');
      const current = await getSession(headers);
      // The socket may have been replaced or closed while the lookup ran.
      if (!lease.isCurrent()) return;
      if (current === null || current.userId !== session.userId) return revoke('session-revoked');
      if (!isAccountEnabled(session.userId, new Date(now()))) return revoke('not-eligible');
    };
    return timers.setInterval(() => {
      if (!lease.isCurrent() || inFlight) return;
      inFlight = true;
      check()
        .catch(() => {
          // The error is not logged: it may carry request data. Fail closed with a
          // non-terminal code; the reconnect upgrade validates the session again.
          if (!lease.isCurrent()) return;
          stop();
          close(lease, INTERNAL_CLOSE, 'ws.session-check-error', 'internal');
        })
        .finally(() => {
          inFlight = false;
        });
    }, sessionRecheckMs);
  }

  return {
    onAccepted(lease, session, headers) {
      if (!lease.isCurrent()) return;
      send(lease, {
        v: PROTOCOL_VERSION,
        type: 'hello',
        relayAvailable: ice.relayAvailable,
        state: getHelloState(lease.testerId),
      });
      const handles: unknown[] = [];
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        for (const handle of handles.splice(0)) timers.clearInterval(handle);
        heartbeats.delete(lease);
      };
      handles.push(startHeartbeat(lease, stop));
      handles.push(startSessionRecheck(lease, session, sessionHeaders(headers), stop));
      // Runs immediately if the lease was released meanwhile.
      lease.onRelease(stop);
    },
    onPong(lease) {
      const state = heartbeats.get(lease);
      if (state === undefined || !lease.isCurrent()) return;
      state.awaitingPong = false;
      state.missed = 0;
    },
  };
}
