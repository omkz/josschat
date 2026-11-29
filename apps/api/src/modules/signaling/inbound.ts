/**
 * Inbound pipeline for frames of a Tester's current Signaling_Socket
 * (R5.4, R5.5, R5.6): rate limit, then size/JSON/version/schema validation
 * with `parseSignalingMessage`, then dispatch. Invalid and rate-limited
 * messages are discarded and answered with a typed `error` message. The rate
 * limit runs first and counts every frame, so invalid frames cannot bypass it.
 *
 * Callers must only pass frames of current leases; the connection handler
 * gates on the socket generation before calling in (R5.12). Limiter state
 * lives per lease and is released through `lease.onRelease`.
 */
import {
  PROTOCOL_VERSION,
  clientMessage,
  parseSignalingMessage,
  serializeSignalingMessage,
  type ClientMessage,
  type ErrorCode,
  type RawSignalingPayload,
  type ServerMessage,
} from '@josschat/shared';
import type { Logger } from '../../infrastructure/logger';
import type { SignalingFrame } from './connection';
import { createSignalingRateLimiter, type SignalingRateLimiter } from './rateLimiter';
import type { ConnectionLease } from './registry';

/** Close code and reason for repeated rate-limit violations or protocol abuse. */
export const POLICY_CLOSE = { code: 4008, reason: 'policy' } as const;

/** Handles one validated message of a current lease (see `dispatcher.ts`). */
export type MessageDispatch = (lease: ConnectionLease, message: ClientMessage) => void;

export interface InboundMessageOptions {
  readonly logger: Logger;
  readonly dispatch: MessageDispatch;
  /** Injected monotonic clock in milliseconds. */
  readonly now: () => number;
}

export interface InboundMessageHandler {
  handle(lease: ConnectionLease, data: SignalingFrame): void;
  /** Number of leases holding limiter state (for tests and memory checks). */
  readonly size: number;
}

const ERROR_TEXT: Readonly<Record<ErrorCode, string>> = {
  oversize: 'Message too large',
  'invalid-json': 'Message is not valid JSON',
  schema: 'Message failed validation',
  'unsupported-version': 'Unsupported protocol version',
  'rate-limited': 'Rate limited',
  'attestation-required': 'Adult attestation required',
  'not-eligible': 'Not eligible',
  'relay-unavailable': 'Privacy mode needs a relay server, which is unavailable',
  'request-rejected': 'Request rejected',
  internal: 'Internal error',
};

interface LeaseState {
  readonly limiter: SignalingRateLimiter;
  /** Set once the policy close was requested; later frames are ignored. */
  closing: boolean;
}

/** Converts a WebSocket frame to a payload `parseSignalingMessage` accepts, or an error code. */
function toPayload(data: SignalingFrame): RawSignalingPayload | 'unreadable' {
  if (typeof data === 'string') return data;
  // @hono/node-server delivers binary frames as ArrayBuffer. Blobs cannot be
  // read synchronously and shared buffers never arrive; both are rejected.
  if (data instanceof ArrayBuffer) return data;
  return 'unreadable';
}

/** The typed `error` message for `code`, with a fixed text that carries no request data. */
export function errorMessage(code: ErrorCode): Extract<ServerMessage, { type: 'error' }> {
  return { v: PROTOCOL_VERSION, type: 'error', code, message: ERROR_TEXT[code] };
}

export function sendError(lease: ConnectionLease, code: ErrorCode): void {
  if (!lease.conn.isOpen()) return;
  lease.conn.send(serializeSignalingMessage(errorMessage(code)));
}

export function createInboundMessageHandler(options: InboundMessageOptions): InboundMessageHandler {
  const { logger, dispatch, now } = options;
  const states = new Map<ConnectionLease, LeaseState>();

  function stateFor(lease: ConnectionLease): LeaseState | null {
    const existing = states.get(lease);
    if (existing !== undefined) return existing;
    // A released lease must not get new state, or it would never be freed.
    if (lease.isReleased()) return null;
    const state: LeaseState = { limiter: createSignalingRateLimiter({ now }), closing: false };
    states.set(lease, state);
    lease.onRelease(() => states.delete(lease));
    return state;
  }

  const ids = (lease: ConnectionLease) => ({ testerId: lease.testerId, socketGeneration: lease.generation });

  return {
    handle(lease, data) {
      if (!lease.isCurrent()) return;
      const state = stateFor(lease);
      if (state === null || state.closing) return;

      switch (state.limiter.check()) {
        case 'allow':
          break;
        case 'discard':
          return;
        case 'violation':
          logger.warn('ws.rate-limited', { ...ids(lease), code: 'rate-limited' });
          sendError(lease, 'rate-limited');
          return;
        case 'close':
          state.closing = true;
          logger.warn('ws.policy-close', { ...ids(lease), statusCode: POLICY_CLOSE.code, code: 'rate-limited' });
          sendError(lease, 'rate-limited');
          if (lease.conn.isOpen()) lease.conn.close(POLICY_CLOSE.code, POLICY_CLOSE.reason);
          return;
      }

      const payload = toPayload(data);
      const result =
        payload === 'unreadable'
          ? ({ ok: false, error: 'invalid-json' } as const)
          : parseSignalingMessage(payload, clientMessage);
      if (!result.ok) {
        logger.warn('ws.invalid-message', { ...ids(lease), code: result.error });
        sendError(lease, result.error);
        return;
      }
      dispatch(lease, result.message);
    },
    get size() {
      return states.size;
    },
  };
}
