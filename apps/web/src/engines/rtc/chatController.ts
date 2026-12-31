/**
 * Chat effect runner for the Lobby_Chat_View (R7.10, R13.2, R14.1, R14.3, R14.5).
 *
 * Feeds every input (user intents, validated server messages, signaling status, peer
 * session state changes, timer expiry, moderation responses) into the pure
 * `chatMachine.transition` and executes the effect descriptors it returns against the
 * signaling client, the signal router, the peer session and the media boundary.
 *
 * Events are processed one at a time from a queue: an effect that synchronously causes a
 * new event (for example `connect()` reporting `connecting`) never re-enters the reducer,
 * and every effect of one transition runs before the next event is handled. This is what
 * makes "forget the old Match before handling a message for a new one" (R7.10) hold.
 *
 * Stale-safety:
 * - Effects that create or change a peer (`createPeerSession`, `rebuildPeer`,
 *   `restartPeer`, `attachMedia`) run only when their Match_ID and generation equal the
 *   machine's current Match after the transition; otherwise they are dropped.
 * - Each peer session gets a token. State changes and remote tracks of a session whose
 *   token is no longer current (closed or replaced) are ignored.
 * - Replacing a peer detaches the media senders and closes the old session first, then
 *   points the router at the new generation, then creates the new session.
 * - A peer session is only ever created from a machine effect, which the machine emits
 *   only for a Match the server announced (R13.2).
 *
 * Published state is plain, frozen, JSON-representable UI data and is only re-published
 * when it differs from the previous one. It holds no media objects, sessions or
 * per-frame data; the remote `MediaStream` is delivered through `onRemoteStream`.
 *
 * Ownership: the controller owns the signaling client, the router, every peer session and
 * the media boundary it is given, and disposes them in `dispose()`. `MediaBoundary.dispose`
 * stops the outgoing tracks and only unsubscribes from the Render_Engine; the M1 Playground
 * session keeps owning (and disposing) the Render_Engine and the camera.
 *
 * Framework-independent: no Svelte or UI imports.
 */
import { CHAT_CHANNEL_LABEL, INTERACTION_CHANNEL_LABEL, type ReportReason, type ServerMessage } from '@josschat/shared';
import {
  CHAT_STATE_LABELS,
  controlsFor,
  initialChatState,
  reportTarget,
  transition,
  type ChatControls,
  type ChatEffect,
  type ChatEvent,
  type ChatNotice,
  type ChatState,
  type ChatStateKind,
  type ChatTimer,
  type ModerationAction,
  type PeerSessionSpec,
} from './chatMachine';
import {
  createInteractionSession,
  FIREBALL_FLIGHT_MS,
  type InteractionChangeCause,
  type InteractionSession,
  type InteractionSnapshot,
} from './interaction';
import { createTextChatSession, IDLE_TEXT_CHAT, type ChatSendResult, type TextChatSession, type TextChatSnapshot } from './textChat';
import type { DiagnosticsEvent, DiagnosticsSink } from './diagnostics';
import type { MediaBoundary, MediaBoundarySnapshot, MediaControlResult } from './mediaBoundary';
import { createPeerSession, type PeerSession, type PeerSessionOptions } from './peerConnection';
import { createSignalRouter, type InboundSignal, type SignalRouter } from './signalRouter';
import {
  createSignalingClient,
  type SignalingClient,
  type SignalingClientOptions,
  type SignalingStatus,
} from './signalingClient';

/**
 * Reconnect attempt from which the session is re-checked with `GET /api/me`. A rejected
 * upgrade (expired or revoked session) shows up in the browser only as close code 1006,
 * so without this check the client would back off forever (R3.11).
 */
export const SESSION_RECHECK_ATTEMPT = 3;

export const ME_PATH = '/api/me';
export const REPORT_PATH = '/api/report';
export const BLOCK_PATH = '/api/block';

/** Interaction state while no interaction session exists (no Current_Match, or a guest). */
export const IDLE_INTERACTION: InteractionSnapshot = Object.freeze({
  status: 'waiting',
  available: false,
  sendFailed: false,
  outgoing: null,
  incoming: null,
  landedOutgoing: null,
  landedIncoming: null,
});

const INTERACTION_ANNOUNCEMENTS: Readonly<Record<InteractionChangeCause, string>> = Object.freeze({
  sent: 'Fireball sent',
  received: 'Fireball received',
});

export interface ChatAnnouncement {
  /** Increments per announcement, so the view can re-announce an identical text. */
  readonly id: number;
  readonly text: string;
  readonly politeness: 'polite' | 'assertive';
}

/** UI-relevant state only. Plain data; no media objects, sessions or per-frame values. */
export interface ChatUiState {
  readonly kind: ChatStateKind;
  /** Text of the current Chat_State (R13.3). */
  readonly label: string;
  readonly controls: ChatControls;
  readonly notice: ChatNotice | null;
  readonly privacyMode: boolean;
  readonly relayAvailable: boolean | null;
  readonly searchElapsedMs: number;
  /** A Current_Match exists (the Remote_Video area applies). */
  readonly inMatch: boolean;
  /** Report or block request in flight; the view disables both controls meanwhile. */
  readonly moderationPending: ModerationAction | null;
  readonly media: MediaBoundarySnapshot;
  readonly announcement: ChatAnnouncement | null;
  /** Cross-screen interaction of the Current_Match; `IDLE_INTERACTION` without one. */
  readonly interaction: InteractionSnapshot;
  /** Text chat of the Current_Match (M6.1); `IDLE_TEXT_CHAT` without one. */
  readonly textChat: TextChatSnapshot;
  /** Landed keys for the Impact triggers (M7.1); see `landedImpactKeys`. */
  readonly impactKeys: ImpactKeys;
}
/**
 * Landed keys (M7.1): `matchId:id` for a flight of the Match's interaction session,
 * `local:id` for a local-only flight. Null when no landed flight applies.
 */
export interface ImpactKeys {
  /** Targets the Remote_Panel. */
  readonly outgoing: string | null;
  /** Targets the Local_Panel. */
  readonly incoming: string | null;
}
export const NO_IMPACT_KEYS: ImpactKeys = Object.freeze({ outgoing: null, incoming: null });

export type ChatUiListener = (state: ChatUiState) => void;
export type RemoteStreamListener = (stream: MediaStream | null) => void;

export interface ChatTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Pick<Response, 'status' | 'ok' | 'json'>>;

export type SignalingFactory = (
  options: Pick<SignalingClientOptions, 'onMessage' | 'onStatus'>,
) => SignalingClient;

export type PeerSessionFactory = (options: PeerSessionOptions) => PeerSession;

export interface ChatControllerOptions {
  /** Outgoing_Media_Boundary. The controller takes ownership and disposes it. */
  readonly media: MediaBoundary;
  /** Persisted Privacy_Mode preference (R9.8). */
  readonly privacyMode?: boolean;
  /** Stores the Privacy_Mode preference (the view uses `localStorage`). */
  readonly persistPrivacy?: (privacyMode: boolean) => void;
  /** Navigation request from the machine (signed out → Login_View). */
  readonly navigate?: (to: '/login') => void;
  /** Called when an effect throws. Receives the effect type only, never message content. */
  readonly onEffectError?: (effect: ChatEffect['type'], error: unknown) => void;
  /** Injected for tests. Default: `createSignalingClient` on same-origin `/ws`. */
  readonly createSignaling?: SignalingFactory;
  /** Injected for tests. Default: `createSignalRouter()`. */
  readonly router?: SignalRouter;
  /** Injected for tests. Default: `createPeerSession` with the browser `RTCPeerConnection`. */
  readonly createPeer?: PeerSessionFactory;
  /** Injected for tests. Default: global `fetch`. */
  readonly fetch?: FetchLike;
  /** Injected for tests. Default: `Date.now`. */
  readonly now?: () => number;
  /** Injected for tests. Default: global timer functions. */
  readonly timers?: ChatTimers;
  /**
   * Opt-in connection diagnostics (`?rtcDebug=1`), passed to every peer session. Receives
   * message types, error and close codes, failure reasons and Chat_State kinds only.
   */
  readonly diagnostics?: DiagnosticsSink;
  /** Diagnostics A/B switch: no Interaction_Channel; the interaction reports unavailable. */
  readonly disableDataChannel?: boolean;
}

export interface ChatController {
  readonly snapshot: ChatUiState;
  /** Called on every UI state change. Returns an unsubscribe function. */
  subscribe(listener: ChatUiListener): () => void;
  /** Remote stream for the Remote_Video element; `null` when there is none. Returns an unsubscribe function. */
  onRemoteStream(listener: RemoteStreamListener): () => void;
  readonly remoteStream: MediaStream | null;
  /** Opens the Signaling_Socket. Call once when the view mounts. */
  connect(): void;
  start(): void;
  next(): void;
  stop(): void;
  setPrivacy(privacyMode: boolean): void;
  /** Explicit reconnect after Replaced_Close (R5.11). */
  reconnect(): void;
  /** Reports the Current_Match partner, or the last one within the report window. */
  report(reason: ReportReason): Promise<void>;
  block(): Promise<void>;
  setMuted(muted: boolean): MediaControlResult;
  setCameraOff(cameraOff: boolean): Promise<MediaControlResult>;
  retryMic(): Promise<void>;
  /**
   * Sends one Fireball_Throw over the Interaction_Channel when available; otherwise a no-op.
   * Returns true exactly when the throw was sent and an Outgoing_Throw started (M3.2 R3.7).
   */
  throwFireball(): boolean;
  /** Sends one chat message on the Current_Match's Chat_Channel (M6.1); `not-open` without one. */
  sendChatMessage(text: string): ChatSendResult;
  /**
   * Plays the Outgoing_Throw visual locally while no partner is connected. Sends nothing.
   * Returns true exactly when a local flight started; false while connected, while a
   * flight is playing, or after dispose.
   */
  throwFireballLocal(): boolean;
  /**
   * Cancels every pending flight without landing it and ends running Impacts (M7.1:
   * camera stop and the Paused_State). Sends nothing.
   */
  cancelFlights(): void;
  /** Closes the peer and the socket, stops the outgoing tracks and clears timers. Idempotent. */
  dispose(): void;
}

const defaultTimers: ChatTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init);

interface ActivePeer {
  readonly token: number;
  readonly session: PeerSession;
}

export function createChatController(options: ChatControllerOptions): ChatController {
  const { media } = options;
  const timers = options.timers ?? defaultTimers;
  const now = options.now ?? Date.now;
  const doFetch = options.fetch ?? defaultFetch;
  const router = options.router ?? createSignalRouter();
  const createPeer = options.createPeer ?? createPeerSession;
  const diagnostics = options.diagnostics;
  const disableDataChannel = options.disableDataChannel === true;

  /** Records one diagnostics event; a no-op without a sink. A failing sink never breaks chat. */
  function note(event: DiagnosticsEvent): void {
    if (diagnostics === undefined) return;
    try {
      diagnostics.record(event);
    } catch {
      // Diagnostics are best-effort and never logged.
    }
  }

  let disposed = false;
  let state: ChatState = initialChatState({ privacyMode: options.privacyMode ?? false });
  const queue: ChatEvent[] = [];
  let draining = false;

  let peer: ActivePeer | null = null;
  let peerToken = 0;
  let remoteStream: MediaStream | null = null;
  /** Interaction session of one Match; survives peer rebuilds within that Match (R6.2). */
  let interaction: InteractionSession | null = null;
  let interactionMatchId: string | null = null;
  /** Text chat session of one Match (M6.1); survives ICE restarts and peer rebuilds within it. */
  let textChat: TextChatSession | null = null;
  let textChatMatchId: string | null = null;
  const timerHandles = new Map<ChatTimer['name'], unknown>();
  /** Local-only Outgoing_Throw played while no partner is connected; never sent anywhere. */
  let localFlight: number | null = null;
  let localFlightTimer: unknown = null;
  let nextLocalFlightId = 1;
  /** Id of the last local flight that completed (M7.1); set only by its completion timer. */
  let localLanded: number | null = null;

  let moderationPending: ModerationAction | null = null;
  let sessionCheckPending = false;
  const requests = new Set<AbortController>();

  let announcement: ChatAnnouncement | null = null;
  let announcementId = 0;

  const uiListeners = new Set<ChatUiListener>();
  const streamListeners = new Set<RemoteStreamListener>();
  let snapshot = buildUiState();
  let snapshotKey = JSON.stringify(snapshot);

  /** Last Chat_State kind recorded to the diagnostics. */
  let notedChatState: ChatStateKind | null = null;

  const signalingCallbacks: Pick<SignalingClientOptions, 'onMessage' | 'onStatus'> = {
    onMessage: (message) => onServerMessage(message),
    onStatus: (status) => onSignalingStatus(status),
  };
  const signaling =
    options.createSignaling !== undefined
      ? options.createSignaling(signalingCallbacks)
      : defaultSignaling(signalingCallbacks, diagnostics === undefined ? undefined : note);

  const unsubscribeMedia = media.subscribe(() => publish());

  // ------------------------------------------------------------------ state publishing

  function buildUiState(): ChatUiState {
    return Object.freeze({
      kind: state.kind,
      label: CHAT_STATE_LABELS[state.kind],
      controls: controlsFor(state),
      notice: state.notice,
      privacyMode: state.privacyMode,
      relayAvailable: state.relayAvailable,
      searchElapsedMs: state.searchElapsedMs,
      inMatch: state.match !== null,
      moderationPending,
      media: media.snapshot,
      announcement,
      interaction: withLocalFlight(interaction?.snapshot ?? IDLE_INTERACTION),
      impactKeys: landedImpactKeys(),
      // Only the Current_Match's chat: a Match that ended without an open peer shows nothing.
      textChat: textChat !== null && state.match !== null && textChatMatchId === state.match.matchId ? textChat.snapshot : IDLE_TEXT_CHAT,
    });
  }

  function withLocalFlight(base: InteractionSnapshot): InteractionSnapshot {
    if (localFlight === null && localLanded === null) return base;
    return Object.freeze({
      ...base,
      outgoing: localFlight ?? base.outgoing,
      landedOutgoing: localLanded ?? base.landedOutgoing,
    });
  }
  /** A local landing exists only while not connected, so it never competes with the session's. */
  function landedImpactKeys(): ImpactKeys {
    const session = interaction?.snapshot ?? IDLE_INTERACTION;
    const scope = interactionMatchId;
    const outgoing =
      localLanded !== null
        ? `local:${localLanded}`
        : scope !== null && session.landedOutgoing !== null
          ? `${scope}:${session.landedOutgoing}`
          : null;
    const incoming = scope !== null && session.landedIncoming !== null ? `${scope}:${session.landedIncoming}` : null;
    return outgoing === null && incoming === null ? NO_IMPACT_KEYS : Object.freeze({ outgoing, incoming });
  }

  function clearLocalFlight(): void {
    if (localFlightTimer !== null) {
      timers.clearTimeout(localFlightTimer);
      localFlightTimer = null;
    }
    localFlight = null;
    localLanded = null;
  }
  function publish(): void {
    if (disposed) return;
    const next = buildUiState();
    // Event-rate only (never per frame): a structural comparison of plain data is cheap.
    const key = JSON.stringify(next);
    if (key === snapshotKey) return;
    snapshot = next;
    snapshotKey = key;
    for (const listener of [...uiListeners]) {
      try {
        listener(snapshot);
      } catch {
        // A failing view listener must not break the runner.
      }
    }
  }

  function setRemoteStream(stream: MediaStream | null): void {
    if (stream === remoteStream) return;
    remoteStream = stream;
    for (const listener of [...streamListeners]) {
      try {
        listener(stream);
      } catch {
        // A failing view listener must not break the runner.
      }
    }
  }

  // ------------------------------------------------------------------ event loop

  function dispatch(event: ChatEvent): void {
    if (disposed) return;
    queue.push(event);
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0 && !disposed) {
        const next = queue.shift() as ChatEvent;
        const result = transition(state, next, now());
        state = result.state;
        for (const effect of result.effects) {
          if (disposed) break;
          try {
            runEffect(effect);
          } catch (error: unknown) {
            options.onEffectError?.(effect.type, error);
          }
        }
      }
    } finally {
      draining = false;
      queue.length = 0;
    }
    // Chat_State gate: leaving `connected` clears both flights (R6.1).
    if (!disposed) interaction?.setConnected(state.kind === 'connected');
    // A partner arrived mid-flight: drop the local flight so nothing plays twice.
    if (!disposed && state.kind === 'connected') clearLocalFlight();
    if (diagnostics !== undefined && !disposed && state.kind !== notedChatState) {
      notedChatState = state.kind;
      note({ kind: 'chat-state', value: state.kind });
    }
    publish();
  }

  function onServerMessage(message: ServerMessage): void {
    if (disposed) return;
    if (diagnostics !== undefined) {
      note(
        message.type === 'error'
          ? { kind: 'signal', dir: 'received', type: message.type, code: message.code }
          : { kind: 'signal', dir: 'received', type: message.type },
      );
    }
    if (message.type === 'offer' || message.type === 'answer' || message.type === 'ice') {
      // The session's router discards stale signals and buffers early ICE (R8.4, R8.6).
      routeSignal(message);
      return;
    }
    dispatch({ type: 'server', message });
  }

  function routeSignal(message: InboundSignal): void {
    const active = peer;
    if (active === null) return;
    void active.session.handleSignal(message);
  }

  function onSignalingStatus(status: SignalingStatus): void {
    if (disposed) return;
    if (diagnostics !== undefined) {
      if (status.kind === 'reconnecting') note({ kind: 'socket', status: status.kind, closeCode: status.code });
      else if (status.kind === 'closed-terminal') note({ kind: 'socket', status: status.kind, terminal: status.terminal });
      else note({ kind: 'socket', status: status.kind });
    }
    dispatch({ type: 'signaling', status });
    if (status.kind === 'reconnecting' && status.attempt >= SESSION_RECHECK_ATTEMPT) void recheckSession();
  }

  // ------------------------------------------------------------------ effects

  function runEffect(effect: ChatEffect): void {
    switch (effect.type) {
      case 'send':
        signaling.send(effect.message);
        if (diagnostics !== undefined) note({ kind: 'signal', dir: 'sent', type: effect.message.type });
        return;
      case 'connectSocket':
        signaling.connect();
        return;
      case 'createPeerSession':
        if (!isCurrentPeerSpec(effect)) return;
        if (peer !== null) closeActivePeer();
        router.setCurrent({ matchId: effect.matchId, gen: effect.gen });
        openPeer(effect);
        return;
      case 'rebuildPeer':
        if (!isCurrentPeerSpec(effect)) return;
        // Close first: its buffered ICE and senders must never reach the new session.
        closeActivePeer();
        router.setCurrent({ matchId: effect.matchId, gen: effect.gen });
        openPeer(effect);
        return;
      case 'restartPeer': {
        const m = state.match;
        const active = peer;
        if (m === null || m.matchId !== effect.matchId || m.gen !== effect.gen) return;
        if (active === null || active.session.matchId !== effect.matchId) return;
        void active.session
          .restartIce({ matchId: effect.matchId, gen: effect.gen, iceConfig: effect.iceConfig, reason: effect.reason })
          .catch(() => undefined);
        return;
      }
      case 'closePeer':
        if (peer !== null && peer.session.matchId === effect.matchId) closeActivePeer();
        if (interactionMatchId === effect.matchId) disposeInteraction();
        if (textChatMatchId === effect.matchId) disposeTextChat();
        return;
      case 'attachMedia': {
        const m = state.match;
        const active = peer;
        if (m === null || m.matchId !== effect.matchId || m.peerGen !== effect.gen) return;
        if (active === null || active.session.matchId !== effect.matchId) return;
        media.attach({
          matchId: effect.matchId,
          videoSender: active.session.videoSender,
          audioSender: active.session.audioSender,
        });
        return;
      }
      case 'detachMedia':
        media.detach(effect.matchId);
        return;
      case 'startMedia':
        void media.start();
        return;
      case 'stopMedia':
        media.stop();
        return;
      case 'setRouterCurrent':
        router.setCurrent(effect.target);
        return;
      case 'scheduleTimer':
        scheduleTimer(effect.timer, effect.delayMs);
        return;
      case 'cancelTimer':
        cancelTimer(effect.name);
        return;
      case 'persistPrivacy':
        options.persistPrivacy?.(effect.privacyMode);
        return;
      case 'navigate':
        options.navigate?.(effect.to);
        return;
      case 'announce':
        announcement = { id: ++announcementId, text: effect.text, politeness: effect.politeness };
        return;
    }
  }

  /** True when the spec names the machine's current Match and its current peer generation. */
  function isCurrentPeerSpec(spec: PeerSessionSpec): boolean {
    const m = state.match;
    return m !== null && m.matchId === spec.matchId && m.gen === spec.gen && m.peerGen === spec.gen;
  }

  /** Returns the interaction session of `matchId`, replacing the one of another Match (R6.2). */
  function interactionFor(matchId: string): InteractionSession {
    if (interaction !== null && interactionMatchId === matchId) return interaction;
    disposeInteraction();
    const created = createInteractionSession({
      matchId,
      timers,
      onChange: (_snapshot, cause) => {
        if (disposed || interaction !== created) return;
        if (cause !== undefined) {
          announcement = { id: ++announcementId, text: INTERACTION_ANNOUNCEMENTS[cause], politeness: 'polite' };
        }
        // Inside a drain, `dispatch` publishes once after the last effect.
        if (!draining) publish();
      },
    });
    interaction = created;
    interactionMatchId = matchId;
    return created;
  }

  /** Returns the text chat session of `matchId`, replacing the one of another Match (M6.1 R3). */
  function textChatFor(matchId: string): TextChatSession {
    if (textChat !== null && textChatMatchId === matchId) return textChat;
    disposeTextChat();
    const created = createTextChatSession({
      matchId,
      onChange: () => {
        // A late callback from a replaced or disposed session changes nothing.
        if (disposed || textChat !== created) return;
        if (!draining) publish();
      },
    });
    textChat = created;
    textChatMatchId = matchId;
    return created;
  }
  function disposeTextChat(): void {
    const current = textChat;
    if (current === null) return;
    textChat = null;
    textChatMatchId = null;
    current.dispose();
  }
  function disposeInteraction(): void {
    const current = interaction;
    if (current === null) return;
    interaction = null;
    interactionMatchId = null;
    current.dispose();
  }

  function openPeer(spec: PeerSessionSpec): void {
    const token = ++peerToken;
    const isCurrent = (): boolean => !disposed && peer !== null && peer.token === token;
    const matchInteraction = interactionFor(spec.matchId);
    const matchTextChat = textChatFor(spec.matchId);
    /** Routes a channel by label to its session (M6.1); unknown labels are closed. */
    const attachByLabel = (channel: RTCDataChannel): void => {
      if (channel.label === CHAT_CHANNEL_LABEL) matchTextChat.attach(channel);
      else if (channel.label === INTERACTION_CHANNEL_LABEL) matchInteraction.attach(channel);
      else closeDataChannel(channel);
    };
    // The Offerer reports its channel synchronously inside `createPeer`, before `peer` is
    // assigned and while `isCurrent()` is still false. Such a channel is held here, tied to
    // this `token`, and attached right after `peer` is assigned.
    let creating = true;
    // One held channel per label (M6.1: the Interaction_Channel and the Chat_Channel).
    const earlyChannels = new Map<string, RTCDataChannel>();
    let session: PeerSession;
    try {
      session = createPeer({
        matchId: spec.matchId,
        gen: spec.gen,
        role: spec.role,
        iceConfig: spec.iceConfig,
        privacyMode: spec.privacyMode,
        videoTrack: media.getOutgoingVideoTrack(),
        micTrack: media.getMicTrack(),
        router,
        send: (message) => {
          if (!isCurrent()) return;
          signaling.send(message);
          if (diagnostics !== undefined) note({ kind: 'signal', dir: 'sent', type: message.type });
        },
        onStateChange: (peerState) => {
          if (!isCurrent()) return;
          if (diagnostics !== undefined && peerState.kind === 'failed') note({ kind: 'failure', reason: peerState.reason });
          dispatch({ type: 'peer', matchId: spec.matchId, gen: session.gen, state: peerState });
        },
        onRemoteTrack: (track, streams) => {
          if (!isCurrent()) return;
          setRemoteStream(remoteStreamFor(track, streams));
        },
        onDataChannel: (channel) => {
          if (creating && token === peerToken && !disposed) {
            const held = earlyChannels.get(channel.label);
            if (held !== undefined && held !== channel) closeDataChannel(held);
            earlyChannels.set(channel.label, channel);
            return;
          }
          if (!isCurrent()) {
            closeDataChannel(channel);
            return;
          }
          attachByLabel(channel);
        },
        ...(diagnostics !== undefined ? { diagnostics } : {}),
        ...(disableDataChannel ? { disableDataChannel } : {}),
      });
    } catch {
      creating = false;
      note({ kind: 'failure', reason: 'negotiation-error' });
      for (const held of earlyChannels.values()) closeDataChannel(held);
      earlyChannels.clear();
      // WebRTC unavailable or the configuration was refused: the machine ends the Match.
      queue.push({
        type: 'peer',
        matchId: spec.matchId,
        gen: spec.gen,
        state: { kind: 'failed', reason: 'negotiation-error' },
      });
      return;
    }
    creating = false;
    peer = { token, session };
    const noChannelExpected = spec.role === 'offerer' || !dataChannelSupported() || options.disableDataChannel === true;
    for (const [label, target] of [
      [INTERACTION_CHANNEL_LABEL, matchInteraction],
      [CHAT_CHANNEL_LABEL, matchTextChat],
    ] as const) {
      const buffered = earlyChannels.get(label) ?? null;
      if (buffered !== null) {
        if (isCurrent()) target.attach(buffered);
        else closeDataChannel(buffered);
      } else if (noChannelExpected) {
        // The Offerer reports its channels during `createPeer`; a missing one was refused.
        // Video chat continues without it (R7.5); the diagnostics A/B switch uses the
        // same path for both roles.
        target.attach(null);
      }
    }
    earlyChannels.clear();
    void session.start().catch(() => undefined);
  }

  function remoteStreamFor(track: MediaStreamTrack, streams: readonly MediaStream[]): MediaStream | null {
    const first = streams[0];
    if (first !== undefined) return first;
    if (remoteStream !== null) {
      remoteStream.addTrack(track);
      return remoteStream;
    }
    return typeof MediaStream === 'undefined' ? null : new MediaStream([track]);
  }

  /** Detaches the senders, closes the session and clears the Remote_Video (R7.10, R14.1). */
  function closeActivePeer(): void {
    const active = peer;
    if (active === null) return;
    peer = null;
    media.detach(active.session.matchId);
    // Remove the channel handlers and close the channels before the connection (R1.4, R1.5).
    // The text chat history stays for a rebuild within the same Match (M6.1).
    interaction?.detach();
    textChat?.detach();
    try {
      active.session.close();
    } finally {
      setRemoteStream(null);
    }
  }

  function scheduleTimer(timer: ChatTimer, delayMs: number): void {
    cancelTimer(timer.name);
    const handle = timers.setTimeout(() => {
      if (timerHandles.get(timer.name) !== handle) return;
      timerHandles.delete(timer.name);
      if (diagnostics !== undefined && timer.name === 'connect-timeout') note({ kind: 'failure', reason: 'connect-timeout' });
      dispatch({ type: 'timer', timer });
    }, delayMs);
    timerHandles.set(timer.name, handle);
  }

  function cancelTimer(name: ChatTimer['name']): void {
    const handle = timerHandles.get(name);
    if (handle === undefined) return;
    timerHandles.delete(name);
    timers.clearTimeout(handle);
  }

  // ------------------------------------------------------------------ HTTP helpers

  async function request(path: string, init: RequestInit): Promise<Pick<Response, 'status' | 'ok' | 'json'> | null> {
    const abort = new AbortController();
    requests.add(abort);
    try {
      return await doFetch(path, { credentials: 'same-origin', cache: 'no-store', ...init, signal: abort.signal });
    } catch {
      return null;
    } finally {
      requests.delete(abort);
    }
  }

  /** The session is gone: show "Signed out", stop reconnecting and go to the Login_View (R3.11). */
  function signOut(): void {
    if (disposed || state.phase === 'signed-out') return;
    dispatch({ type: 'signaling', status: { kind: 'closed-terminal', terminal: 'signed-out' } });
    signaling.close();
  }

  async function recheckSession(): Promise<void> {
    if (sessionCheckPending || disposed) return;
    sessionCheckPending = true;
    try {
      const response = await request(ME_PATH, { method: 'GET' });
      if (disposed || response === null) return;
      // Only a definite 401 signs out; network errors keep the backoff running.
      if (response.status === 401 && state.socket === 'reconnecting') signOut();
    } finally {
      sessionCheckPending = false;
    }
  }

  async function moderate(action: ModerationAction, reason: ReportReason | null): Promise<void> {
    if (disposed || moderationPending !== null) return;
    const controls = controlsFor(state);
    if (!(action === 'report' ? controls.report : controls.block)) return;
    const matchId = reportTarget(state);
    if (matchId === null) return;
    moderationPending = action;
    publish();
    const body = action === 'report' ? { matchId, reason } : { matchId };
    const response = await request(action === 'report' ? REPORT_PATH : BLOCK_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (disposed) return;
    moderationPending = null;
    if (response?.status === 401) {
      signOut();
      return;
    }
    const ended = response?.ok === true ? await readEnded(response) : null;
    if (disposed) return;
    if (ended === null) dispatch({ type: 'moderationFailed', action });
    else dispatch({ type: 'moderationResult', action, matchId, ended });
    publish();
  }

  async function readEnded(response: Pick<Response, 'json'>): Promise<boolean | null> {
    try {
      const data: unknown = await response.json();
      if (typeof data === 'object' && data !== null && typeof (data as { ended?: unknown }).ended === 'boolean') {
        return (data as { ended: boolean }).ended;
      }
      return null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------ public API

  return {
    get snapshot() {
      return snapshot;
    },
    subscribe(listener) {
      uiListeners.add(listener);
      return () => {
        uiListeners.delete(listener);
      };
    },
    onRemoteStream(listener) {
      streamListeners.add(listener);
      return () => {
        streamListeners.delete(listener);
      };
    },
    get remoteStream() {
      return remoteStream;
    },
    connect() {
      if (!disposed) signaling.connect();
    },
    start: () => dispatch({ type: 'start' }),
    next: () => dispatch({ type: 'next' }),
    stop: () => dispatch({ type: 'stop' }),
    setPrivacy: (privacyMode) => dispatch({ type: 'setPrivacy', privacyMode }),
    reconnect: () => dispatch({ type: 'reconnect' }),
    report: (reason) => moderate('report', reason),
    block: () => moderate('block', null),
    setMuted: (muted) => media.setMuted(muted),
    setCameraOff: (cameraOff) => media.setCameraOff(cameraOff),
    retryMic: () => media.retryMic(),
    // Interaction traffic uses only the Interaction_Channel, never signaling or HTTP (R1.6).
    throwFireball() {
      if (disposed) return false;
      return interaction?.throwFireball() ?? false;
    },
    sendChatMessage(text) {
      // Only in a connected Match with an open Chat_Channel (the session checks the channel).
      if (disposed || state.kind !== 'connected' || textChat === null || state.match === null) return 'not-open';
      if (textChatMatchId !== state.match.matchId) return 'not-open';
      return textChat.send(text);
    },
    throwFireballLocal() {
      if (disposed || state.kind === 'connected' || localFlight !== null) return false;
      if ((interaction?.snapshot.outgoing ?? null) !== null) return false;
      const id = nextLocalFlightId++;
      localFlight = id;
      localFlightTimer = timers.setTimeout(() => {
        localFlightTimer = null;
        if (localFlight !== id) return;
        localFlight = null;
        localLanded = id;
        publish();
      }, FIREBALL_FLIGHT_MS);
      publish();
      return true;
    },
    cancelFlights() {
      if (disposed) return;
      clearLocalFlight();
      // Inside the session's onChange the controller publishes; publish again for the local part.
      interaction?.cancelFlights();
      publish();
    },
    dispose() {
      if (disposed) return;
      clearLocalFlight();
      // Release the peer while listeners can still see the Remote_Video cleared.
      closeActivePeer();
      disposeInteraction();
      disposeTextChat();
      disposed = true;
      // The cached snapshot must not keep the last Match's messages.
      snapshot = Object.freeze({ ...snapshot, textChat: IDLE_TEXT_CHAT });
      snapshotKey = JSON.stringify(snapshot);
      queue.length = 0;
      for (const name of [...timerHandles.keys()]) cancelTimer(name);
      for (const abort of requests) abort.abort();
      requests.clear();
      router.setCurrent(null);
      signaling.dispose();
      unsubscribeMedia();
      media.dispose();
      uiListeners.clear();
      streamListeners.clear();
    },
  };
}

function closeDataChannel(channel: RTCDataChannel): void {
  try {
    channel.close();
  } catch {
    // Already closed.
  }
}

/**
 * False only when the browser's RTCPeerConnection exists and lacks `createDataChannel`.
 * Without a global class (injected test doubles) the Answerer waits for the channel.
 */
function dataChannelSupported(): boolean {
  if (typeof RTCPeerConnection !== 'function') return true;
  return typeof (RTCPeerConnection.prototype as Partial<RTCPeerConnection>).createDataChannel === 'function';
}

function defaultSignaling(
  options: Pick<SignalingClientOptions, 'onMessage' | 'onStatus'>,
  note?: (event: DiagnosticsEvent) => void,
): SignalingClient {
  if (note === undefined) return createSignalingClient(options);
  // Diagnostics only: the parse failure reason, never the frame content.
  return createSignalingClient({ ...options, onInvalidMessage: (reason) => note({ kind: 'invalid-message', reason }) });
}
