/**
 * User-facing texts of the Lobby_Chat_View that do not belong to the chat
 * state machine: Report_Reason labels, microphone and outgoing-video status
 * lines, and the media notices (R10.5, R10.7, R10.9, R10.10, R11.5, R12.3).
 * Pure functions, no Svelte and no DOM.
 */
import type { ReportReason } from '@josschat/shared';
import type { ChatStateKind } from '../../engines/rtc/chatMachine';
import type { InteractionSnapshot } from '../../engines/rtc/interaction';
import type { MediaBoundarySnapshot, MicError } from '../../engines/rtc/mediaBoundary';

/** Human-readable label for every Report_Reason in `REPORT_REASONS`. */
export const REPORT_REASON_LABELS: Readonly<Record<ReportReason, string>> = Object.freeze({
  underage: 'Appears to be under 18',
  harassment: 'Harassment or bullying',
  hate: 'Hate speech or symbols',
  'violence-or-threats': 'Violence or threats',
  'non-consensual-content': 'Sexual content without consent',
  'spam-or-scam': 'Spam or scam',
  other: 'Something else',
});

/** R10.9 */
export const PAUSED_IN_MATCH_NOTICE = 'Your video was paused while this tab was hidden';
/** R10.10 */
export const PARTNER_VIDEO_PAUSED = "Partner's video is paused";
/** R10.7 */
export const TAP_TO_PLAY_LABEL = 'Tap to play';
export const TAP_TO_PLAY_HINT = 'Your browser blocked playback of your partner\u2019s video and audio.';
/** R3.11 */
export const SIGNED_OUT_MESSAGE = 'Signed out';
export const SIGN_OUT_FAILED = 'Could not sign out. Check your connection and try again.';
export const REPORT_NOTE = 'Reports contain only the match, the reason and the time. No screenshot or recording is taken.';

export type StatusTone = 'neutral' | 'pending' | 'ok' | 'error';

export interface MediaStatusLine {
  readonly label: string;
  readonly tone: StatusTone;
}

/** Microphone state, shown at all times (R11.5). */
export function describeMic(media: MediaBoundarySnapshot): MediaStatusLine {
  switch (media.mic) {
    case 'off':
      return { label: media.muted ? 'Microphone: off, muted' : 'Microphone: off until you start', tone: 'neutral' };
    case 'requesting':
      return { label: 'Microphone: waiting for permission', tone: 'pending' };
    case 'active':
      return media.muted ? { label: 'Microphone: muted', tone: 'pending' } : { label: 'Microphone: on', tone: 'ok' };
    case 'denied':
      return { label: 'Microphone: blocked', tone: 'error' };
    case 'unavailable':
      return { label: 'Microphone: unavailable', tone: 'error' };
    case 'lost':
      return { label: 'Microphone: disconnected', tone: 'error' };
  }
}

/** Microphone error message with a retry control (R10.5), or null when there is none. */
export function describeMicError(media: MediaBoundarySnapshot): string | null {
  if (media.mic === 'lost') {
    return 'Your microphone was disconnected. The chat continues with video only. Retry to use it again.';
  }
  if (media.mic !== 'denied' && media.mic !== 'unavailable') return null;
  return `${micErrorReason(media.micError)} The chat continues with video only.`;
}

function micErrorReason(error: MicError | null): string {
  switch (error?.reason) {
    case 'permission-denied':
      return 'Microphone access was blocked. Allow it in your browser settings, then retry.';
    case 'no-device':
      return 'No microphone was found.';
    case 'busy':
      return 'The microphone is in use by another app.';
    case 'insecure-origin':
      return 'The microphone needs a secure (HTTPS) connection.';
    case 'unsupported':
      return 'This browser cannot use a microphone here.';
    default:
      return 'The microphone could not start.';
  }
}

/** What the partner receives as video, shown at all times (R11.5). */
export function describeOutgoingVideo(media: MediaBoundarySnapshot): MediaStatusLine {
  if (media.cameraOff) return { label: 'Video: camera off, your partner sees a blank picture', tone: 'pending' };
  if (!media.active) return { label: 'Video: not sending', tone: 'neutral' };
  if (media.videoSource === 'blank') return { label: 'Video: no camera picture, your partner sees a blank picture', tone: 'error' };
  return { label: 'Video: on', tone: 'ok' };
}

/** Text in the Remote_Video area while no remote stream plays. Never names the partner. */
export function remotePlaceholder(kind: ChatStateKind): string {
  switch (kind) {
    case 'searching':
      return 'Looking for a partner…';
    case 'connecting':
      return 'Connecting to your partner…';
    case 'connected':
      return 'Waiting for your partner’s video…';
    case 'reconnecting':
      return 'Reconnecting…';
    case 'replaced':
      return 'JossChat is open in another tab.';
    case 'idle':
    case 'ended':
    case 'error':
      return 'Press Start to meet a random user.';
  }
}

/** Guest_Mode Connection_Status and Remote_Panel placeholder (M2.5 R2.3, R6.1). */
export const GUEST_STATUS_LABEL = 'Not signed in';
export const GUEST_REMOTE_PLACEHOLDER = 'Sign in to meet people';

/** Session read failed at `/` (M2.5 R1.8). */
export const SESSION_UNAVAILABLE_NOTICE = 'Sign-in status unavailable';

/** Cross-screen interaction texts (M3.1 R3.3, R7.2, R7.3, R7.5). */
export const THROW_FIREBALL_LABEL = 'Throw Fireball';
export const INTERACTION_UNAVAILABLE = 'Interaction unavailable';
export const INTERACTION_NEEDS_PARTNER = 'No partner connected: the fireball plays on your screen only';
export const FIREBALL_SEND_FAILED = 'Fireball could not be sent';

/**
 * Gesture_Tracking_Setting texts (M3.2 R7.1, R7.5). The switch has no combo
 * or gesture instructions (M3.2 R1.6).
 */
export const GESTURE_TRACKING_LABEL = 'Gesture tracking';
export const GESTURE_TRACKING_UNAVAILABLE = 'Gesture tracking unavailable';

/**
 * Hint line under the Throw Fireball button. Outside `connected` it names
 * the precondition; while connected it reports a failed send or an
 * unavailable channel, and is null when a throw can be sent.
 */
export function describeThrowHint(kind: ChatStateKind, interaction: InteractionSnapshot): string | null {
  if (kind !== 'connected') return INTERACTION_NEEDS_PARTNER;
  if (interaction.sendFailed) return FIREBALL_SEND_FAILED;
  if (!interaction.available) return INTERACTION_UNAVAILABLE;
  return null;
}

/**
 * Whether the Throw Fireball button is active. Connected: the channel rules apply.
 * Not connected: a local throw is possible unless one is already playing.
 */
export function isThrowAvailable(kind: ChatStateKind, interaction: InteractionSnapshot): boolean {
  return kind === 'connected' ? interaction.available : interaction.outgoing === null;
}

/** `m:ss` search time for the searching Chat_State (R6.8). */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/** Text chat panel (M6.1). */
export const TEXT_CHAT_TEXT = Object.freeze({
  HEADING: 'Chat',
  LIST_LABEL: 'Chat messages',
  INPUT_LABEL: 'Message',
  SELF: 'You',
  PARTNER: 'Partner',
  EMPTY: 'No messages yet.',
  NO_MATCH: 'Chat opens when you are connected to a partner.',
  WAITING: 'Connecting chat.',
  UNSUPPORTED: 'Chat is not available in this browser.',
  CLOSED: 'Chat is disconnected.',
  RATE_LIMITED: 'Slow down: wait a moment before sending again.',
  FAILED: 'Message not sent. Try again.',
  NOT_OPEN: 'Chat is not connected. Your message was kept.',
});

/** Why the chat input is disabled, or `null` while it can be used. */
export function chatInputBlockedReason(connected: boolean, status: 'unsupported' | 'waiting' | 'open' | 'closed'): string | null {
  if (!connected) return TEXT_CHAT_TEXT.NO_MATCH;
  switch (status) {
    case 'open':
      return null;
    case 'unsupported':
      return TEXT_CHAT_TEXT.UNSUPPORTED;
    case 'closed':
      return TEXT_CHAT_TEXT.CLOSED;
    default:
      return TEXT_CHAT_TEXT.WAITING;
  }
}
