/**
 * Pure forwarding guard for SDP and ICE Signaling_Messages (R8.2, R8.3, R8.5,
 * R8.7, R8.9, R5.12). It decides only; the caller sends the message to the
 * partner's current socket and, for an allowed `ice`, records the count with
 * `Matchmaker.recordIceForwarded`. The Matchmaker's `iceForwarded` counter is
 * the single source of truth for the per-Match ICE cap.
 *
 * `reason` is for tests and logs only and is never sent to clients.
 */
import { ICE_BUFFER_MAX } from '@josschat/shared';
import type { ForwardingView } from '../matchmaking/matchmaker';

export type SignalType = 'offer' | 'answer' | 'ice';

export interface ForwardInput {
  readonly senderId: string;
  readonly message: { readonly type: SignalType; readonly matchId: string; readonly gen: number };
  /** The message came from the sender's current Signaling_Socket (registry lease is current). */
  readonly senderSocketCurrent: boolean;
  /** `Matchmaker.forwardingViewOf(senderId)`: the sender's Current_Match, or null. */
  readonly match: ForwardingView | null;
  /** The partner has a current, not released lease whose socket is open. */
  readonly partnerSocketOpen: boolean;
}

export type DiscardReason =
  | 'stale-socket'
  | 'no-match'
  | 'stale-match'
  | 'stale-generation'
  | 'sender-away'
  | 'partner-away'
  | 'partner-socket-closed'
  | 'wrong-role'
  | 'ice-cap';

export type ForwardDecision =
  | { readonly forward: true; readonly to: string }
  | { readonly forward: false; readonly reason: DiscardReason };

export function decideForward(input: ForwardInput): ForwardDecision {
  const { message, match } = input;
  const discard = (reason: DiscardReason): ForwardDecision => ({ forward: false, reason });

  if (!input.senderSocketCurrent) return discard('stale-socket');
  if (match === null) return discard('no-match');
  if (message.matchId !== match.matchId) return discard('stale-match');
  // Older and not-yet-issued generations are both stale (R8.9).
  if (message.gen !== match.gen) return discard('stale-generation');
  if (match.senderAway) return discard('sender-away');
  if (message.type === 'offer' && match.role !== 'offerer') return discard('wrong-role');
  if (message.type === 'answer' && match.role !== 'answerer') return discard('wrong-role');
  if (match.partnerAway) return discard('partner-away');
  if (!input.partnerSocketOpen) return discard('partner-socket-closed');
  if (message.type === 'ice' && match.iceForwarded >= ICE_BUFFER_MAX) return discard('ice-cap');
  return { forward: true, to: match.partnerId };
}
