/**
 * Client-side stale-signal filter and ICE candidate buffer (R8.4, R8.6, R8.8, R8.9, R7.10).
 *
 * Framework-independent and free of side effects: it never touches an RTCPeerConnection.
 * The chat runner feeds every inbound SDP/ICE message through `accept` and executes the
 * returned action itself.
 */
import { ICE_BUFFER_MAX } from "@josschat/shared";
import type { ServerMessage, SignalMessage } from "@josschat/shared";

/** The Current_Match and its Negotiation_Generation, or `null` when there is no match. */
export interface SignalTarget {
  readonly matchId: string;
  readonly gen: number;
}

/** Inbound SDP/ICE message as delivered by the signaling socket. */
export type InboundSignal = SignalMessage<ServerMessage>;

/** Minimal shape `shouldApply` needs, so the filter also works on other message unions. */
export interface SignalBinding {
  readonly matchId: string;
  readonly gen: number;
}

export type AcceptResult =
  | { readonly action: "apply" }
  | { readonly action: "buffer" }
  | { readonly action: "discard" };

/**
 * True only when a Current_Match exists and the message carries exactly its Match_ID and
 * generation. Anything else (old match, older or not-yet-issued generation, no match) is a
 * Stale_Signal.
 */
export function shouldApply(message: SignalBinding, current: SignalTarget | null): boolean {
  return current !== null && message.matchId === current.matchId && message.gen === current.gen;
}

function sameTarget(a: SignalTarget | null, b: SignalTarget | null): boolean {
  if (a === null || b === null) return a === b;
  return a.matchId === b.matchId && a.gen === b.gen;
}

export interface SignalRouter {
  /**
   * Sets the Current_Match and generation. Any change (new match, new generation, or `null`
   * when the match ends) discards buffered candidates and resets the remote-description flag.
   */
  setCurrent(next: SignalTarget | null): void;
  getCurrent(): SignalTarget | null;
  /**
   * Classifies an inbound message. `buffer` means the candidate was queued (before the
   * remote description); `discard` covers stale signals and candidates beyond `ICE_BUFFER_MAX`.
   */
  accept(message: InboundSignal): AcceptResult;
  /**
   * Records that the remote description for the current target was set. When `target` is
   * given and no longer equals the current target (the match or generation changed while
   * `setRemoteDescription` was pending), the call is ignored.
   */
  markRemoteDescriptionSet(target?: SignalTarget): void;
  isRemoteDescriptionSet(): boolean;
  /**
   * Returns the buffered candidates in arrival order and empties the buffer. Returns an
   * empty list while the remote description is not set.
   */
  drain(): Extract<InboundSignal, { type: "ice" }>[];
  /** Number of candidates currently buffered. */
  bufferedCount(): number;
}

export function createSignalRouter(bufferMax: number = ICE_BUFFER_MAX): SignalRouter {
  let current: SignalTarget | null = null;
  let remoteDescriptionSet = false;
  let buffer: Extract<InboundSignal, { type: "ice" }>[] = [];

  return {
    setCurrent(next) {
      if (sameTarget(current, next)) return;
      current = next === null ? null : { matchId: next.matchId, gen: next.gen };
      remoteDescriptionSet = false;
      buffer = [];
    },

    getCurrent() {
      return current;
    },

    accept(message) {
      if (!shouldApply(message, current)) return { action: "discard" };
      if (message.type !== "ice" || remoteDescriptionSet) return { action: "apply" };
      if (buffer.length >= bufferMax) return { action: "discard" };
      buffer.push(message);
      return { action: "buffer" };
    },

    markRemoteDescriptionSet(target) {
      if (current === null) return;
      if (target !== undefined && !sameTarget(current, target)) return;
      remoteDescriptionSet = true;
    },

    isRemoteDescriptionSet() {
      return remoteDescriptionSet;
    },

    drain() {
      if (!remoteDescriptionSet) return [];
      const out = buffer;
      buffer = [];
      return out;
    },

    bufferedCount() {
      return buffer.length;
    },
  };
}
