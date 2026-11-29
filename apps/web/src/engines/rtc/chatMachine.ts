/**
 * Client Chat_State machine for the Lobby_Chat_View.
 *
 * A pure reducer: `transition(state, event, now)` returns the next state and a list of
 * declarative effect descriptors. It never touches sockets, timers, media or
 * RTCPeerConnection; the effect runner (`chatController`) executes the effects. `now`
 * comes from the runner's injected clock and is used only for the search-elapsed display.
 *
 * Inputs:
 * - user intents: start, next, stop, setPrivacy, reconnect, and report/block outcomes;
 * - validated server messages (`serverMessage` from @josschat/shared);
 * - signaling socket status (`SignalingStatus` from signalingClient);
 * - peer session state changes (`PeerSessionState` from peerConnection);
 * - timer expiry (Connect_Timeout UI fallback, search-elapsed tick).
 *
 * SDP and ICE messages are not handled here: the runner routes them straight to the peer
 * session, whose signalRouter discards stale ones (R8.4).
 *
 * Every match-bound effect carries the Match_ID and generation so the runner can drop it
 * when the Match changed before an asynchronous step finished (R14.5). A peer session is
 * only ever created for a Match the server announced (R13.2).
 *
 * Framework-independent: no Svelte or UI imports.
 */
import {
  CONNECT_TIMEOUT_MS,
  PROTOCOL_VERSION,
  type ClientMessage,
  type IceConfig,
  type MatchEndedReason,
  type Role,
  type ServerMessage,
} from '@josschat/shared';
import type { PeerSessionState } from './peerConnection';
import type { SignalTarget } from './signalRouter';
import type { SignalingStatus } from './signalingClient';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Interval of the search-elapsed display tick (R6.8). */
export const SEARCH_TICK_MS = 1_000;

/** User-facing texts. Exact strings required by the spec are marked with their requirement. */
export const CHAT_TEXT = Object.freeze({
  /** R7.3 */
  partnerLeft: 'Your partner left',
  /** R7.8 */
  connectFailed: 'Could not connect to your partner',
  /** R9.6 */
  relayFailed: 'Could not connect through the relay server',
  /** R9.5 */
  privacyUnavailable: 'Privacy mode needs a relay server, which is unavailable',
  /** R5.11 */
  replaced: 'JossChat is open in another tab',
  /** R3.11 */
  signedOut: 'Signed out',
  connectionLost: 'The chat ended because the connection was lost',
  partnerReconnecting: 'Your partner is reconnecting',
  attestationRequired: 'Confirm the adult attestation before you start',
  notEligible: 'This account cannot join the tester queue',
  rateLimited: 'Too many requests. Wait a moment and try again',
  serverError: 'Something went wrong on the server. Try again',
  reportSent: 'Report sent. You will not be matched with this person again',
  blocked: 'Blocked. You will not be matched with this person again',
  reportFailed: 'Could not send the report. Try again',
  blockFailed: 'Could not block this person. Try again',
});

export type ChatStateKind =
  | 'idle'
  | 'searching'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'ended'
  | 'replaced'
  | 'error';

/** Text shown and announced for each Chat_State (R13.3, R13.6). */
export const CHAT_STATE_LABELS: Readonly<Record<ChatStateKind, string>> = Object.freeze({
  idle: 'Ready',
  searching: 'Searching for a partner',
  connecting: 'Connecting to your partner',
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  ended: 'Chat ended',
  replaced: 'Open in another tab',
  error: 'Error',
});

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/**
 * Internal phase. `kind` (the Chat_State) is derived from the phase, the socket and the
 * match: for example a matched phase with a reconnecting socket shows `reconnecting`.
 */
export type ChatPhase = 'idle' | 'searching' | 'matched' | 'ended' | 'error' | 'replaced' | 'signed-out';

export type SocketPhase =
  /** No socket yet, or closed intentionally. */
  | 'idle'
  | 'connecting'
  /** Socket open, `hello` not received yet. */
  | 'open'
  /** `hello` received; requests may be sent. */
  | 'ready'
  | 'reconnecting'
  /** Terminal close (replaced or signed out). */
  | 'closed';

export type PeerPhase = 'none' | 'connecting' | 'connected' | 'interrupted';

export interface MatchContext {
  readonly matchId: string;
  /** Current Negotiation_Generation; null for a resumable Match before `match-resumed`. */
  readonly gen: number | null;
  readonly role: Role;
  /** Privacy_Mode the Match runs under (join-time value; `match-resumed` is authoritative). */
  readonly privacyMode: boolean;
  /** True while a peer session exists for this Match. */
  readonly peerOpen: boolean;
  /** Generation at which the current peer session was created; older peer events are stale. */
  readonly peerGen: number | null;
  readonly peer: PeerPhase;
  /** The partner's socket is in Reconnect_Grace (R7.4). */
  readonly partnerAway: boolean;
  /** `resume` sent, waiting for `match-resumed` (R7.5). */
  readonly resuming: boolean;
}

export type NoticeTone = 'info' | 'error';

export interface ChatNotice {
  readonly text: string;
  readonly tone: NoticeTone;
}

export interface ChatState {
  /** The Chat_State shown in the view (R13.3). */
  readonly kind: ChatStateKind;
  readonly phase: ChatPhase;
  readonly socket: SocketPhase;
  /** The Tester's Privacy_Mode preference; changes only in idle (R9.8). */
  readonly privacyMode: boolean;
  /** `hello.relayAvailable` of the current connection; null before the first `hello`. */
  readonly relayAvailable: boolean | null;
  readonly match: MatchContext | null;
  /** Last Match that ended locally: the report/block target after it ended (R12.9). */
  readonly lastMatchId: string | null;
  /** Microphone and Outgoing_Video_Track are requested (Start) and not yet stopped (Stop). */
  readonly mediaActive: boolean;
  readonly searchStartedAt: number | null;
  /** Elapsed search time for the display (R6.8). */
  readonly searchElapsedMs: number;
  readonly notice: ChatNotice | null;
}

export interface ChatMachineOptions {
  /** Persisted Privacy_Mode preference (R9.8). Defaults to off. */
  readonly privacyMode?: boolean;
}

export function initialChatState(options: ChatMachineOptions = {}): ChatState {
  return {
    kind: 'idle',
    phase: 'idle',
    socket: 'idle',
    privacyMode: options.privacyMode ?? false,
    relayAvailable: null,
    match: null,
    lastMatchId: null,
    mediaActive: false,
    searchStartedAt: null,
    searchElapsedMs: 0,
    notice: null,
  };
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type ChatTimer =
  | { readonly name: 'connect-timeout'; readonly matchId: string; readonly gen: number }
  | { readonly name: 'search-tick' };

export type ModerationAction = 'report' | 'block';

export type ChatEvent =
  | { readonly type: 'start' }
  | { readonly type: 'next' }
  | { readonly type: 'stop' }
  | { readonly type: 'setPrivacy'; readonly privacyMode: boolean }
  /** Explicit reconnect from the replaced state (R5.11). */
  | { readonly type: 'reconnect' }
  /** Response of a successful report or block request (R12.7, R12.9, R12.11). */
  | {
      readonly type: 'moderationResult';
      readonly action: ModerationAction;
      readonly matchId: string;
      readonly ended: boolean;
    }
  | { readonly type: 'moderationFailed'; readonly action: ModerationAction }
  | { readonly type: 'server'; readonly message: ServerMessage }
  | { readonly type: 'signaling'; readonly status: SignalingStatus }
  | {
      readonly type: 'peer';
      readonly matchId: string;
      /** The peer session's generation when it changed state. */
      readonly gen: number;
      readonly state: PeerSessionState;
    }
  | { readonly type: 'timer'; readonly timer: ChatTimer };

// ---------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------

export interface PeerSessionSpec {
  readonly matchId: string;
  readonly gen: number;
  readonly role: Role;
  readonly iceConfig: IceConfig;
  readonly privacyMode: boolean;
}

export type ChatEffect =
  | { readonly type: 'send'; readonly message: ClientMessage }
  /** Open the signaling socket (explicit reconnect after Replaced_Close). */
  | { readonly type: 'connectSocket' }
  /** Create a peer session for a Match that has none. */
  | ({ readonly type: 'createPeerSession' } & PeerSessionSpec)
  /** Close the Match's current peer session and create a new one (`renegotiate: 'fresh'`). */
  | ({ readonly type: 'rebuildPeer' } & PeerSessionSpec)
  /** Keep the peer session; apply the new generation and ICE_Config, then restart ICE. */
  | {
      readonly type: 'restartPeer';
      readonly matchId: string;
      readonly gen: number;
      readonly iceConfig: IceConfig;
      readonly reason: 'ice-restart' | 'resume';
    }
  | { readonly type: 'closePeer'; readonly matchId: string; readonly gen: number | null }
  /** Attach the outgoing tracks to the peer session's senders. */
  | { readonly type: 'attachMedia'; readonly matchId: string; readonly gen: number }
  | { readonly type: 'detachMedia'; readonly matchId: string }
  /** Request the microphone and start the Outgoing_Video_Track (R10.1). */
  | { readonly type: 'startMedia' }
  /** Stop the microphone and Outgoing_Video_Track; the Local_Preview keeps running (R14.2). */
  | { readonly type: 'stopMedia' }
  | { readonly type: 'setRouterCurrent'; readonly target: SignalTarget | null }
  | { readonly type: 'scheduleTimer'; readonly timer: ChatTimer; readonly delayMs: number }
  | { readonly type: 'cancelTimer'; readonly name: ChatTimer['name'] }
  | { readonly type: 'persistPrivacy'; readonly privacyMode: boolean }
  | { readonly type: 'navigate'; readonly to: '/login' }
  | { readonly type: 'announce'; readonly text: string; readonly politeness: 'polite' | 'assertive' };

export interface ChatTransition {
  readonly state: ChatState;
  readonly effects: readonly ChatEffect[];
}

// ---------------------------------------------------------------------------
// Controls (R13.3)
// ---------------------------------------------------------------------------

export interface ChatControls {
  readonly start: boolean;
  readonly next: boolean;
  readonly stop: boolean;
  readonly mute: boolean;
  readonly camera: boolean;
  readonly report: boolean;
  readonly block: boolean;
  readonly privacy: boolean;
  readonly reconnect: boolean;
}

/** Which controls apply to the current state; the view disables the rest (R13.3). */
export function controlsFor(state: ChatState): ChatControls {
  const live = state.phase !== 'replaced' && state.phase !== 'signed-out';
  const ready = state.socket === 'ready';
  const canStart =
    live &&
    (state.phase === 'idle' || state.phase === 'ended' || state.phase === 'error') &&
    state.socket !== 'reconnecting';
  const target = reportTarget(state);
  return {
    start: canStart,
    next: live && ready && state.match !== null && !state.match.resuming,
    stop: live && (state.phase === 'searching' || state.phase === 'matched' || state.phase === 'ended' || state.phase === 'error'),
    mute: live && state.mediaActive,
    camera: live && state.mediaActive,
    report: live && target !== null,
    block: live && target !== null,
    privacy: live && state.phase === 'idle' && state.socket !== 'reconnecting',
    reconnect: state.phase === 'replaced',
  };
}

/**
 * Match_ID a report or block names: the Current_Match, else the last Match that ended.
 * The server checks the report window and resolves the partner (R12.4, R12.10).
 */
export function reportTarget(state: ChatState): string | null {
  return state.match?.matchId ?? state.lastMatchId;
}

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Draft = Mutable<ChatState>;

class Ctx {
  readonly effects: ChatEffect[] = [];
  constructor(
    readonly s: Draft,
    readonly now: number,
  ) {}
  emit(effect: ChatEffect): void {
    this.effects.push(effect);
  }
  send(message: ClientMessage): void {
    this.emit({ type: 'send', message });
  }
  notice(text: string, tone: NoticeTone): void {
    this.s.notice = { text, tone };
  }
}

/**
 * Pure reducer. Returns the same state object and no effects when the event does not
 * apply (stale Match_ID or generation, control not available in the current state).
 */
export function transition(state: ChatState, event: ChatEvent, now: number): ChatTransition {
  const ctx = new Ctx({ ...state }, now);
  const handled = handle(ctx, event);
  if (!handled) return { state, effects: [] };
  ctx.s.kind = deriveKind(ctx.s);
  announce(ctx, state);
  return { state: ctx.s, effects: ctx.effects };
}

function handle(ctx: Ctx, event: ChatEvent): boolean {
  switch (event.type) {
    case 'start':
      return onStart(ctx);
    case 'next':
      return onNext(ctx);
    case 'stop':
      return onStop(ctx);
    case 'setPrivacy':
      return onSetPrivacy(ctx, event.privacyMode);
    case 'reconnect':
      return onReconnect(ctx);
    case 'moderationResult':
      return onModerationResult(ctx, event.action, event.ended);
    case 'moderationFailed':
      if (isTerminal(ctx.s)) return false;
      ctx.notice(event.action === 'report' ? CHAT_TEXT.reportFailed : CHAT_TEXT.blockFailed, 'error');
      return true;
    case 'server':
      return onServer(ctx, event.message);
    case 'signaling':
      return onSignaling(ctx, event.status);
    case 'peer':
      return onPeer(ctx, event.matchId, event.gen, event.state);
    case 'timer':
      return onTimer(ctx, event.timer);
  }
}

function isTerminal(s: ChatState): boolean {
  return s.phase === 'replaced' || s.phase === 'signed-out';
}

function deriveKind(s: ChatState): ChatStateKind {
  switch (s.phase) {
    case 'replaced':
      return 'replaced';
    case 'signed-out':
      return 'idle';
    case 'error':
      return 'error';
    default:
      break;
  }
  if (s.socket === 'reconnecting') return 'reconnecting';
  if (s.phase === 'matched' && s.match !== null) {
    const m = s.match;
    if (m.resuming || m.partnerAway || m.peer === 'interrupted') return 'reconnecting';
    return m.peer === 'connected' ? 'connected' : 'connecting';
  }
  if (s.phase === 'searching') return 'searching';
  if (s.phase === 'ended') return 'ended';
  return 'idle';
}

function announce(ctx: Ctx, prev: ChatState): void {
  const s = ctx.s;
  if (s.notice !== null && s.notice !== prev.notice) {
    ctx.emit({ type: 'announce', text: s.notice.text, politeness: s.notice.tone === 'error' ? 'assertive' : 'polite' });
  } else if (s.kind !== prev.kind) {
    ctx.emit({ type: 'announce', text: CHAT_STATE_LABELS[s.kind], politeness: 'polite' });
  }
}

// ----------------------------------------------------------------- helpers

function msg<T extends ClientMessage['type']>(
  type: T,
  fields: Omit<Extract<ClientMessage, { type: T }>, 'v' | 'type'>,
): ClientMessage {
  return { v: PROTOCOL_VERSION, type, ...fields } as ClientMessage;
}

function startMedia(ctx: Ctx): void {
  if (ctx.s.mediaActive) return;
  ctx.s.mediaActive = true;
  ctx.emit({ type: 'startMedia' });
}

function stopMedia(ctx: Ctx): void {
  if (!ctx.s.mediaActive) return;
  ctx.s.mediaActive = false;
  ctx.emit({ type: 'stopMedia' });
}

function beginSearch(ctx: Ctx): void {
  ctx.s.phase = 'searching';
  ctx.s.searchStartedAt = ctx.now;
  ctx.s.searchElapsedMs = 0;
  ctx.emit({ type: 'cancelTimer', name: 'search-tick' });
  ctx.emit({ type: 'scheduleTimer', timer: { name: 'search-tick' }, delayMs: SEARCH_TICK_MS });
}

function endSearch(ctx: Ctx): void {
  if (ctx.s.searchStartedAt === null) return;
  ctx.s.searchStartedAt = null;
  ctx.s.searchElapsedMs = 0;
  ctx.emit({ type: 'cancelTimer', name: 'search-tick' });
}

/**
 * Releases everything bound to the local Match: connect timer, media senders, peer
 * session, router target. Forgets the Match_ID before any later message is handled (R7.10).
 */
function teardownMatch(ctx: Ctx): void {
  const m = ctx.s.match;
  if (m === null) return;
  ctx.emit({ type: 'cancelTimer', name: 'connect-timeout' });
  if (m.peerOpen) {
    ctx.emit({ type: 'detachMedia', matchId: m.matchId });
    ctx.emit({ type: 'closePeer', matchId: m.matchId, gen: m.peerGen });
  }
  ctx.emit({ type: 'setRouterCurrent', target: null });
  ctx.s.match = null;
  ctx.s.lastMatchId = m.matchId;
}

/** Sends `join` with the current Privacy_Mode, or refuses when no relay exists (R9.5). */
function sendJoin(ctx: Ctx): void {
  if (ctx.s.privacyMode && ctx.s.relayAvailable !== true) {
    refusePrivacy(ctx);
    return;
  }
  ctx.send(msg('join', { privacyMode: ctx.s.privacyMode }));
}

function refusePrivacy(ctx: Ctx): void {
  endSearch(ctx);
  stopMedia(ctx);
  ctx.s.phase = 'idle';
  ctx.notice(CHAT_TEXT.privacyUnavailable, 'error');
}

function scheduleConnectTimeout(ctx: Ctx, matchId: string, gen: number): void {
  ctx.emit({ type: 'cancelTimer', name: 'connect-timeout' });
  ctx.emit({ type: 'scheduleTimer', timer: { name: 'connect-timeout', matchId, gen }, delayMs: CONNECT_TIMEOUT_MS });
}

/** Ends the local Match after a connection failure: ended + Start (R7.8, R9.6). */
function failMatch(ctx: Ctx, relay: boolean): void {
  teardownMatch(ctx);
  stopMedia(ctx);
  ctx.s.phase = 'ended';
  ctx.notice(relay ? CHAT_TEXT.relayFailed : CHAT_TEXT.connectFailed, 'error');
}

/** The partner left or the server ended the Match and requeued this Tester. */
function requeued(ctx: Ctx, notice: ChatNotice | null): void {
  teardownMatch(ctx);
  startMedia(ctx);
  beginSearch(ctx);
  ctx.s.notice = notice;
}

function toIdle(ctx: Ctx, notice: ChatNotice | null): void {
  teardownMatch(ctx);
  endSearch(ctx);
  stopMedia(ctx);
  ctx.s.phase = 'idle';
  ctx.s.notice = notice;
}

function currentMatch(ctx: Ctx, matchId: string): MatchContext | null {
  const m = ctx.s.match;
  return m !== null && m.matchId === matchId ? m : null;
}

function updateMatch(ctx: Ctx, patch: Partial<MatchContext>): MatchContext {
  const m = { ...(ctx.s.match as MatchContext), ...patch };
  ctx.s.match = m;
  return m;
}

// ----------------------------------------------------------------- intents

function onStart(ctx: Ctx): boolean {
  if (!controlsFor(ctx.s).start) return false;
  const s = ctx.s;
  s.notice = null;
  if (s.socket === 'ready' && s.privacyMode && s.relayAvailable !== true) {
    refusePrivacy(ctx);
    return true;
  }
  startMedia(ctx);
  beginSearch(ctx);
  // Before `hello` the join is sent once the server is ready (see onHello).
  if (s.socket === 'ready') sendJoin(ctx);
  return true;
}

function onNext(ctx: Ctx): boolean {
  const m = ctx.s.match;
  if (!controlsFor(ctx.s).next || m === null) return false;
  ctx.send(msg('next', { matchId: m.matchId }));
  // The server requeues this Tester (R7.1).
  requeued(ctx, null);
  return true;
}

function onStop(ctx: Ctx): boolean {
  if (!controlsFor(ctx.s).stop) return false;
  const active = ctx.s.phase === 'searching' || ctx.s.phase === 'matched';
  if (active && ctx.s.socket === 'ready') ctx.send(msg('stop', {}));
  toIdle(ctx, null);
  return true;
}

function onSetPrivacy(ctx: Ctx, privacyMode: boolean): boolean {
  if (!controlsFor(ctx.s).privacy || ctx.s.privacyMode === privacyMode) return false;
  ctx.s.privacyMode = privacyMode;
  if (ctx.s.notice?.text === CHAT_TEXT.privacyUnavailable) ctx.s.notice = null;
  ctx.emit({ type: 'persistPrivacy', privacyMode });
  return true;
}

function onReconnect(ctx: Ctx): boolean {
  if (ctx.s.phase !== 'replaced') return false;
  ctx.s.phase = 'idle';
  ctx.s.notice = null;
  ctx.emit({ type: 'connectSocket' });
  return true;
}

function onModerationResult(ctx: Ctx, action: ModerationAction, ended: boolean): boolean {
  if (isTerminal(ctx.s)) return false;
  const confirmation: ChatNotice = { text: action === 'report' ? CHAT_TEXT.reportSent : CHAT_TEXT.blocked, tone: 'info' };
  if (!ended) {
    // A previous partner: the Current_Match continues (R12.9).
    ctx.s.notice = confirmation;
    return true;
  }
  // The server ended the Current_Match and requeued this Tester (R12.7, R12.11). Without a
  // local Match (already left via Next, Stop or a failure) only confirm: entering searching
  // here would show a search that no `join` backs.
  if (ctx.s.match === null) ctx.s.notice = confirmation;
  else requeued(ctx, confirmation);
  return true;
}

// ----------------------------------------------------------------- signaling status

function onSignaling(ctx: Ctx, status: SignalingStatus): boolean {
  const s = ctx.s;
  if (isTerminal(s)) return false;
  switch (status.kind) {
    case 'idle':
      s.socket = 'idle';
      return true;
    case 'connecting':
      // Keep `reconnecting` until a new `hello` arrives.
      if (s.socket !== 'reconnecting') s.socket = 'connecting';
      return true;
    case 'open':
      if (s.socket !== 'reconnecting') s.socket = 'open';
      return true;
    case 'reconnecting':
      // The Peer_Connection stays up; the Match is resumed after `hello` (R7.5, R7.7).
      s.socket = 'reconnecting';
      if (s.match !== null) updateMatch(ctx, { resuming: false });
      return true;
    case 'closed-terminal':
      teardownMatch(ctx);
      endSearch(ctx);
      stopMedia(ctx);
      s.socket = 'closed';
      if (status.terminal === 'replaced') {
        s.phase = 'replaced';
        ctx.notice(CHAT_TEXT.replaced, 'error');
      } else {
        s.phase = 'signed-out';
        ctx.notice(CHAT_TEXT.signedOut, 'info');
        ctx.emit({ type: 'navigate', to: '/login' });
      }
      return true;
  }
}

// ----------------------------------------------------------------- server messages

function onServer(ctx: Ctx, message: ServerMessage): boolean {
  if (isTerminal(ctx.s)) return false;
  switch (message.type) {
    case 'hello':
      return onHello(ctx, message);
    case 'searching':
      // Confirmation only; the local searching phase was entered on join (R6.1).
      return false;
    case 'matched':
      return onMatched(ctx, message);
    case 'match-resumed':
      return onMatchResumed(ctx, message);
    case 'partner-resumed':
      return onPartnerResumed(ctx, message);
    case 'partner-reconnecting': {
      const m = currentMatch(ctx, message.matchId);
      if (m === null || m.partnerAway) return false;
      updateMatch(ctx, { partnerAway: true });
      // The server does not enforce the connect deadline during Reconnect_Grace.
      ctx.emit({ type: 'cancelTimer', name: 'connect-timeout' });
      ctx.notice(CHAT_TEXT.partnerReconnecting, 'info');
      return true;
    }
    case 'negotiation':
      return onNegotiation(ctx, message);
    case 'partner-left':
      if (currentMatch(ctx, message.matchId) === null) return false;
      // The server requeues the remaining Tester (R7.3).
      requeued(ctx, { text: CHAT_TEXT.partnerLeft, tone: 'info' });
      return true;
    case 'match-ended':
      return onMatchEnded(ctx, message.matchId, message.reason);
    case 'error':
      return onError(ctx, message.code);
    case 'offer':
    case 'answer':
    case 'ice':
    case 'ping':
      return false;
  }
}

function onHello(ctx: Ctx, message: Extract<ServerMessage, { type: 'hello' }>): boolean {
  const s = ctx.s;
  s.socket = 'ready';
  s.relayAvailable = message.relayAvailable;
  const server = message.state;

  if (server.kind === 'resumable') {
    const local = s.match;
    if (local !== null && local.matchId === server.matchId) {
      ctx.send(msg('resume', { matchId: local.matchId, peerAlive: local.peerOpen }));
      updateMatch(ctx, { resuming: true });
      return true;
    }
    if (local === null && s.lastMatchId === server.matchId) {
      // This Tester already left that Match locally (e.g. Stop while offline): end it.
      ctx.send(msg('stop', {}));
      if (s.phase === 'searching') sendJoin(ctx);
      return true;
    }
    // A Match this tab does not hold (page reload): resume it without a peer.
    teardownMatch(ctx);
    endSearch(ctx);
    startMedia(ctx);
    ctx.send(msg('resume', { matchId: server.matchId, peerAlive: false }));
    s.phase = 'matched';
    s.notice = null;
    s.match = {
      matchId: server.matchId,
      gen: null,
      role: server.role,
      privacyMode: s.privacyMode,
      peerOpen: false,
      peerGen: null,
      peer: 'none',
      partnerAway: false,
      resuming: true,
    };
    return true;
  }

  if (s.match !== null) {
    // The server no longer holds our Match.
    toIdle(ctx, { text: CHAT_TEXT.connectionLost, tone: 'error' });
    return true;
  }
  if (server.kind === 'searching') {
    if (s.phase !== 'searching') {
      startMedia(ctx);
      beginSearch(ctx);
    }
    return true;
  }
  // Server idle: a searching Tester was removed from the queue when the socket closed (R6.7).
  if (s.phase === 'searching') sendJoin(ctx);
  return true;
}

function onMatched(ctx: Ctx, message: Extract<ServerMessage, { type: 'matched' }>): boolean {
  const s = ctx.s;
  // Only a searching Tester accepts a Match; otherwise a Stop is already on its way.
  if (s.phase !== 'searching' || s.match !== null) return false;
  endSearch(ctx);
  startMedia(ctx);
  const spec: PeerSessionSpec = {
    matchId: message.matchId,
    gen: message.gen,
    role: message.role,
    iceConfig: message.iceConfig,
    privacyMode: s.privacyMode,
  };
  s.phase = 'matched';
  s.notice = null;
  s.match = {
    matchId: spec.matchId,
    gen: spec.gen,
    role: spec.role,
    privacyMode: spec.privacyMode,
    peerOpen: true,
    peerGen: spec.gen,
    peer: 'connecting',
    partnerAway: false,
    resuming: false,
  };
  ctx.emit({ type: 'setRouterCurrent', target: { matchId: spec.matchId, gen: spec.gen } });
  ctx.emit({ type: 'createPeerSession', ...spec });
  ctx.emit({ type: 'attachMedia', matchId: spec.matchId, gen: spec.gen });
  scheduleConnectTimeout(ctx, spec.matchId, spec.gen);
  return true;
}

/** Applies a new generation after resumption: keep the peer (ice-restart) or rebuild it (fresh). */
function applyResume(
  ctx: Ctx,
  m: MatchContext,
  gen: number,
  iceConfig: IceConfig,
  renegotiate: 'ice-restart' | 'fresh',
  patch: Partial<MatchContext>,
): void {
  const keep = renegotiate === 'ice-restart' && m.peerOpen;
  const next = updateMatch(ctx, { ...patch, gen });
  ctx.emit({ type: 'setRouterCurrent', target: { matchId: next.matchId, gen } });
  if (keep) {
    ctx.emit({ type: 'restartPeer', matchId: next.matchId, gen, iceConfig, reason: 'resume' });
  } else {
    const spec: PeerSessionSpec = {
      matchId: next.matchId,
      gen,
      role: next.role,
      iceConfig,
      privacyMode: next.privacyMode,
    };
    if (m.peerOpen) ctx.emit({ type: 'rebuildPeer', ...spec });
    else ctx.emit({ type: 'createPeerSession', ...spec });
    ctx.emit({ type: 'attachMedia', matchId: next.matchId, gen });
    updateMatch(ctx, { peerOpen: true, peerGen: gen, peer: 'connecting' });
  }
  // A connection that stayed up needs no new deadline; the peer reports it again (R7.5).
  if (ctx.s.match?.peer === 'connected') ctx.emit({ type: 'cancelTimer', name: 'connect-timeout' });
  else scheduleConnectTimeout(ctx, next.matchId, gen);
}

function onMatchResumed(ctx: Ctx, message: Extract<ServerMessage, { type: 'match-resumed' }>): boolean {
  const m = currentMatch(ctx, message.matchId);
  if (m === null || !m.resuming) return false;
  if (m.gen !== null && message.gen <= m.gen) return false;
  // `privacyMode` is the join-time setting and is authoritative for the rebuilt peer (R9.4).
  applyResume(ctx, m, message.gen, message.iceConfig, message.renegotiate, {
    role: message.role,
    privacyMode: message.privacyMode,
    resuming: false,
  });
  if (ctx.s.notice?.text === CHAT_TEXT.partnerReconnecting) ctx.s.notice = null;
  return true;
}

function onPartnerResumed(ctx: Ctx, message: Extract<ServerMessage, { type: 'partner-resumed' }>): boolean {
  const m = currentMatch(ctx, message.matchId);
  if (m === null || m.resuming || m.gen === null || message.gen <= m.gen) return false;
  applyResume(ctx, m, message.gen, message.iceConfig, message.renegotiate, { partnerAway: false });
  if (ctx.s.notice?.text === CHAT_TEXT.partnerReconnecting) ctx.s.notice = null;
  return true;
}

function onNegotiation(ctx: Ctx, message: Extract<ServerMessage, { type: 'negotiation' }>): boolean {
  const m = currentMatch(ctx, message.matchId);
  if (m === null || !m.peerOpen || m.gen === null || message.gen <= m.gen) return false;
  updateMatch(ctx, { gen: message.gen });
  ctx.emit({ type: 'setRouterCurrent', target: { matchId: m.matchId, gen: message.gen } });
  ctx.emit({ type: 'restartPeer', matchId: m.matchId, gen: message.gen, iceConfig: message.iceConfig, reason: 'ice-restart' });
  // The peer session ends the Match after ICE_RESTART_GRACE_MS; this is the UI fallback.
  if (m.peer === 'connected') ctx.emit({ type: 'cancelTimer', name: 'connect-timeout' });
  else scheduleConnectTimeout(ctx, m.matchId, message.gen);
  return true;
}

function onMatchEnded(ctx: Ctx, matchId: string, reason: MatchEndedReason): boolean {
  const m = currentMatch(ctx, matchId);
  if (m === null) return false;
  switch (reason) {
    case 'next':
    case 'blocked':
      // This Tester ended it and the server requeued it (R7.1, R12.1).
      requeued(ctx, ctx.s.notice);
      return true;
    case 'stop':
      toIdle(ctx, null);
      return true;
    case 'timeout':
    case 'connect-failed':
      failMatch(ctx, m.privacyMode);
      return true;
    case 'disconnect':
      // Resume after the Match ended, or Reconnect_Grace expired (R7.6).
      toIdle(ctx, { text: CHAT_TEXT.connectionLost, tone: 'error' });
      return true;
  }
}

function onError(ctx: Ctx, code: Extract<ServerMessage, { type: 'error' }>['code']): boolean {
  const s = ctx.s;
  const joining = s.phase === 'searching' && s.match === null;
  switch (code) {
    case 'attestation-required':
    case 'not-eligible':
      if (!joining) return false;
      endSearch(ctx);
      stopMedia(ctx);
      s.phase = 'error';
      ctx.notice(code === 'attestation-required' ? CHAT_TEXT.attestationRequired : CHAT_TEXT.notEligible, 'error');
      return true;
    case 'relay-unavailable':
      if (!joining) return false;
      s.relayAvailable = false;
      refusePrivacy(ctx);
      return true;
    case 'request-rejected':
      // A refused `resume` ends the local Match; a refused `restart-ice` is left to the
      // peer session's ICE_RESTART_GRACE_MS.
      if (s.match === null || !s.match.resuming) return false;
      toIdle(ctx, { text: CHAT_TEXT.connectionLost, tone: 'error' });
      return true;
    case 'rate-limited':
      ctx.notice(CHAT_TEXT.rateLimited, 'error');
      return true;
    case 'internal':
      ctx.notice(CHAT_TEXT.serverError, 'error');
      return true;
    case 'oversize':
    case 'invalid-json':
    case 'schema':
    case 'unsupported-version':
      // Rejections of a malformed client message; no Chat_State change.
      return false;
  }
}

// ----------------------------------------------------------------- peer and timers

function onPeer(ctx: Ctx, matchId: string, gen: number, peer: PeerSessionState): boolean {
  const m = currentMatch(ctx, matchId);
  // Events of a closed or replaced peer session are stale.
  if (m === null || !m.peerOpen || m.peerGen === null || gen < m.peerGen) return false;
  switch (peer.kind) {
    case 'connecting':
      if (m.peer === 'connecting') return false;
      updateMatch(ctx, { peer: 'connecting' });
      return true;
    case 'connected':
      if (m.peer === 'connected') return false;
      updateMatch(ctx, { peer: 'connected' });
      ctx.emit({ type: 'cancelTimer', name: 'connect-timeout' });
      return true;
    case 'interrupted':
      if (m.peer === 'interrupted') return false;
      updateMatch(ctx, { peer: 'interrupted' });
      return true;
    case 'failed': {
      // The Offerer's session already sent `connect-failed` for ICE failures; report
      // negotiation errors here so the server ends the Match for both (R7.8, R7.9).
      if (peer.reason === 'negotiation-error' && m.gen !== null) {
        ctx.send(
          msg('connect-failed', { matchId: m.matchId, gen: m.gen, reason: m.privacyMode ? 'relay-failed' : 'ice-failed' }),
        );
      }
      failMatch(ctx, peer.reason === 'relay-failed' || m.privacyMode);
      return true;
    }
    case 'closed':
      return false;
  }
}

function onTimer(ctx: Ctx, timer: ChatTimer): boolean {
  const s = ctx.s;
  if (timer.name === 'search-tick') {
    if (s.phase !== 'searching' || s.searchStartedAt === null) return false;
    s.searchElapsedMs = Math.max(0, ctx.now - s.searchStartedAt);
    ctx.emit({ type: 'scheduleTimer', timer: { name: 'search-tick' }, delayMs: SEARCH_TICK_MS });
    return true;
  }
  const m = currentMatch(ctx, timer.matchId);
  if (m === null || m.gen !== timer.gen || m.peer === 'connected') return false;
  // Connect_Timeout UI fallback: the server reaper ends the Match too (R7.8).
  ctx.send(msg('connect-failed', { matchId: m.matchId, gen: timer.gen, reason: 'timeout' }));
  failMatch(ctx, m.privacyMode);
  return true;
}
