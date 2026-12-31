/**
 * Interaction session: owns the Interaction_Channel of one Match (M3.1 R1, R2, R3, R4, R6, R7).
 *
 * Framework-independent (no Svelte or UI imports). One session lives for one Match and
 * survives a Peer_Connection rebuild within that Match: `detach` releases the old channel,
 * `attach` takes the channel of the fresh Peer_Connection. The Event_Id counter, the dedup
 * high-water mark, the rate-limit ring and the logged discard reasons are per session, so a
 * new Match starts with an empty history (R6.2).
 *
 * Every accepted Fireball_Throw starts one Incoming_Throw; there is no hit or block decision
 * (R4.8). Messages carry no timing data: each side plays a fixed `FIREBALL_FLIGHT_MS` flight
 * that starts when the event is sent or received.
 *
 * Failure isolation: channel events change only the interaction snapshot. Every channel API
 * call is wrapped, so a channel problem never throws into the chat controller (R7.1).
 */
import {
  parseInteractionEvent,
  serializeInteractionEvent,
  INTERACTION_PROTOCOL_VERSION,
  type InteractionParseError,
} from '@josschat/shared';
import type { PeerTimers } from './peerConnection';

/** Duration of one Cross_Screen_Animation flight; at most 1.5 s (R5.2). */
export const FIREBALL_FLIGHT_MS = 1200;
/** Above this send-buffer size the Throw_Button is unavailable (R7.4). */
export const MAX_BUFFERED_BYTES = 16 * 1024;
/** At most `count` accepted arrivals per `windowMs` (R4.5). */
export const RATE_LIMIT = { count: 5, windowMs: 1000 } as const;

const MAX_EVENT_ID = 2 ** 31 - 1;

export type InteractionStatus = 'unsupported' | 'waiting' | 'open' | 'closed';

export type DiscardReason =
  | InteractionParseError
  | 'wrong-channel'
  | 'stale'
  | 'paused'
  | 'rate-limited'
  | 'duplicate'
  | 'busy';

export interface InteractionSnapshot {
  readonly status: InteractionStatus;
  /** Connected, channel open and send buffer at most `MAX_BUFFERED_BYTES`. */
  readonly available: boolean;
  /** The last send attempt threw; cleared by the next successful send (R7.3). */
  readonly sendFailed: boolean;
  /** Flight id of the playing Outgoing_Throw, or null. */
  readonly outgoing: number | null;
  /** Flight id of the playing Incoming_Throw, or null. */
  readonly incoming: number | null;
  /**
   * Id of the last Outgoing_Throw that completed its flight (M7.1). Set only by the
   * flight-completion timer; cancellation, the Chat_State gate and dispose reset it to null.
   */
  readonly landedOutgoing: number | null;
  /** Id of the last Incoming_Throw that completed its flight (M7.1); see `landedOutgoing`. */
  readonly landedIncoming: number | null;
}

export type InteractionChangeCause = 'sent' | 'received';

export interface InteractionSession {
  readonly snapshot: InteractionSnapshot;
  /** Takes the channel of the current Peer_Connection; null means unsupported (R7.5). */
  attach(channel: RTCDataChannel | null): void;
  /** Removes the channel handlers and closes the channel (R1.4, R1.5). */
  detach(): void;
  /** Chat_State gate; `false` clears both flights, their timers and the landed ids (R6.1). */
  setConnected(connected: boolean): void;
  /**
   * Cancels both flights without landing them and clears the landed ids (M7.1: camera
   * stop and the Paused_State). The session stays usable.
   */
  cancelFlights(): void;
  /**
   * Sends one Fireball_Throw and starts one Outgoing_Throw when available (R3.4, R3.5).
   * Returns true exactly when the throw was sent and the Outgoing_Throw started (M3.2 R3.7).
   */
  throwFireball(): boolean;
  /** Detaches the channel and cancels every timer. Idempotent (R6.3). */
  dispose(): void;
}

export interface InteractionSessionOptions {
  readonly matchId: string;
  readonly onChange: (snapshot: InteractionSnapshot, cause?: InteractionChangeCause) => void;
  /** Paused_State check; defaults to `document.visibilityState === 'hidden'` (R4.7). */
  readonly isPaused?: () => boolean;
  /** Monotonic clock in ms; defaults to `performance.now`. */
  readonly now?: () => number;
  readonly timers?: PeerTimers;
  /** Receives each discard reason at most once per Match, never message contents (R2.6). */
  readonly log?: (reason: DiscardReason) => void;
}

const defaultTimers: PeerTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

const defaultIsPaused = (): boolean =>
  typeof document !== 'undefined' && document.visibilityState === 'hidden';

const defaultNow = (): number => performance.now();

const defaultLog = (reason: DiscardReason): void => {
  console.warn(`[interaction] discarded message: ${reason}`);
};

interface AttachedChannel {
  readonly channel: RTCDataChannel;
  readonly onOpen: () => void;
  readonly onClose: () => void;
  readonly onError: () => void;
  readonly onBufferedAmountLow: () => void;
  readonly onMessage: (event: MessageEvent) => void;
}

function statusFromReadyState(channel: RTCDataChannel): InteractionStatus {
  try {
    switch (channel.readyState) {
      case 'open':
        return 'open';
      case 'connecting':
        return 'waiting';
      default:
        return 'closed';
    }
  } catch {
    return 'closed';
  }
}

function readBufferedAmount(channel: RTCDataChannel): number {
  try {
    const amount = channel.bufferedAmount;
    return Number.isFinite(amount) ? amount : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function createInteractionSession(options: InteractionSessionOptions): InteractionSession {
  const { matchId, onChange } = options;
  const timers = options.timers ?? defaultTimers;
  const isPaused = options.isPaused ?? defaultIsPaused;
  const now = options.now ?? defaultNow;
  const log = options.log ?? defaultLog;

  let disposed = false;
  let connected = false;
  let attached: AttachedChannel | null = null;
  let status: InteractionStatus = 'waiting';
  /** Send buffer above `MAX_BUFFERED_BYTES`; cleared on `bufferedamountlow`. */
  let bufferBlocked = false;
  let sendFailed = false;

  let nextFlightId = 1;
  let outgoing: number | null = null;
  let incoming: number | null = null;
  let outgoingTimer: unknown = null;
  let incomingTimer: unknown = null;
  let landedOutgoing: number | null = null;
  let landedIncoming: number | null = null;
  /** Last Event_Id this side sent in the Match. */
  let lastSentEventId = 0;
  /** Highest Event_Id received in the Match; the channel is ordered (R4.3). */
  let highestReceivedEventId = 0;
  /** Arrival times of the last `RATE_LIMIT.count` rate-checked messages (R4.5). */
  const arrivals: number[] = new Array<number>(RATE_LIMIT.count).fill(Number.NEGATIVE_INFINITY);
  let arrivalIndex = 0;
  const loggedReasons = new Set<DiscardReason>();

  function computeSnapshot(): InteractionSnapshot {
    return Object.freeze({
      status,
      available: connected && status === 'open' && !bufferBlocked,
      sendFailed,
      outgoing,
      incoming,
      landedOutgoing,
      landedIncoming,
    });
  }

  let snapshot = computeSnapshot();

  function sameSnapshot(a: InteractionSnapshot, b: InteractionSnapshot): boolean {
    return (
      a.status === b.status &&
      a.available === b.available &&
      a.sendFailed === b.sendFailed &&
      a.outgoing === b.outgoing &&
      a.incoming === b.incoming &&
      a.landedOutgoing === b.landedOutgoing &&
      a.landedIncoming === b.landedIncoming
    );
  }

  /** Rebuilds the snapshot and notifies on a change or a sent/received cause. */
  function update(cause?: InteractionChangeCause): void {
    if (disposed) return;
    const next = computeSnapshot();
    if (cause === undefined && sameSnapshot(next, snapshot)) return;
    snapshot = next;
    if (cause === undefined) onChange(snapshot);
    else onChange(snapshot, cause);
  }

  function discard(reason: DiscardReason): void {
    if (loggedReasons.has(reason)) return;
    loggedReasons.add(reason);
    try {
      log(reason);
    } catch {
      // Logging must never affect the Match.
    }
  }

  function clearOutgoing(): void {
    if (outgoingTimer !== null) {
      timers.clearTimeout(outgoingTimer);
      outgoingTimer = null;
    }
    outgoing = null;
  }

  function clearIncoming(): void {
    if (incomingTimer !== null) {
      timers.clearTimeout(incomingTimer);
      incomingTimer = null;
    }
    incoming = null;
  }

  function startOutgoing(): void {
    clearOutgoing();
    const id = nextFlightId++;
    outgoing = id;
    outgoingTimer = timers.setTimeout(() => {
      outgoingTimer = null;
      if (outgoing !== id) return;
      outgoing = null;
      // The only place an Outgoing_Throw lands (M7.1 R1.5).
      landedOutgoing = id;
      update();
    }, FIREBALL_FLIGHT_MS);
  }

  function startIncoming(): void {
    clearIncoming();
    const id = nextFlightId++;
    incoming = id;
    incomingTimer = timers.setTimeout(() => {
      incomingTimer = null;
      if (incoming !== id) return;
      incoming = null;
      // The only place an Incoming_Throw lands (M7.1 R1.5).
      landedIncoming = id;
      update();
    }, FIREBALL_FLIGHT_MS);
  }

  /** Cancels both flights without landing them; running Impacts end with the landed ids. */
  function cancelAll(): void {
    clearOutgoing();
    clearIncoming();
    landedOutgoing = null;
    landedIncoming = null;
  }
  /** Fixed ring of the last `RATE_LIMIT.count` arrivals; records the arrival when allowed. */
  function admitArrival(): boolean {
    const at = now();
    const oldest = arrivals[arrivalIndex] ?? Number.NEGATIVE_INFINITY;
    if (at - oldest < RATE_LIMIT.windowMs) return false;
    arrivals[arrivalIndex] = at;
    arrivalIndex = (arrivalIndex + 1) % RATE_LIMIT.count;
    return true;
  }

  /** Receive guards in design order (R4.1-R4.8, R2.3, R2.4). */
  function receive(channel: RTCDataChannel, data: unknown): void {
    // 1. Only the attached channel of the current Peer_Connection (R4.4).
    if (disposed || attached === null || attached.channel !== channel) {
      discard('wrong-channel');
      return;
    }
    // 2. Size, JSON, version, type and strict fields (R2.3, R2.4).
    const parsed = parseInteractionEvent(data);
    if (!parsed.ok) {
      discard(parsed.reason);
      return;
    }
    const event = parsed.event;
    // 3. Stale_Event: other Match, or no connected Match (R4.2).
    if (event.matchId !== matchId || !connected) {
      discard('stale');
      return;
    }
    // 4. Paused_State (R4.7).
    let paused: boolean;
    try {
      paused = isPaused();
    } catch {
      paused = false;
    }
    if (paused) {
      discard('paused');
      return;
    }
    // 5. At most RATE_LIMIT.count arrivals per window (R4.5).
    if (!admitArrival()) {
      discard('rate-limited');
      return;
    }
    // 6. Duplicate Event_Id within the Match (R4.3).
    if (event.eventId <= highestReceivedEventId) {
      discard('duplicate');
      return;
    }
    highestReceivedEventId = event.eventId;
    // 7. One Incoming_Throw at a time (R4.6).
    if (incoming !== null) {
      discard('busy');
      return;
    }
    // 8. Accept: render with no hit or block decision (R4.1, R4.8).
    startIncoming();
    update('received');
  }

  function removeHandlers(entry: AttachedChannel): void {
    const { channel } = entry;
    try {
      channel.removeEventListener('open', entry.onOpen);
      channel.removeEventListener('close', entry.onClose);
      channel.removeEventListener('error', entry.onError);
      channel.removeEventListener('bufferedamountlow', entry.onBufferedAmountLow);
      channel.removeEventListener('message', entry.onMessage);
    } catch {
      // A broken channel object; it is closed below and never used again.
    }
  }

  function releaseChannel(): void {
    const entry = attached;
    if (entry === null) return;
    attached = null;
    removeHandlers(entry);
    try {
      entry.channel.close();
    } catch {
      // Already closed.
    }
  }

  function attachChannel(channel: RTCDataChannel): void {
    const isAttached = (): boolean => !disposed && attached !== null && attached.channel === channel;
    const entry: AttachedChannel = {
      channel,
      onOpen: () => {
        if (!isAttached()) return;
        status = 'open';
        bufferBlocked = readBufferedAmount(channel) > MAX_BUFFERED_BYTES;
        update();
      },
      onClose: () => {
        if (!isAttached()) return;
        status = 'closed';
        update();
      },
      onError: () => {
        if (!isAttached()) return;
        status = 'closed';
        update();
      },
      onBufferedAmountLow: () => {
        if (!isAttached()) return;
        bufferBlocked = readBufferedAmount(channel) > MAX_BUFFERED_BYTES;
        update();
      },
      onMessage: (event: MessageEvent) => {
        receive(channel, event.data);
      },
    };

    try {
      channel.bufferedAmountLowThreshold = MAX_BUFFERED_BYTES;
      channel.addEventListener('open', entry.onOpen);
      channel.addEventListener('close', entry.onClose);
      channel.addEventListener('error', entry.onError);
      channel.addEventListener('bufferedamountlow', entry.onBufferedAmountLow);
      channel.addEventListener('message', entry.onMessage);
    } catch {
      // The channel cannot be used: release it and report the interaction as unavailable.
      removeHandlers(entry);
      try {
        channel.close();
      } catch {
        // Already closed.
      }
      status = 'closed';
      bufferBlocked = false;
      return;
    }

    attached = entry;
    status = statusFromReadyState(channel);
    bufferBlocked = status === 'open' && readBufferedAmount(channel) > MAX_BUFFERED_BYTES;
  }

  return {
    get snapshot() {
      return snapshot;
    },

    attach(channel) {
      if (disposed) {
        if (channel !== null) {
          try {
            channel.close();
          } catch {
            // Already closed.
          }
        }
        return;
      }
      if (attached !== null && attached.channel === channel) return;
      releaseChannel();
      bufferBlocked = false;
      if (channel === null) status = 'unsupported';
      else attachChannel(channel);
      update();
    },

    detach() {
      if (disposed) return;
      const hadChannel = attached !== null;
      releaseChannel();
      if (!hadChannel) return;
      status = 'waiting';
      bufferBlocked = false;
      update();
    },

    setConnected(next) {
      if (disposed || next === connected) return;
      connected = next;
      if (!connected) cancelAll();
      update();
    },
    cancelFlights() {
      if (disposed) return;
      cancelAll();
      update();
    },

    throwFireball() {
      if (disposed || outgoing !== null || !snapshot.available || attached === null) return false;
      const { channel } = attached;
      if (statusFromReadyState(channel) !== 'open') {
        status = statusFromReadyState(channel);
        update();
        return false;
      }
      if (readBufferedAmount(channel) > MAX_BUFFERED_BYTES) {
        bufferBlocked = true;
        update();
        return false;
      }
      if (lastSentEventId >= MAX_EVENT_ID) return false;
      lastSentEventId += 1;
      const message = serializeInteractionEvent({
        v: INTERACTION_PROTOCOL_VERSION,
        type: 'fireball-throw',
        matchId,
        eventId: lastSentEventId,
      });
      try {
        channel.send(message);
      } catch {
        // No Outgoing_Throw; the hint shows the send error (R7.3).
        sendFailed = true;
        update();
        return false;
      }
      sendFailed = false;
      bufferBlocked = readBufferedAmount(channel) > MAX_BUFFERED_BYTES;
      startOutgoing();
      update('sent');
      return true;
    },

    dispose() {
      if (disposed) return;
      releaseChannel();
      cancelAll();
      connected = false;
      disposed = true;
    },
  };
}
