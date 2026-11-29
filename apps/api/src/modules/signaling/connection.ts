/**
 * Runtime-neutral contract between the `/ws` upgrade route and the signaling
 * logic. The route accepts a socket only after the Origin and session checks
 * pass, then hands it to a `SignalingConnectionHandler`. Frames of the
 * Tester's current socket go through rate limiting and validation
 * (`inbound.ts`) before valid messages reach `dispatch`. Heartbeat and
 * `hello` plug in through `onAccepted`; `pong` goes to `onPong`, every other
 * valid message to `dispatch`.
 */
import type { Logger } from '../../infrastructure/logger';
import type { SessionInfo } from '../auth/session';
import { createInboundMessageHandler, type MessageDispatch } from './inbound';
import { REPLACED_CLOSE, type ConnectionLease, type ConnectionRegistry } from './registry';

/** One accepted Signaling_Socket. The same object is passed to every callback of that socket. */
export interface SignalingConnection {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** True while the socket can still send (WebSocket readyState OPEN). */
  isOpen(): boolean;
}

/** Raw inbound frame: text frames arrive as strings, binary frames as buffers. */
export type SignalingFrame = string | ArrayBufferLike | Blob;

export interface SignalingConnectionHandler {
  /**
   * Called once per accepted upgrade with the session validated during the
   * upgrade and the upgrade request headers (for session re-checks).
   */
  onOpen(conn: SignalingConnection, session: SessionInfo, headers: Headers): void;
  onMessage(conn: SignalingConnection, data: SignalingFrame): void;
  /** Called once when the socket closes for any reason, including after an error. */
  onClose(conn: SignalingConnection, code: number, reason: string): void;
}

export interface SignalingHandlerOptions {
  readonly registry: ConnectionRegistry;
  readonly logger: Logger;
  /**
   * The socket was registered as the Tester's current connection. Later tasks
   * plug in here (heartbeat, `hello`, session revalidation) and attach their
   * cleanup with `lease.onRelease`.
   */
  readonly onAccepted?: (lease: ConnectionLease, session: SessionInfo, headers: Headers) => void;
  /** A validated heartbeat `pong` from the Tester's current socket (R5.8). */
  readonly onPong?: (lease: ConnectionLease) => void;
  /**
   * A rate-limited, validated message from the Tester's current socket
   * (R5.4-R5.6). Messages from replaced, closed or unknown sockets never reach
   * it (R5.12). `pong` never reaches it. Without a dispatch, valid messages
   * are dropped.
   */
  readonly dispatch?: MessageDispatch;
  /** Injected monotonic clock in milliseconds for the rate limiter. Defaults to `performance.now`. */
  readonly now?: () => number;
}

/**
 * The real handler skeleton: registers each accepted socket, gates every frame
 * on the socket generation and releases state on close with compare-and-delete,
 * so a stale socket callback cannot modify the current connection or Match.
 */
export function createSignalingConnectionHandler(options: SignalingHandlerOptions): SignalingConnectionHandler {
  const { registry, logger, onAccepted, onPong, dispatch = () => undefined, now = () => performance.now() } = options;
  const inbound = createInboundMessageHandler({
    logger,
    now,
    dispatch: (lease, message) => {
      if (message.type === 'pong') onPong?.(lease);
      else dispatch(lease, message);
    },
  });
  // Each socket's lease is captured at open; the conn object is stable per socket.
  const leases = new WeakMap<SignalingConnection, ConnectionLease>();

  return {
    onOpen(conn, session, headers) {
      const replaced = registry.current(session.userId);
      const lease = registry.register(session.userId, conn);
      leases.set(conn, lease);
      if (replaced !== undefined) {
        logger.info('ws.replaced', {
          testerId: lease.testerId,
          socketGeneration: replaced.generation,
          statusCode: REPLACED_CLOSE.code,
        });
      }
      onAccepted?.(lease, session, headers);
    },

    onMessage(conn, data) {
      const lease = leases.get(conn);
      if (lease === undefined || !registry.isCurrent(lease.testerId, lease.generation)) return;
      inbound.handle(lease, data);
    },

    onClose(conn, _code, _reason) {
      const lease = leases.get(conn);
      if (lease === undefined) return;
      leases.delete(conn);
      // No-op for a replaced socket: its lease was released at replacement and
      // the Tester's current entry belongs to the newer socket.
      registry.unregister(lease.testerId, lease.generation);
    },
  };
}
