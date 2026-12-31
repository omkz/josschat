// Tests for the chat effect runner. The signaling client, peer sessions, media boundary,
// timers and fetch are hand-written MOCKS (labelled below); the chat machine and the signal
// router are the real implementations. No real WebSocket or WebRTC stack is exercised here.
import { describe, expect, it } from 'vitest';
import {
  CHAT_CHANNEL_LABEL,
  CHAT_PROTOCOL_VERSION,
  INTERACTION_CHANNEL_LABEL,
  PROTOCOL_VERSION,
  serializeChatMessage,
  type ClientMessage,
  type ServerMessage,
} from '@josschat/shared';
import { CHAT_TEXT } from './chatMachine';
import {
  createChatController,
  ME_PATH,
  REPORT_PATH,
  SESSION_RECHECK_ATTEMPT,
  type ChatControllerOptions,
  type FetchLike,
} from './chatController';
import { createRtcDiagnostics, type TimedDiagnosticsEvent } from './diagnostics';
import type { MediaBoundary, MediaBoundarySnapshot, MediaSenders } from './mediaBoundary';
import type { IceRestartUpdate, PeerSession, PeerSessionOptions, PeerSessionState } from './peerConnection';
import { createSignalRouter, type SignalTarget } from './signalRouter';
import type { SignalingClient, SignalingClientOptions, SignalingStatus } from './signalingClient';

const v = PROTOCOL_VERSION;
const MATCH_A = 'match_aaaaaaaaaaaaaaaa';
const MATCH_B = 'match_bbbbbbbbbbbbbbbb';
const ICE = { iceServers: [{ urls: ['stun:stun.example.org:3478'] }] };

/** MOCK signaling client: records calls; the test drives messages and status. */
class MockSignaling implements SignalingClient {
  sent: ClientMessage[] = [];
  connectCalls = 0;
  closeCalls = 0;
  disposeCalls = 0;
  status: SignalingStatus = { kind: 'idle' };
  constructor(readonly options: Pick<SignalingClientOptions, 'onMessage' | 'onStatus'>) {}
  connect() {
    this.connectCalls += 1;
  }
  send(message: ClientMessage) {
    this.sent.push(message);
    return true;
  }
  close() {
    this.closeCalls += 1;
    this.emitStatus({ kind: 'idle' });
  }
  dispose() {
    this.disposeCalls += 1;
  }
  emitStatus(status: SignalingStatus) {
    this.status = status;
    this.options.onStatus(status);
  }
  receive(message: ServerMessage) {
    this.options.onMessage(message);
  }
}

/** MOCK peer session: records lifecycle calls into a shared log. */
class MockPeerSession implements PeerSession {
  readonly matchId: string;
  readonly role: PeerSession['role'];
  readonly privacyMode: boolean;
  gen: number;
  state: PeerSessionState = { kind: 'connecting' };
  readonly audioSender = { mock: 'audio' } as unknown as RTCRtpSender;
  readonly videoSender = { mock: 'video' } as unknown as RTCRtpSender;
  closed = false;
  restarts: IceRestartUpdate[] = [];
  /** Router target observed when the session was created. */
  readonly routerAtCreate: SignalTarget | null;
  constructor(
    readonly options: PeerSessionOptions,
    readonly log: string[],
  ) {
    this.matchId = options.matchId;
    this.role = options.role;
    this.privacyMode = options.privacyMode;
    this.gen = options.gen;
    this.routerAtCreate = options.router.getCurrent();
    log.push(`create:${options.matchId}:${options.gen}`);
  }
  start() {
    return Promise.resolve();
  }
  handleSignal() {
    return Promise.resolve();
  }
  restartIce(update: IceRestartUpdate) {
    this.restarts.push(update);
    this.gen = update.gen;
    return Promise.resolve();
  }
  close() {
    this.closed = true;
    this.log.push(`close:${this.matchId}:${this.gen}`);
  }
  emitState(state: PeerSessionState) {
    this.options.onStateChange?.(state);
  }
  emitTrack(stream: MediaStream) {
    this.options.onRemoteTrack?.({ kind: 'video' } as MediaStreamTrack, [stream]);
  }
}

/** MOCK media boundary: records calls into the shared log; no tracks are created. */
function mockMedia(log: string[]) {
  const snapshot: MediaBoundarySnapshot = Object.freeze({
    active: false,
    mic: 'off',
    micError: null,
    muted: false,
    cameraOff: false,
    videoSource: 'none',
    matchId: null,
  });
  const calls = { start: 0, stop: 0, dispose: 0, attached: [] as MediaSenders[] };
  const media: MediaBoundary = {
    snapshot,
    subscribe: () => () => undefined,
    start: () => {
      calls.start += 1;
      return Promise.resolve();
    },
    retryMic: () => Promise.resolve(),
    setMuted: () => ({ applied: true, elapsedMs: 0 }),
    setCameraOff: () => Promise.resolve({ applied: true, elapsedMs: 0 }),
    getOutgoingVideoTrack: () => null,
    getMicTrack: () => null,
    attach: (senders) => {
      calls.attached.push(senders);
      log.push(`attach:${senders.matchId}`);
    },
    detach: (matchId) => {
      log.push(`detach:${matchId}`);
    },
    stop: () => {
      calls.stop += 1;
    },
    dispose: () => {
      calls.dispose += 1;
    },
  };
  return { media, calls };
}

/** MOCK timers: callbacks run only when the test fires them. */
function mockTimers() {
  const pending = new Map<number, () => void>();
  let next = 0;
  return {
    pending,
    setTimeout: (callback: () => void) => {
      next += 1;
      pending.set(next, callback);
      return next;
    },
    clearTimeout: (handle: unknown) => {
      pending.delete(handle as number);
    },
  };
}

/** MOCK RTCDataChannel: starts `connecting`; the test fires `open`. */
class MockDataChannel {
  // M6.1: channels are routed by label; the default is the Interaction_Channel.
  constructor(readonly label: string = INTERACTION_CHANNEL_LABEL) {}
  readyState: RTCDataChannelState = 'connecting';
  readonly sent: string[] = [];
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  closeCalls = 0;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  addEventListener(type: string, listener: (event: Event) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  send(data?: string) {
    if (typeof data === 'string') this.sent.push(data);
  }
  deliver(data: string) {
    for (const listener of [...(this.listeners.get('message') ?? [])]) listener({ data } as MessageEvent);
  }
  close() {
    this.closeCalls += 1;
    this.readyState = 'closed';
  }
  open() {
    this.readyState = 'open';
    for (const listener of [...(this.listeners.get('open') ?? [])]) listener({} as Event);
  }
  asChannel(): RTCDataChannel {
    return this as unknown as RTCDataChannel;
  }
}

/** `channelOnCreate` lets a mock session report its channel synchronously inside `createPeer`, as the Offerer does. */
function setup(
  fetchImpl?: FetchLike,
  channelOnCreate?: () => MockDataChannel,
  extra: Pick<ChatControllerOptions, 'diagnostics' | 'disableDataChannel'> = {},
) {
  const log: string[] = [];
  const router = createSignalRouter();
  const sessions: MockPeerSession[] = [];
  const { media, calls } = mockMedia(log);
  const timers = mockTimers();
  const navigations: string[] = [];
  let signaling!: MockSignaling;
  const controller = createChatController({
    media,
    router,
    timers,
    now: () => 0,
    navigate: (to) => navigations.push(to),
    fetch: fetchImpl,
    createSignaling: (options) => (signaling = new MockSignaling(options)),
    createPeer: (options) => {
      const session = new MockPeerSession(options, log);
      sessions.push(session);
      if (channelOnCreate !== undefined) options.onDataChannel?.(channelOnCreate().asChannel());
      return session;
    },
    ...extra,
  });
  controller.connect();
  signaling.emitStatus({ kind: 'connecting', attempt: 0 });
  signaling.emitStatus({ kind: 'open' });
  signaling.receive({ v, type: 'hello', relayAvailable: false, state: { kind: 'idle' } });
  return { controller, signaling, sessions, router, log, calls, timers, navigations };
}

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`missing item ${index}`);
  return item;
}

const matched = (matchId: string, gen = 1): ServerMessage => ({
  v,
  type: 'matched',
  matchId,
  gen,
  role: 'offerer',
  iceConfig: ICE,
});

describe('chatController', () => {
  it('opens no peer session before the server announces a Match (R13.2)', () => {
    const { controller, signaling, sessions } = setup();
    controller.start();
    expect(signaling.sent).toEqual([{ v, type: 'join', privacyMode: false }]);
    expect(controller.snapshot.kind).toBe('searching');
    expect(sessions).toHaveLength(0);
  });

  it('ignores state changes and remote tracks of a closed session (R7.10, R14.5)', () => {
    const { controller, signaling, sessions } = setup();
    const streams: (MediaStream | null)[] = [];
    controller.onRemoteStream((stream) => streams.push(stream));
    controller.start();
    signaling.receive(matched(MATCH_A));
    const first = nth(sessions, 0);
    const streamA = { id: 'remote-a' } as MediaStream;
    first.emitTrack(streamA);
    expect(controller.remoteStream).toBe(streamA);

    signaling.receive({ v, type: 'partner-left', matchId: MATCH_A });
    expect(first.closed).toBe(true);
    expect(controller.remoteStream).toBeNull();
    signaling.receive(matched(MATCH_B));
    const second = nth(sessions, 1);

    first.emitState({ kind: 'connected' });
    first.emitTrack({ id: 'stale' } as MediaStream);
    expect(controller.snapshot.kind).toBe('connecting');
    expect(controller.remoteStream).toBeNull();

    second.emitState({ kind: 'connected' });
    expect(controller.snapshot.kind).toBe('connected');
    expect(streams).toEqual([streamA, null]);
  });

  it('closes the old session and moves the router before creating the rebuilt one', () => {
    const { controller, signaling, sessions, log } = setup();
    controller.start();
    signaling.receive(matched(MATCH_A));
    nth(sessions, 0).emitState({ kind: 'connected' });

    // Socket-only drop, then the server asks for a fresh peer at generation 2.
    signaling.emitStatus({ kind: 'reconnecting', attempt: 1, delayMs: 1000, code: 1006 });
    signaling.emitStatus({ kind: 'connecting', attempt: 1 });
    signaling.receive({ v, type: 'hello', relayAvailable: false, state: { kind: 'resumable', matchId: MATCH_A, role: 'offerer' } });
    expect(signaling.sent.at(-1)).toEqual({ v, type: 'resume', matchId: MATCH_A, peerAlive: true });
    log.length = 0;
    signaling.receive({
      v,
      type: 'match-resumed',
      matchId: MATCH_A,
      gen: 2,
      role: 'offerer',
      iceConfig: ICE,
      privacyMode: false,
      renegotiate: 'fresh',
    });

    expect(log).toEqual([`detach:${MATCH_A}`, `close:${MATCH_A}:1`, `create:${MATCH_A}:2`, `attach:${MATCH_A}`]);
    expect(nth(sessions, 1).routerAtCreate).toEqual({ matchId: MATCH_A, gen: 2 });
    nth(sessions, 0).emitState({ kind: 'failed', reason: 'ice-failed' });
    expect(controller.snapshot.inMatch).toBe(true);
  });

  it('attaches the Offerer channel reported during createPeer and closes a stale peer channel (R1.1, R1.4, R4.4)', () => {
    const channels: MockDataChannel[] = [];
    const { controller, signaling, sessions } = setup(undefined, () => {
      const channel = new MockDataChannel();
      channels.push(channel);
      return channel;
    });
    controller.start();
    signaling.receive(matched(MATCH_A));
    const first = nth(sessions, 0);
    first.emitState({ kind: 'connected' });
    expect(controller.snapshot.interaction.available).toBe(false);
    expect(controller.throwFireball()).toBe(false);
    nth(channels, 0).open();
    expect(controller.snapshot.interaction.available).toBe(true);
    expect(nth(channels, 0).closeCalls).toBe(0);
    expect(controller.throwFireball()).toBe(true);
    // The Outgoing_Throw is still playing.
    expect(controller.throwFireball()).toBe(false);

    // The first peer is replaced; a late channel from it must not reach the new session.
    signaling.receive({ v, type: 'partner-left', matchId: MATCH_A });
    signaling.receive(matched(MATCH_B));
    const second = nth(sessions, 1);
    second.emitState({ kind: 'connected' });
    nth(channels, 1).open();
    expect(controller.snapshot.interaction.available).toBe(true);

    const stale = new MockDataChannel();
    first.options.onDataChannel?.(stale.asChannel());
    expect(stale.closeCalls).toBe(1);
    expect(stale.listeners.size).toBe(0);
    expect(nth(channels, 1).closeCalls).toBe(0);
    expect(controller.snapshot.interaction.available).toBe(true);

    controller.dispose();
    expect(controller.throwFireball()).toBe(false);
  });

  it('throwFireballLocal plays only a local Outgoing_Throw and sends nothing without a partner', () => {
    let sends = 0;
    const channel = new MockDataChannel();
    channel.send = () => {
      sends += 1;
    };
    const { controller, signaling, sessions, timers } = setup(undefined, () => channel);
    // No Match at all.
    expect(controller.throwFireballLocal()).toBe(true);
    const id = controller.snapshot.interaction.outgoing;
    expect(id).not.toBeNull();
    expect(controller.snapshot.interaction.incoming).toBeNull();
    // A second throw while it plays does nothing.
    expect(controller.throwFireballLocal()).toBe(false);
    expect(timers.pending.size).toBe(1);
    [...timers.pending.values()][0]!();
    expect(controller.snapshot.interaction.outgoing).toBeNull();
    timers.pending.clear();

    // Searching and connecting (channel not open): still local, still no send.
    controller.start();
    signaling.receive(matched(MATCH_A));
    expect(controller.throwFireballLocal()).toBe(true);
    expect(controller.throwFireball()).toBe(false);
    expect(sends).toBe(0);

    // Partner connects mid-flight: the local flight is dropped and its timer cancelled.
    const pendingBefore = timers.pending.size;
    nth(sessions, 0).emitState({ kind: 'connected' });
    expect(controller.snapshot.interaction.outgoing).toBeNull();
    expect(timers.pending.size).toBeLessThan(pendingBefore);
    expect(controller.throwFireballLocal()).toBe(false);

    // Connected: unchanged path, one send, one Outgoing_Throw.
    channel.open();
    expect(controller.throwFireball()).toBe(true);
    expect(sends).toBe(1);
    expect(controller.throwFireball()).toBe(false);
    expect(sends).toBe(1);

    // Partner leaves mid-flight: flight cleared; a new local throw is allowed.
    signaling.receive({ v, type: 'partner-left', matchId: MATCH_A });
    expect(controller.snapshot.interaction.outgoing).toBeNull();
    expect(controller.throwFireballLocal()).toBe(true);
    expect(sends).toBe(1);
  });

  it('dispose cancels a playing local flight', () => {
    const { controller, timers } = setup();
    expect(controller.throwFireballLocal()).toBe(true);
    expect(timers.pending.size).toBe(1);
    controller.dispose();
    expect(timers.pending.size).toBe(0);
    expect(controller.throwFireballLocal()).toBe(false);
  });

  it('throwFireball returns false on a send error', () => {
    const channel = new MockDataChannel();
    channel.send = () => {
      throw new Error('send failed');
    };
    const { controller, signaling, sessions } = setup(undefined, () => channel);
    controller.start();
    signaling.receive(matched(MATCH_A));
    nth(sessions, 0).emitState({ kind: 'connected' });
    channel.open();
    expect(controller.snapshot.interaction.available).toBe(true);
    expect(controller.throwFireball()).toBe(false);
    expect(controller.snapshot.interaction.outgoing).toBeNull();
  });

  it('publishes plain UI state only when it changes', () => {
    const { controller, signaling, sessions } = setup();
    const published: unknown[] = [];
    controller.subscribe((state) => published.push(state));
    controller.start();
    expect(published).toHaveLength(1);
    // `searching` is a confirmation only: nothing UI-relevant changes.
    signaling.receive({ v, type: 'searching' });
    expect(published).toHaveLength(1);
    signaling.receive(matched(MATCH_A));
    nth(sessions, 0).emitTrack({ id: 'remote' } as MediaStream);
    const state = controller.snapshot;
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    expect(Object.keys(state).sort()).toEqual(
      [
        'announcement',
        'controls',
        'impactKeys',
        'inMatch',
        'interaction',
        'kind',
        'label',
        'media',
        'moderationPending',
        'notice',
        'privacyMode',
        'relayAvailable',
        'searchElapsedMs',
        'textChat',
      ].sort(),
    );
  });

  it('dispose closes the peer and socket, stops media and clears timers (R14.3)', () => {
    const { controller, signaling, sessions, router, calls, timers } = setup();
    const streams: (MediaStream | null)[] = [];
    controller.onRemoteStream((stream) => streams.push(stream));
    controller.start();
    signaling.receive(matched(MATCH_A));
    nth(sessions, 0).emitTrack({ id: 'remote' } as MediaStream);
    expect(timers.pending.size).toBeGreaterThan(0);

    controller.dispose();
    expect(nth(sessions, 0).closed).toBe(true);
    expect(signaling.disposeCalls).toBe(1);
    expect(calls.dispose).toBe(1);
    expect(timers.pending.size).toBe(0);
    expect(router.getCurrent()).toBeNull();
    expect(streams.at(-1)).toBeNull();

    // Late inputs after dispose are ignored.
    const sentBefore = signaling.sent.length;
    signaling.receive({ v, type: 'partner-left', matchId: MATCH_A });
    controller.start();
    expect(signaling.sent).toHaveLength(sentBefore);
    expect(sessions).toHaveLength(1);
  });

  it('re-checks the session while reconnecting and signs out on 401', async () => {
    const requests: string[] = [];
    // MOCK fetch: /api/me answers 401.
    const fetchMock: FetchLike = (input) => {
      requests.push(input);
      return Promise.resolve({ status: 401, ok: false, json: () => Promise.resolve({}) });
    };
    const { controller, signaling, navigations } = setup(fetchMock);
    for (let attempt = 1; attempt < SESSION_RECHECK_ATTEMPT; attempt += 1) {
      signaling.emitStatus({ kind: 'reconnecting', attempt, delayMs: 1000, code: 1006 });
    }
    expect(requests).toEqual([]);
    signaling.emitStatus({ kind: 'reconnecting', attempt: SESSION_RECHECK_ATTEMPT, delayMs: 4000, code: 1006 });
    await Promise.resolve();
    await Promise.resolve();
    expect(requests).toEqual([ME_PATH]);
    expect(controller.snapshot.notice?.text).toBe(CHAT_TEXT.signedOut);
    expect(navigations).toEqual(['/login']);
    expect(signaling.closeCalls).toBe(1);
  });

  it('reports by Match_ID and feeds the result back into the machine', async () => {
    const bodies: unknown[] = [];
    // MOCK fetch: /api/report ends the Current_Match.
    const fetchMock: FetchLike = (input, init) => {
      if (input === REPORT_PATH) bodies.push(JSON.parse(init.body as string));
      return Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({ ended: true }) });
    };
    const { controller, signaling, sessions } = setup(fetchMock);
    controller.start();
    signaling.receive(matched(MATCH_A));
    await controller.report('harassment');
    expect(bodies).toEqual([{ matchId: MATCH_A, reason: 'harassment' }]);
    expect(nth(sessions, 0).closed).toBe(true);
    expect(controller.snapshot.kind).toBe('searching');
    expect(controller.snapshot.notice?.text).toBe(CHAT_TEXT.reportSent);
    expect(controller.snapshot.moderationPending).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Opt-in diagnostics and the DataChannel A/B switch (spec rtc-connection-diagnostics).
// ---------------------------------------------------------------------------

const matchedAs = (role: 'offerer' | 'answerer'): ServerMessage => ({ ...matched(MATCH_A), role }) as ServerMessage;

function withoutTime(event: TimedDiagnosticsEvent) {
  const { t, ...rest } = event;
  void t;
  return rest;
}

describe('chatController diagnostics and disableDataChannel', () => {
  it('passes neither option to the peer session by default', () => {
    const { controller, signaling, sessions } = setup();
    controller.start();
    signaling.receive(matched(MATCH_A));
    expect(nth(sessions, 0).options.diagnostics).toBeUndefined();
    expect(nth(sessions, 0).options.disableDataChannel).toBeUndefined();
  });

  it('reports the interaction unavailable for both roles while video chat continues', () => {
    for (const role of ['offerer', 'answerer'] as const) {
      const { controller, signaling, sessions } = setup(undefined, undefined, { disableDataChannel: true });
      controller.start();
      signaling.receive(matchedAs(role));
      const session = nth(sessions, 0);
      expect(session.options.disableDataChannel).toBe(true);
      session.emitState({ kind: 'connected' });
      expect(controller.snapshot.kind).toBe('connected');
      expect(controller.snapshot.interaction.status).toBe('unsupported');
      expect(controller.snapshot.interaction.available).toBe(false);
      expect(controller.throwFireball()).toBe(false);
    }
    // Without the switch, the Answerer keeps waiting for the Offerer's channel.
    const { controller, signaling } = setup();
    controller.start();
    signaling.receive(matchedAs('answerer'));
    expect(controller.snapshot.interaction.status).toBe('waiting');
  });

  it('records signal types, error and close codes, connect-timeout and Chat_State kinds', () => {
    const diagnostics = createRtcDiagnostics({
      now: () => 0,
      header: { commit: 'unknown', browser: 'Other', privacyMode: false, disableDataChannel: false },
    });
    const { controller, signaling, sessions, timers } = setup(undefined, undefined, { diagnostics });
    controller.start();
    signaling.receive(matched(MATCH_A));
    const session = nth(sessions, 0);
    expect(session.options.diagnostics).toBe(diagnostics);
    session.options.send({ v, type: 'ice', matchId: MATCH_A, gen: 1, candidate: { candidate: 'candidate:1' } });
    signaling.receive({ v, type: 'error', code: 'rate-limited', message: 'Too many messages from 10.1.2.3' });
    signaling.emitStatus({ kind: 'reconnecting', attempt: 1, delayMs: 1000, code: 1006 });
    for (const callback of [...timers.pending.values()]) callback();

    const events = diagnostics.snapshot().events.map(withoutTime);
    expect(events).toContainEqual({ kind: 'signal', dir: 'received', type: 'hello' });
    expect(events).toContainEqual({ kind: 'signal', dir: 'sent', type: 'join' });
    expect(events).toContainEqual({ kind: 'signal', dir: 'received', type: 'matched' });
    expect(events).toContainEqual({ kind: 'signal', dir: 'sent', type: 'ice' });
    expect(events).toContainEqual({ kind: 'signal', dir: 'received', type: 'error', code: 'rate-limited' });
    expect(events).toContainEqual({ kind: 'socket', status: 'open' });
    expect(events).toContainEqual({ kind: 'socket', status: 'reconnecting', closeCode: 1006 });
    expect(events).toContainEqual({ kind: 'failure', reason: 'connect-timeout' });
    expect(events).toContainEqual({ kind: 'chat-state', value: 'searching' });
    expect(events).toContainEqual({ kind: 'chat-state', value: 'connecting' });

    const text = diagnostics.toText();
    for (const literal of [MATCH_A, '10.1.2.3', 'candidate:1', 'Too many']) expect(text).not.toContain(literal);
  });

  it('records the peer failure reason', () => {
    const diagnostics = createRtcDiagnostics({
      now: () => 0,
      header: { commit: 'unknown', browser: 'Other', privacyMode: false, disableDataChannel: false },
    });
    const { controller, signaling, sessions } = setup(undefined, undefined, { diagnostics });
    controller.start();
    signaling.receive(matched(MATCH_A));
    nth(sessions, 0).emitState({ kind: 'failed', reason: 'ice-failed' });
    expect(diagnostics.snapshot().lastFailure).toBe('ice-failed');
  });
});


describe('chat controller text chat (M6.1)', () => {
  const chatFrame = (matchId: string, messageId: number, text: string) =>
    serializeChatMessage({ v: CHAT_PROTOCOL_VERSION, type: 'chat', matchId, messageId, text });

  /** Every new peer reports one Interaction_Channel and one Chat_Channel during `createPeer`. */
  function chatSetup() {
    const chats: MockDataChannel[] = [];
    const interactions: MockDataChannel[] = [];
    // The Interaction_Channel is reported inside `createPeer`; tests report the Chat_Channel after.
    const harness = setup(undefined, () => {
      const channel = new MockDataChannel(INTERACTION_CHANNEL_LABEL);
      interactions.push(channel);
      return channel;
    });
    return { ...harness, chats, interactions };
  }

  function reportChat(session: { options: { onDataChannel?: (c: RTCDataChannel) => void } }, chats: MockDataChannel[]) {
    const channel = new MockDataChannel(CHAT_CHANNEL_LABEL);
    chats.push(channel);
    session.options.onDataChannel?.(channel.asChannel());
    return channel;
  }

  it('routes the Chat_Channel by label, sends and receives, and keeps the Fireball channel', () => {
    const { controller, signaling, sessions, chats, interactions } = chatSetup();
    controller.start();
    signaling.receive(matched(MATCH_A));
    const session = nth(sessions, 0);
    session.emitState({ kind: 'connected' });
    const chat = reportChat(session, chats);
    expect(controller.sendChatMessage('hi')).toBe('not-open');
    chat.open();
    nth(interactions, 0).open();
    expect(controller.snapshot.textChat.status).toBe('open');
    expect(controller.sendChatMessage('hi 👋')).toBe('sent');
    expect(JSON.parse(chat.sent[0]!).text).toBe('hi 👋');
    chat.deliver(chatFrame(MATCH_A, 1, 'hello'));
    expect(controller.snapshot.textChat.messages.map((m) => `${m.from}:${m.text}`)).toEqual(['self:hi 👋', 'partner:hello']);
    expect(controller.snapshot.interaction.available).toBe(true);
    expect(controller.throwFireball()).toBe(true);
  });

  it('keeps the history on a peer rebuild within the Match and accepts a restarted messageId sequence', () => {
    const { controller, signaling, sessions, chats } = chatSetup();
    controller.start();
    signaling.receive(matched(MATCH_A));
    nth(sessions, 0).emitState({ kind: 'connected' });
    const first = reportChat(nth(sessions, 0), chats);
    first.open();
    first.deliver(chatFrame(MATCH_A, 1, 'before'));
    first.deliver(chatFrame(MATCH_A, 2, 'before 2'));
    signaling.emitStatus({ kind: 'reconnecting', attempt: 1, delayMs: 1000, code: 1006 });
    signaling.emitStatus({ kind: 'connecting', attempt: 1 });
    signaling.receive({ v, type: 'hello', relayAvailable: false, state: { kind: 'resumable', matchId: MATCH_A, role: 'offerer' } });
    signaling.receive({ v, type: 'match-resumed', matchId: MATCH_A, gen: 2, role: 'offerer', iceConfig: ICE, privacyMode: false, renegotiate: 'fresh' });
    expect(first.closeCalls).toBe(1);
    const rebuilt = reportChat(nth(sessions, 1), chats);
    rebuilt.open();
    // The partner reloaded and restarted at messageId 1 on the new channel.
    rebuilt.deliver(chatFrame(MATCH_A, 1, 'after reload'));
    expect(controller.snapshot.textChat.messages.map((m) => m.text)).toEqual(['before', 'before 2', 'after reload']);
    // A late message on the old channel is ignored.
    first.deliver(chatFrame(MATCH_A, 3, 'late'));
    expect(controller.snapshot.textChat.messages).toHaveLength(3);
  });

  it('clears the history when the Match ends and ignores late messages from it', () => {
    const { controller, signaling, sessions, chats } = chatSetup();
    controller.start();
    signaling.receive(matched(MATCH_A));
    nth(sessions, 0).emitState({ kind: 'connected' });
    const old = reportChat(nth(sessions, 0), chats);
    old.open();
    old.deliver(chatFrame(MATCH_A, 1, 'from A'));
    expect(controller.snapshot.textChat.messages).toHaveLength(1);
    signaling.receive({ v, type: 'partner-left', matchId: MATCH_A });
    expect(controller.snapshot.textChat.messages).toHaveLength(0);
    expect(controller.sendChatMessage('anyone?')).toBe('not-open');
    signaling.receive(matched(MATCH_B));
    nth(sessions, 1).emitState({ kind: 'connected' });
    old.deliver(chatFrame(MATCH_A, 2, 'late from A'));
    expect(controller.snapshot.textChat.messages).toHaveLength(0);
    expect(controller.snapshot.textChat.matchId).toBe(MATCH_B);
  });
});

describe('chat controller text chat regressions (M6.1)', () => {
  const frameFor = (matchId: string, messageId: number, text: string) =>
    serializeChatMessage({ v: CHAT_PROTOCOL_VERSION, type: 'chat', matchId, messageId, text });

  it('sends only while the Match is connected, even with an open channel', () => {
    const { controller, signaling, sessions } = setup();
    controller.start();
    signaling.receive(matched(MATCH_A));
    const session = nth(sessions, 0);
    const chat = new MockDataChannel(CHAT_CHANNEL_LABEL);
    session.options.onDataChannel?.(chat.asChannel());
    chat.open();
    // Matched but not yet connected.
    expect(controller.snapshot.kind).not.toBe('connected');
    expect(controller.sendChatMessage('too early')).toBe('not-open');
    expect(chat.sent).toEqual([]);
    session.emitState({ kind: 'connected' });
    expect(controller.sendChatMessage('now')).toBe('sent');
    expect(chat.sent).toHaveLength(1);
  });

  it('clears the cached chat snapshot on dispose', () => {
    const { controller, signaling, sessions } = setup();
    controller.start();
    signaling.receive(matched(MATCH_A));
    const session = nth(sessions, 0);
    session.emitState({ kind: 'connected' });
    const chat = new MockDataChannel(CHAT_CHANNEL_LABEL);
    session.options.onDataChannel?.(chat.asChannel());
    chat.open();
    chat.deliver(frameFor(MATCH_A, 1, 'private'));
    expect(controller.snapshot.textChat.messages).toHaveLength(1);
    controller.dispose();
    expect(controller.snapshot.textChat.messages).toEqual([]);
    expect(JSON.stringify(controller.snapshot)).not.toContain('private');
  });
});
describe('chatController landed keys (M7.1)', () => {
  /** Runs only the timers started by `action`, such as one flight's completion timer. */
  function fireTimersOf(timers: ReturnType<typeof mockTimers>, action: () => void): void {
    const before = new Set(timers.pending.keys());
    action();
    for (const [handle, callback] of [...timers.pending]) {
      if (before.has(handle)) continue;
      timers.pending.delete(handle);
      callback();
    }
  }
  const throwEvent = (matchId: string, eventId: number) =>
    JSON.stringify({ v: 1, type: 'fireball-throw', matchId, eventId });
  function connectedMatch() {
    const channels: MockDataChannel[] = [];
    const harness = setup(undefined, () => {
      const channel = new MockDataChannel();
      channels.push(channel);
      return channel;
    });
    const connect = (matchId: string, index: number) => {
      harness.signaling.receive(matched(matchId));
      nth(harness.sessions, index).emitState({ kind: 'connected' });
      nth(channels, index).open();
    };
    harness.controller.start();
    connect(MATCH_A, 0);
    return { ...harness, channels, connect };
  }
  it('keys landings by Match and direction, only after completion', () => {
    const { controller, channels, timers } = connectedMatch();
    expect(controller.snapshot.impactKeys).toEqual({ outgoing: null, incoming: null });
    let pendingOutgoing: (() => void) | undefined;
    const before = new Set(timers.pending.keys());
    expect(controller.throwFireball()).toBe(true);
    for (const [handle, callback] of timers.pending) if (!before.has(handle)) pendingOutgoing = callback;
    expect(controller.snapshot.impactKeys.outgoing).toBeNull();
    const out = controller.snapshot.interaction.outgoing;
    pendingOutgoing!();
    expect(controller.snapshot.impactKeys).toEqual({ outgoing: `${MATCH_A}:${out}`, incoming: null });
    fireTimersOf(timers, () => nth(channels, 0).deliver(throwEvent(MATCH_A, 1)));
    expect(controller.snapshot.impactKeys.incoming).toMatch(new RegExp(`^${MATCH_A}:\\d+$`));
    expect(controller.snapshot.impactKeys.outgoing).toBe(`${MATCH_A}:${out}`);
  });
  it('cancelFlights never lands pending flights and clears the keys', () => {
    const { controller, channels, timers } = connectedMatch();
    controller.throwFireball();
    nth(channels, 0).deliver(throwEvent(MATCH_A, 1));
    controller.cancelFlights();
    expect(controller.snapshot.interaction.outgoing).toBeNull();
    expect(controller.snapshot.interaction.incoming).toBeNull();
    expect(controller.snapshot.impactKeys).toEqual({ outgoing: null, incoming: null });
    // Still usable: the next throw lands normally.
    fireTimersOf(timers, () => controller.throwFireball());
    expect(controller.snapshot.impactKeys.outgoing).not.toBeNull();
  });
  it('a Match end clears the keys; the next Match keys a reused flight id differently', () => {
    const { controller, signaling, timers, connect } = connectedMatch();
    fireTimersOf(timers, () => controller.throwFireball());
    const first = controller.snapshot.impactKeys.outgoing;
    expect(first).toBe(`${MATCH_A}:1`);
    signaling.receive({ v, type: 'partner-left', matchId: MATCH_A });
    expect(controller.snapshot.impactKeys).toEqual({ outgoing: null, incoming: null });
    controller.start();
    connect(MATCH_B, 1);
    fireTimersOf(timers, () => controller.throwFireball());
    expect(controller.snapshot.impactKeys.outgoing).toBe(`${MATCH_B}:1`);
    expect(controller.snapshot.impactKeys.outgoing).not.toBe(first);
  });
  it('keys a local flight as local:id, and cancelFlights and dispose never land it', () => {
    const { controller, timers } = setup();
    fireTimersOf(timers, () => controller.throwFireballLocal());
    expect(controller.snapshot.interaction.landedOutgoing).toBe(1);
    expect(controller.snapshot.impactKeys).toEqual({ outgoing: 'local:1', incoming: null });
    controller.throwFireballLocal();
    controller.cancelFlights();
    expect(timers.pending.size).toBe(0);
    expect(controller.snapshot.impactKeys).toEqual({ outgoing: null, incoming: null });
    controller.throwFireballLocal();
    const [callback] = [...timers.pending.values()];
    controller.dispose();
    callback?.();
    expect(controller.snapshot.impactKeys.outgoing).toBeNull();
  });
});
