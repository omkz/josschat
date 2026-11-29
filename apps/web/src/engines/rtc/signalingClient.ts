/**
 * Signaling client: owns one WebSocket to the same-origin `/ws` endpoint.
 *
 * - Every inbound frame is validated with the shared `serverMessage` schema;
 *   invalid frames are dropped (R5.9).
 * - Server `ping` is answered with `pong` and not forwarded.
 * - Any close other than 4000 (Replaced_Close) and 4001 (unauthorized) is
 *   followed by a reconnect with exponential backoff from BACKOFF_MIN_MS to
 *   BACKOFF_MAX_MS (R7.7). 4000 and 4001 are terminal: automatic reconnect
 *   stops and the caller is told `replaced` (R5.11) or `signed-out` (R3.11).
 *   An explicit `connect()` re-enables reconnecting.
 * - Each socket gets a token; events from a socket whose token is no longer
 *   current (replaced by a reconnect, closed or disposed) are ignored.
 *
 * Framework-independent: no Svelte or UI imports.
 */
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  parseSignalingMessage,
  PROTOCOL_VERSION,
  serializeSignalingMessage,
  serverMessage,
  type ClientMessage,
  type ParseErrorReason,
  type ServerMessage,
} from '@josschat/shared';

/** Close code sent by the server when a newer socket of the same Tester replaced this one. */
export const CLOSE_REPLACED = 4000;
/** Close code sent by the server when the Session was revoked or expired. */
export const CLOSE_UNAUTHORIZED = 4001;
/** Close code the client uses for an intentional close (sign-out, navigate away, dispose). */
export const CLOSE_NORMAL = 1000;

/** Upper bound of the random jitter added to each backoff delay, as a fraction of the base delay. */
export const BACKOFF_JITTER_RATIO = 0.2;

const WS_OPEN = 1;

export type TerminalReason = 'replaced' | 'signed-out';

export type SignalingStatus =
  /** No socket and no reconnect scheduled (before `connect()` or after `close()`). */
  | { readonly kind: 'idle' }
  /** A socket is being opened. `attempt` is 0 for the first try, then counts reconnects. */
  | { readonly kind: 'connecting'; readonly attempt: number }
  | { readonly kind: 'open' }
  /** The socket closed unexpectedly; the next attempt starts after `delayMs`. */
  | { readonly kind: 'reconnecting'; readonly attempt: number; readonly delayMs: number; readonly code: number }
  /** The server closed with a terminal code; no automatic reconnect. */
  | { readonly kind: 'closed-terminal'; readonly terminal: TerminalReason };

/** The subset of the browser WebSocket the client uses. */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface SignalingTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SignalingClientOptions {
  /** Called for every valid server message except `ping`. */
  readonly onMessage: (message: ServerMessage) => void;
  /** Called on every status change. */
  readonly onStatus: (status: SignalingStatus) => void;
  /** Called when an inbound frame is dropped. Receives the reason only, never the content. */
  readonly onInvalidMessage?: (reason: ParseErrorReason | 'unsupported-frame') => void;
  /** Endpoint URL. Defaults to same-origin `/ws` derived from `globalThis.location`. */
  readonly url?: string;
  /** Socket factory. Defaults to the global `WebSocket`. */
  readonly createSocket?: WebSocketFactory;
  readonly timers?: SignalingTimers;
  /** Returns a number in [0, 1). Defaults to `Math.random`. */
  readonly random?: () => number;
}

export interface SignalingClient {
  /** Open the socket. No-op while a socket is open or connecting. Re-enables reconnect after a terminal close. */
  connect(): void;
  /** Serialize and send a message. Returns false (and drops the message) when the socket is not open. */
  send(message: ClientMessage): boolean;
  /** Intentional close (sign-out, navigate away): closes with 1000, cancels reconnect, status `idle`. */
  close(): void;
  /** Close, cancel timers and detach listeners. The client cannot be used afterwards. */
  dispose(): void;
  readonly status: SignalingStatus;
}

/** Same-origin signaling URL: `wss:` for an `https:` page, `ws:` otherwise. */
export function signalingUrl(location: Pick<Location, 'protocol' | 'host'>): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/ws`;
}

/**
 * Delay before reconnect attempt number `attempt` (1-based): BACKOFF_MIN_MS doubled per
 * attempt, plus up to BACKOFF_JITTER_RATIO random jitter, clamped to [BACKOFF_MIN_MS, BACKOFF_MAX_MS].
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const exponent = Math.max(0, Math.min(attempt - 1, 30));
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** exponent);
  const r = Math.min(Math.max(random(), 0), 1);
  const delay = Math.round(base * (1 + BACKOFF_JITTER_RATIO * r));
  return Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, delay));
}

/** Maps a close code to a terminal reason, or null when the client should reconnect. */
export function terminalReasonForClose(code: number): TerminalReason | null {
  if (code === CLOSE_REPLACED) return 'replaced';
  if (code === CLOSE_UNAUTHORIZED) return 'signed-out';
  return null;
}

const defaultTimers: SignalingTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const defaultCreateSocket: WebSocketFactory = (url) => new WebSocket(url) as unknown as WebSocketLike;

const PONG: ClientMessage = { v: PROTOCOL_VERSION, type: 'pong' };

export function createSignalingClient(options: SignalingClientOptions): SignalingClient {
  const timers = options.timers ?? defaultTimers;
  const random = options.random ?? Math.random;
  const createSocket = options.createSocket ?? defaultCreateSocket;

  let socket: WebSocketLike | null = null;
  /** Token of the current socket; bumped whenever a socket stops being current. */
  let socketToken = 0;
  let reconnectTimer: unknown = null;
  /** Reconnect attempts since the last accepted upgrade (`hello`). */
  let attempt = 0;
  let disposed = false;
  let status: SignalingStatus = { kind: 'idle' };

  function setStatus(next: SignalingStatus): void {
    status = next;
    options.onStatus(next);
  }

  function cancelReconnect(): void {
    if (reconnectTimer !== null) {
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  /** Detach and close the current socket; its later events become stale. */
  function releaseSocket(code: number, reason: string): void {
    socketToken += 1;
    const old = socket;
    socket = null;
    if (old === null) return;
    old.onopen = null;
    old.onmessage = null;
    old.onclose = null;
    old.onerror = null;
    try {
      old.close(code, reason);
    } catch {
      // Closing an already-closed or failed socket must not break cleanup.
    }
  }

  function resolveUrl(): string {
    if (options.url !== undefined) return options.url;
    return signalingUrl(globalThis.location);
  }

  function scheduleReconnect(code: number): void {
    attempt += 1;
    const delayMs = backoffDelay(attempt, random);
    setStatus({ kind: 'reconnecting', attempt, delayMs, code });
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      if (!disposed) open();
    }, delayMs);
  }

  function handleClose(token: number, code: number): void {
    if (token !== socketToken) return;
    // The socket is closed already; drop it without calling close() again.
    socketToken += 1;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
    }
    socket = null;
    const terminal = terminalReasonForClose(code);
    if (terminal !== null) {
      attempt = 0;
      setStatus({ kind: 'closed-terminal', terminal });
      return;
    }
    scheduleReconnect(code);
  }

  function handleMessage(token: number, data: unknown): void {
    if (token !== socketToken) return;
    if (typeof data !== 'string' && !(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) {
      options.onInvalidMessage?.('unsupported-frame');
      return;
    }
    const parsed = parseSignalingMessage(data, serverMessage);
    if (!parsed.ok) {
      options.onInvalidMessage?.(parsed.error);
      return;
    }
    const message = parsed.message;
    if (message.type === 'ping') {
      send(PONG);
      return;
    }
    // `hello` is the first message after an accepted upgrade: the connection is healthy.
    if (message.type === 'hello') attempt = 0;
    options.onMessage(message);
  }

  function open(): void {
    const token = ++socketToken;
    setStatus({ kind: 'connecting', attempt });
    let next: WebSocketLike;
    try {
      next = createSocket(resolveUrl());
    } catch {
      // Treat a constructor failure like an abnormal close (1006) and back off.
      if (token === socketToken) {
        socketToken += 1;
        scheduleReconnect(1006);
      }
      return;
    }
    socket = next;
    next.binaryType = 'arraybuffer';
    next.onopen = () => {
      if (token === socketToken) setStatus({ kind: 'open' });
    };
    next.onmessage = (event) => handleMessage(token, event.data);
    next.onclose = (event) => handleClose(token, event.code);
    // An error is always followed by a close event, which drives reconnect.
    next.onerror = () => undefined;
  }

  function send(message: ClientMessage): boolean {
    if (socket === null || socket.readyState !== WS_OPEN) return false;
    try {
      socket.send(serializeSignalingMessage(message));
      return true;
    } catch {
      return false;
    }
  }

  return {
    connect(): void {
      if (disposed) return;
      if (socket !== null) return;
      // An explicit connect skips any pending backoff delay.
      cancelReconnect();
      attempt = 0;
      open();
    },
    send,
    close(): void {
      if (disposed) return;
      cancelReconnect();
      releaseSocket(CLOSE_NORMAL, 'client-close');
      attempt = 0;
      if (status.kind !== 'idle') setStatus({ kind: 'idle' });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      cancelReconnect();
      releaseSocket(CLOSE_NORMAL, 'dispose');
    },
    get status(): SignalingStatus {
      return status;
    },
  };
}
