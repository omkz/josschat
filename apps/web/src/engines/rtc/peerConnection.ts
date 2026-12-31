/**
 * Peer_Connection controller: owns one `RTCPeerConnection` for one Match (R7.9, R7.10,
 * R8.5, R9.4, R9.6, R9.7, R10.4, R14.1, R14.5).
 *
 * Framework-independent (no Svelte). One `PeerSession` lives for one Match and survives
 * generation changes that keep the connection (`negotiation`, or a resume with
 * `renegotiate: 'ice-restart'`), which are applied with `restartIce`. A resume with
 * `renegotiate: 'fresh'` is handled by the caller: it closes this session and creates a
 * new one at the new generation.
 *
 * Roles are fixed for the Match: the Offerer creates every offer (initial and ICE
 * restart), the Answerer only answers (R8.5).
 *
 * Every asynchronous step captures `{ matchId, gen }` before awaiting and drops its result
 * when the session closed or the generation changed meanwhile (R14.5). Inbound SDP/ICE goes
 * through the shared `SignalRouter`, which discards stale signals and buffers ICE until the
 * remote description of the current generation is set (R8.4, R8.6, R8.9).
 *
 * Media tracks are owned by `mediaBoundary`: the session attaches the given tracks to its
 * transceivers and exposes the senders for `replaceTrack`, but never stops tracks itself.
 */
import { CHAT_CHANNEL_LABEL, ICE_RESTART_GRACE_MS, INTERACTION_CHANNEL_LABEL, PROTOCOL_VERSION } from '@josschat/shared';

/** DataChannels negotiated on every Peer_Connection: the Interaction_Channel (M3.1) and the Chat_Channel (M6.1). */
export const DATA_CHANNEL_LABELS: readonly string[] = Object.freeze([INTERACTION_CHANNEL_LABEL, CHAT_CHANNEL_LABEL]);
import type { ClientMessage, IceCandidate, IceConfig, Role } from '@josschat/shared';
import {
  errorName,
  matchRef,
  summarizeCandidate,
  type CandidateProtocol,
  type CandidateType,
  type DiagnosticsEvent,
  type DiagnosticsSink,
  type SdpStep,
  type StateMachine,
} from './diagnostics';
import type { InboundSignal, SignalRouter, SignalTarget } from './signalRouter';

/** Maximum number of `getStats` reads for the selected candidate pair (diagnostics only). */
export const STATS_POLL_MAX = 5;
/** Delay between two `getStats` reads (diagnostics only). */
export const STATS_POLL_INTERVAL_MS = 1000;

/** The subset of `RTCPeerConnection` the session uses. The browser class satisfies it. */
export interface PeerConnectionLike {
  readonly iceConnectionState: RTCIceConnectionState;
  /** Read only by the opt-in diagnostics. Optional for test doubles. */
  readonly iceGatheringState?: RTCIceGatheringState;
  readonly connectionState?: RTCPeerConnectionState;
  readonly signalingState?: RTCSignalingState;
  /** Assigned only when diagnostics are enabled. */
  onicegatheringstatechange?: ((event: Event) => void) | null;
  onconnectionstatechange?: ((event: Event) => void) | null;
  onsignalingstatechange?: ((event: Event) => void) | null;
  /** Called only by the opt-in diagnostics to read the selected candidate pair. */
  getStats?(): Promise<RTCStatsReport>;
  readonly localDescription: { readonly sdp: string } | null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null;
  oniceconnectionstatechange: ((event: Event) => void) | null;
  ontrack: ((event: RTCTrackEvent) => void) | null;
  /** Answerer: receives the Offerer's Interaction_Channel. Optional for test doubles. */
  ondatachannel?: ((event: RTCDataChannelEvent) => void) | null;
  /** Missing means RTCDataChannel is unsupported; video chat continues without it (R7.5). */
  createDataChannel?(label: string, init: RTCDataChannelInit): RTCDataChannel;
  addTransceiver(trackOrKind: MediaStreamTrack | 'audio' | 'video', init: RTCRtpTransceiverInit): {
    readonly sender: RTCRtpSender;
  };
  getTransceivers(): readonly PeerTransceiverLike[];
  createOffer(options?: RTCOfferOptions): Promise<RTCSessionDescriptionInit>;
  createAnswer(): Promise<RTCSessionDescriptionInit>;
  setLocalDescription(description: RTCSessionDescriptionInit): Promise<void>;
  setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>;
  setConfiguration(configuration: RTCConfiguration): void;
  close(): void;
}

/** The subset of `RTCRtpTransceiver` the Answerer uses to bind its senders. */
export interface PeerTransceiverLike {
  readonly mid: string | null;
  direction: RTCRtpTransceiverDirection;
  readonly sender: RTCRtpSender;
  readonly receiver: { readonly track: { readonly kind: string } };
}

/** The part of `RTCRtpSender` that mediaBoundary uses (`replaceTrack` and the current track). */
export type PeerSender = Pick<RTCRtpSender, 'track' | 'replaceTrack'>;

export type PeerConnectionConstructor = new (configuration: RTCConfiguration) => PeerConnectionLike;

export interface PeerTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type PeerFailureReason =
  /** ICE did not reconnect within `ICE_RESTART_GRACE_MS` after a restart (R7.9). */
  | 'ice-failed'
  /** Same as `ice-failed` while Privacy_Mode is on: relay candidates could not connect (R9.6). */
  | 'relay-failed'
  /** An SDP or configuration step threw for the current generation. */
  | 'negotiation-error';

export type PeerSessionState =
  | { readonly kind: 'connecting' }
  | { readonly kind: 'connected' }
  /** ICE disconnected or failed; a restart may be running. */
  | { readonly kind: 'interrupted' }
  /** Terminal for this session; the caller ends the Match. */
  | { readonly kind: 'failed'; readonly reason: PeerFailureReason }
  | { readonly kind: 'closed' };

/** Generation update for a kept connection (`negotiation` or resume `ice-restart`). */
export interface IceRestartUpdate {
  readonly matchId: string;
  readonly gen: number;
  readonly iceConfig: IceConfig;
  /**
   * `ice-restart` for a server-accepted `negotiation` (starts `ICE_RESTART_GRACE_MS`);
   * `resume` for `match-resumed` / `partner-resumed` with `renegotiate: 'ice-restart'`
   * (the Connect_Timeout of the chat machine applies instead).
   */
  readonly reason: 'ice-restart' | 'resume';
}

export interface PeerSessionOptions {
  readonly matchId: string;
  readonly gen: number;
  readonly role: Role;
  readonly iceConfig: IceConfig;
  /** Join-time Privacy_Mode from the match/resume messages; relay-only when true (R9.4). */
  readonly privacyMode: boolean;
  /** Outgoing_Video_Track, or null while the Composite_Canvas is unavailable. */
  readonly videoTrack: MediaStreamTrack | null;
  /** Microphone_Track, or null when access is denied or unavailable (R10.4). */
  readonly micTrack: MediaStreamTrack | null;
  /** Shared stale-signal filter. The session sets it to its own target. */
  readonly router: SignalRouter;
  /** Sends a client message over the Signaling_Socket. */
  readonly send: (message: ClientMessage) => void;
  readonly onRemoteTrack?: (track: MediaStreamTrack, streams: readonly MediaStream[]) => void;
  readonly onStateChange?: (state: PeerSessionState) => void;
  /**
   * Receives the Interaction_Channel: the Offerer's own channel (synchronously, during
   * `createPeerSession`) or the first matching channel the Answerer receives (R1.1-R1.3).
   * Not called when the channel is unsupported or could not be created.
   */
  readonly onDataChannel?: (channel: RTCDataChannel) => void;
  /** Defaults to the global `RTCPeerConnection`. */
  readonly RTCPeerConnection?: PeerConnectionConstructor;
  /** Defaults to the global timer functions. */
  readonly timers?: PeerTimers;
  /**
   * Opt-in connection diagnostics (`?rtcDebug=1`). When undefined, no extra handlers,
   * `getStats` calls or timers are added.
   */
  readonly diagnostics?: DiagnosticsSink;
  /**
   * Diagnostics A/B switch: the Offerer creates no Interaction_Channel and the Answerer
   * accepts none. Negotiation is otherwise unchanged.
   */
  readonly disableDataChannel?: boolean;
}

export interface PeerSession {
  readonly matchId: string;
  readonly role: Role;
  readonly privacyMode: boolean;
  /** Current Negotiation_Generation. */
  readonly gen: number;
  readonly state: PeerSessionState;
  /** Sender of the reserved Audio_Transceiver, for `replaceTrack` by mediaBoundary. */
  readonly audioSender: PeerSender;
  /** Sender of the outgoing video, for `replaceTrack` by mediaBoundary. */
  readonly videoSender: PeerSender;
  /** Offerer: sends the initial offer of the current generation. Answerer: no-op. */
  start(): Promise<void>;
  /** Routes an inbound SDP/ICE message; stale messages are discarded. Never rejects. */
  handleSignal(message: InboundSignal): Promise<void>;
  /** Applies a new generation and fresh ICE_Config to the kept connection. */
  restartIce(update: IceRestartUpdate): Promise<void>;
  /** Releases handlers, timers and the connection. Idempotent. */
  close(): void;
}

/** RTCConfiguration from an issued ICE_Config. Privacy_Mode forces relay-only (R9.4, R9.7). */
export function buildRtcConfiguration(iceConfig: IceConfig, privacyMode: boolean): RTCConfiguration {
  return {
    iceServers: iceConfig.iceServers.map((server) => {
      const entry: RTCIceServer = { urls: [...server.urls] };
      if (server.username !== undefined) entry.username = server.username;
      if (server.credential !== undefined) entry.credential = server.credential;
      return entry;
    }),
    iceTransportPolicy: privacyMode ? 'relay' : 'all',
  };
}

const defaultTimers: PeerTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

function toCandidateInit(candidate: IceCandidate): RTCIceCandidateInit {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid ?? null,
    sdpMLineIndex: candidate.sdpMLineIndex ?? null,
    usernameFragment: candidate.usernameFragment ?? null,
  };
}

function toWireCandidate(candidate: RTCIceCandidate): IceCandidate {
  return {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
    usernameFragment: candidate.usernameFragment,
  };
}

function closeChannel(channel: RTCDataChannel): void {
  try {
    channel.close();
  } catch {
    // Already closed; nothing to release.
  }
}

type SelectedPairEvent = Extract<DiagnosticsEvent, { kind: 'selected-pair' }>;

/**
 * Reads the selected candidate pair from a stats report: the transport's
 * `selectedCandidatePairId`, else a `succeeded` and `nominated` candidate pair. Only
 * `candidateType` and `protocol` are read; the recorder re-checks both against its allowlists.
 */
function readSelectedPair(report: RTCStatsReport): SelectedPairEvent | null {
  const stats = new Map<string, Record<string, unknown>>();
  report.forEach((entry: Record<string, unknown>) => {
    if (typeof entry['id'] === 'string') stats.set(entry['id'], entry);
  });
  let pair: Record<string, unknown> | undefined;
  for (const entry of stats.values()) {
    const id = entry['selectedCandidatePairId'];
    if (entry['type'] === 'transport' && typeof id === 'string') {
      pair = stats.get(id);
      if (pair !== undefined) break;
    }
  }
  pair ??= [...stats.values()].find(
    (entry) => entry['type'] === 'candidate-pair' && entry['state'] === 'succeeded' && entry['nominated'] === true,
  );
  if (pair === undefined) return null;
  const localId = pair['localCandidateId'];
  const remoteId = pair['remoteCandidateId'];
  const local = typeof localId === 'string' ? stats.get(localId) : undefined;
  const remote = typeof remoteId === 'string' ? stats.get(remoteId) : undefined;
  if (local === undefined || remote === undefined) return null;
  return {
    kind: 'selected-pair',
    localType: local['candidateType'] as CandidateType,
    remoteType: remote['candidateType'] as CandidateType,
    protocol: local['protocol'] as CandidateProtocol,
  };
}

interface SenderSlot {
  /** Real sender once bound (Offerer: at creation; Answerer: after the remote offer). */
  sender: RTCRtpSender | null;
  /** Track requested for this sender, kept while it is not bound yet. */
  track: MediaStreamTrack | null;
}

function createSenderSlot(track: MediaStreamTrack | null): SenderSlot {
  return { sender: null, track };
}

/** Stable handle for mediaBoundary; forwards to the real sender once it is bound. */
function senderHandle(slot: SenderSlot): PeerSender {
  return {
    get track() {
      return slot.sender !== null ? slot.sender.track : slot.track;
    },
    async replaceTrack(track) {
      slot.track = track;
      if (slot.sender !== null) await slot.sender.replaceTrack(track);
    },
  };
}

export function createPeerSession(options: PeerSessionOptions): PeerSession {
  const { matchId, role, privacyMode, router, send } = options;
  const timers = options.timers ?? defaultTimers;
  // Assigning the global class (not a cast) type-checks that it satisfies PeerConnectionLike.
  const Ctor: PeerConnectionConstructor | undefined =
    options.RTCPeerConnection ?? (typeof RTCPeerConnection === 'undefined' ? undefined : RTCPeerConnection);
  if (Ctor === undefined) throw new Error('WebRTC is not supported in this browser');

  let scope: SignalTarget = { matchId, gen: options.gen };
  let closed = false;
  let state: PeerSessionState = { kind: 'connecting' };
  /** Generation at which `peer-connected` was last sent. */
  let connectedGen: number | null = null;
  /** Generation at which this Offerer last sent `restart-ice`. */
  let restartRequestedGen: number | null = null;
  let graceTimer: unknown = null;
  const diagnostics = options.diagnostics;
  const disableDataChannel = options.disableDataChannel === true;

  const pc = new Ctor(buildRtcConfiguration(options.iceConfig, privacyMode));

  /** Records one diagnostics event; a no-op without a sink. A failing sink never breaks RTC. */
  function note(event: DiagnosticsEvent): void {
    if (diagnostics === undefined) return;
    try {
      diagnostics.record(event);
    } catch {
      // Diagnostics are best-effort and never logged.
    }
  }

  note({ kind: 'peer-created', role, gen: options.gen, matchRef: matchRef(matchId) });

  // Initial negotiation carries both m-lines: the reserved Audio_Transceiver (with the
  // Microphone_Track when granted) and the outgoing video (R10.4). Later track changes
  // use replaceTrack on these senders and never renegotiate.
  //
  // Only the Offerer adds transceivers up front. Applying a remote offer never reuses a
  // transceiver created by addTransceiver (JSEP reuses only addTrack ones), so an Answerer
  // that pre-added its own would answer recvonly from browser-created transceivers and its
  // tracks would sit on unassociated senders that never send. The Answerer instead binds
  // its sender handles to the offer's transceivers before creating the answer.
  const audioSlot = createSenderSlot(options.micTrack);
  const videoSlot = createSenderSlot(options.videoTrack);
  if (role === 'offerer') {
    audioSlot.sender = pc.addTransceiver(options.micTrack ?? 'audio', { direction: 'sendrecv' }).sender;
    videoSlot.sender = pc.addTransceiver(options.videoTrack ?? 'video', { direction: 'sendrecv' }).sender;
    // The Interaction_Channel is created before the first offer so that offer negotiates
    // it (R1.1). A missing or throwing createDataChannel leaves video chat unaffected (R7.5).
    // `disableDataChannel` (diagnostics A/B switch) skips it the same way.
    // The Chat_Channel (M6.1) is created the same way; each creation is wrapped separately,
    // so one failing leaves the other and the call.
    if (!disableDataChannel && typeof pc.createDataChannel === 'function') {
      for (const label of DATA_CHANNEL_LABELS) {
        try {
          const channel = pc.createDataChannel(label, { ordered: true });
          options.onDataChannel?.(channel);
        } catch {
          // Unsupported or refused: the call continues without this channel.
        }
      }
    }
  }
  const audioSender = senderHandle(audioSlot);
  const videoSender = senderHandle(videoSlot);

  /** Answerer: attaches the sender handles to the transceivers the remote offer created. */
  async function bindAnswererSenders(): Promise<void> {
    const used = new Set<PeerTransceiverLike>();
    for (const [kind, slot] of [['audio', audioSlot], ['video', videoSlot]] as const) {
      if (slot.sender !== null) continue;
      const transceiver = pc
        .getTransceivers()
        .find((t) => t.mid !== null && t.receiver.track.kind === kind && !used.has(t));
      if (transceiver === undefined) continue;
      used.add(transceiver);
      transceiver.direction = 'sendrecv';
      slot.sender = transceiver.sender;
      await transceiver.sender.replaceTrack(slot.track);
    }
  }

  router.setCurrent(scope);

  const isCurrent = (token: SignalTarget): boolean =>
    !closed && scope.matchId === token.matchId && scope.gen === token.gen;

  const routerOnScope = (): boolean => {
    const current = router.getCurrent();
    return current !== null && current.matchId === scope.matchId && current.gen === scope.gen;
  };

  const isTerminal = (): boolean => state.kind === 'failed' || state.kind === 'closed';

  function setState(next: PeerSessionState): void {
    if (closed || isTerminal()) return;
    if (next.kind === state.kind) return;
    state = next;
    options.onStateChange?.(next);
  }

  function fail(reason: PeerFailureReason): void {
    clearGrace();
    setState({ kind: 'failed', reason });
  }

  function clearGrace(): void {
    if (graceTimer !== null) {
      timers.clearTimeout(graceTimer);
      graceTimer = null;
    }
  }

  function startGrace(): void {
    clearGrace();
    const token = scope;
    graceTimer = timers.setTimeout(() => {
      graceTimer = null;
      if (!isCurrent(token) || isTerminal()) return;
      if (connectedGen === token.gen && isIceConnected()) return;
      const reason: PeerFailureReason = privacyMode ? 'relay-failed' : 'ice-failed';
      // Only the Offerer reports; the server ends the Match for both (R7.8, R7.9).
      if (role === 'offerer') {
        send({ v: PROTOCOL_VERSION, type: 'connect-failed', matchId: token.matchId, gen: token.gen, reason });
      }
      fail(reason);
    }, ICE_RESTART_GRACE_MS);
  }

  function isIceConnected(): boolean {
    return pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
  }

  /** Sends `peer-connected` once per generation while ICE is connected. */
  function reportIfConnected(): void {
    if (closed || isTerminal() || !isIceConnected()) return;
    clearGrace();
    if (connectedGen !== scope.gen) {
      connectedGen = scope.gen;
      send({ v: PROTOCOL_VERSION, type: 'peer-connected', matchId: scope.matchId, gen: scope.gen });
    }
    setState({ kind: 'connected' });
  }

  function onIceStateChange(): void {
    if (closed || isTerminal()) return;
    const ice = pc.iceConnectionState;
    if (ice === 'connected' || ice === 'completed') {
      reportIfConnected();
      return;
    }
    if (ice === 'disconnected') {
      setState({ kind: 'interrupted' });
      return;
    }
    if (ice !== 'failed') return;
    setState({ kind: 'interrupted' });
    // One restart request per generation, and none while a restart is still within its
    // grace period; the server also caps generations (R7.9).
    if (role !== 'offerer' || restartRequestedGen === scope.gen || graceTimer !== null) return;
    restartRequestedGen = scope.gen;
    send({ v: PROTOCOL_VERSION, type: 'restart-ice', matchId: scope.matchId, gen: scope.gen });
    // Ends the Match if the server never accepts the restart or ICE does not recover.
    startGrace();
  }

  // ---------------------------------------------------------------- diagnostics only

  let statsTimer: unknown = null;
  let statsStarted = false;
  let statsPolls = 0;

  function noteState(machine: StateMachine, value: string | undefined): void {
    if (diagnostics === undefined || value === undefined) return;
    note({ kind: 'state', machine, value });
  }

  function noteCandidate(side: 'local' | 'remote', candidate: string): void {
    if (diagnostics === undefined) return;
    note({ kind: 'candidate', side, ...summarizeCandidate(candidate) });
  }

  /**
   * Wraps one SDP step. Without a sink it returns the step's own promise unchanged.
   * With a sink it records ok, or the error name only, and rethrows to the caller's `catch`.
   */
  function sdpStep<T>(step: SdpStep, run: () => Promise<T>): Promise<T> {
    if (diagnostics === undefined) return run();
    const failed = (error: unknown): never => {
      note({ kind: 'sdp', step, ok: false, errorName: errorName(error) });
      throw error;
    };
    let pending: Promise<T>;
    try {
      pending = run();
    } catch (error: unknown) {
      return failed(error);
    }
    return pending.then((result) => {
      note({ kind: 'sdp', step, ok: true });
      return result;
    }, failed);
  }

  function clearStatsTimer(): void {
    if (statsTimer !== null) {
      timers.clearTimeout(statsTimer);
      statsTimer = null;
    }
  }

  /** First `connected` or `failed`: reads the selected pair at most `STATS_POLL_MAX` times. */
  function startStatsPoll(): void {
    if (diagnostics === undefined || statsStarted || closed || typeof pc.getStats !== 'function') return;
    statsStarted = true;
    void pollStats();
  }

  async function pollStats(): Promise<void> {
    statsTimer = null;
    if (closed || typeof pc.getStats !== 'function') return;
    statsPolls += 1;
    let pair: SelectedPairEvent | null = null;
    try {
      pair = readSelectedPair(await pc.getStats());
    } catch {
      // Stats unavailable: counts as a poll without a pair.
    }
    if (closed) return;
    if (pair !== null) {
      note(pair);
      return;
    }
    if (statsPolls >= STATS_POLL_MAX) {
      note({ kind: 'selected-pair', none: true });
      return;
    }
    statsTimer = timers.setTimeout(() => void pollStats(), STATS_POLL_INTERVAL_MS);
  }

  function pollOnSettled(value: string | undefined): void {
    if (value === 'connected' || value === 'completed' || value === 'failed') startStatsPoll();
  }

  if (diagnostics !== undefined) {
    pc.onicegatheringstatechange = () => {
      if (!closed) noteState('iceGathering', pc.iceGatheringState);
    };
    pc.onconnectionstatechange = () => {
      if (closed) return;
      noteState('connection', pc.connectionState);
      pollOnSettled(pc.connectionState);
    };
    pc.onsignalingstatechange = () => {
      if (!closed) noteState('signaling', pc.signalingState);
    };
  }

  // ---------------------------------------------------------------- handlers

  pc.onicecandidate = (event) => {
    if (closed || event.candidate === null || event.candidate.candidate === '') return;
    noteCandidate('local', event.candidate.candidate);
    send({
      v: PROTOCOL_VERSION,
      type: 'ice',
      matchId: scope.matchId,
      gen: scope.gen,
      candidate: toWireCandidate(event.candidate),
    });
  };
  pc.oniceconnectionstatechange = () => {
    if (diagnostics !== undefined && !closed) {
      noteState('iceConnection', pc.iceConnectionState);
      pollOnSettled(pc.iceConnectionState);
    }
    onIceStateChange();
  };
  pc.ontrack = (event) => {
    if (closed) return;
    options.onRemoteTrack?.(event.track, event.streams);
  };
  if (role === 'answerer' && !disableDataChannel) {
    // Only the first channel of each known label is passed on; repeats and unknown
    // labels are closed (M3.1 R1.3, M6.1).
    const accepted = new Set<string>();
    pc.ondatachannel = (event) => {
      const channel = event.channel;
      if (closed || accepted.has(channel.label) || !DATA_CHANNEL_LABELS.includes(channel.label)) {
        closeChannel(channel);
        return;
      }
      accepted.add(channel.label);
      options.onDataChannel?.(channel);
    };
  }

  function applyCandidate(message: Extract<InboundSignal, { type: 'ice' }>, token: SignalTarget): void {
    if (!isCurrent(token)) return;
    noteCandidate('remote', message.candidate.candidate);
    // The browser queues addIceCandidate calls in call order, so arrival order is kept.
    pc.addIceCandidate(toCandidateInit(message.candidate)).catch(() => {
      // Malformed or obsolete candidate: dropped. Candidate content is never logged (R15.2).
    });
  }

  /** Marks the remote description of `token` as set and flushes buffered ICE in order. */
  function remoteDescriptionApplied(token: SignalTarget): void {
    if (!isCurrent(token) || !routerOnScope()) return;
    router.markRemoteDescriptionSet(token);
    for (const candidate of router.drain()) applyCandidate(candidate, token);
    reportIfConnected();
  }

  async function sendOffer(iceRestart: boolean): Promise<void> {
    if (role !== 'offerer' || closed || isTerminal()) return;
    const token = scope;
    try {
      const offer = await sdpStep('createOffer', () => pc.createOffer(iceRestart ? { iceRestart: true } : {}));
      if (!isCurrent(token)) return;
      await sdpStep('setLocalDescription', () => pc.setLocalDescription(offer));
      if (!isCurrent(token)) return;
      const sdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
      send({ v: PROTOCOL_VERSION, type: 'offer', matchId: token.matchId, gen: token.gen, sdp });
    } catch {
      if (isCurrent(token)) fail('negotiation-error');
    }
  }

  async function onOffer(sdp: string, token: SignalTarget): Promise<void> {
    try {
      await sdpStep('setRemoteDescription', () => pc.setRemoteDescription({ type: 'offer', sdp }));
      if (!isCurrent(token)) return;
      await bindAnswererSenders();
      if (!isCurrent(token)) return;
      remoteDescriptionApplied(token);
      const answer = await sdpStep('createAnswer', () => pc.createAnswer());
      if (!isCurrent(token)) return;
      await sdpStep('setLocalDescription', () => pc.setLocalDescription(answer));
      if (!isCurrent(token)) return;
      const localSdp = pc.localDescription?.sdp ?? answer.sdp ?? '';
      send({ v: PROTOCOL_VERSION, type: 'answer', matchId: token.matchId, gen: token.gen, sdp: localSdp });
    } catch {
      if (isCurrent(token)) fail('negotiation-error');
    }
  }

  async function onAnswer(sdp: string, token: SignalTarget): Promise<void> {
    try {
      await sdpStep('setRemoteDescription', () => pc.setRemoteDescription({ type: 'answer', sdp }));
      if (!isCurrent(token)) return;
      remoteDescriptionApplied(token);
    } catch {
      if (isCurrent(token)) fail('negotiation-error');
    }
  }

  return {
    matchId,
    role,
    privacyMode,
    get gen() {
      return scope.gen;
    },
    get state() {
      return state;
    },
    audioSender,
    videoSender,

    start() {
      return sendOffer(false);
    },

    async handleSignal(message) {
      if (closed || isTerminal() || !routerOnScope()) return;
      const token = scope;
      const result = router.accept(message);
      if (result.action !== 'apply') return;
      switch (message.type) {
        case 'ice':
          applyCandidate(message, token);
          return;
        case 'offer':
          // Fixed roles: only the Answerer applies offers (R8.5).
          if (role === 'answerer') await onOffer(message.sdp, token);
          return;
        case 'answer':
          if (role === 'offerer') await onAnswer(message.sdp, token);
          return;
      }
    },

    async restartIce(update) {
      if (closed || isTerminal()) return;
      if (update.matchId !== scope.matchId || update.gen <= scope.gen) return;
      scope = { matchId: scope.matchId, gen: update.gen };
      router.setCurrent(scope);
      try {
        // Fresh TURN credentials; the policy stays relay-only in Privacy_Mode (R9.6).
        pc.setConfiguration(buildRtcConfiguration(update.iceConfig, privacyMode));
      } catch {
        fail('negotiation-error');
        return;
      }
      if (update.reason === 'ice-restart') startGrace();
      else clearGrace();
      // The server restarts its connect deadline on every generation change; a connection
      // that stayed up is reported again at the new generation.
      reportIfConnected();
      await sendOffer(true);
    },

    close() {
      if (closed) return;
      const wasOnScope = routerOnScope();
      clearGrace();
      clearStatsTimer();
      state = { kind: 'closed' };
      closed = true;
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.ontrack = null;
      pc.ondatachannel = null;
      if (diagnostics !== undefined) {
        pc.onicegatheringstatechange = null;
        pc.onconnectionstatechange = null;
        pc.onsignalingstatechange = null;
      }
      try {
        pc.close();
      } catch {
        // Already closed by the browser; nothing left to release.
      }
      // Forget the Match_ID and buffered ICE unless a newer session already took over (R7.10).
      if (wasOnScope) router.setCurrent(null);
    },
  };
}
