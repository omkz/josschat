// Sanity tests for peerConnection.ts. RTCPeerConnection, RTCRtpSender, MediaStreamTrack and
// timers are hand-written MOCKS (labelled below); no real WebRTC stack is exercised here.
import { describe, expect, it } from 'vitest';
import { ICE_RESTART_GRACE_MS, PROTOCOL_VERSION } from '@josschat/shared';
import type { ClientMessage, IceConfig } from '@josschat/shared';
import {
  createPeerSession,
  type PeerConnectionLike,
  type PeerSessionOptions,
  type PeerTransceiverLike,
} from './peerConnection';
import { createSignalRouter, type InboundSignal } from './signalRouter';

const MATCH = 'match-aaaaaaaaaaaaaaaa';
const ICE_CONFIG: IceConfig = {
  iceServers: [{ urls: ['turn:turn.test:3478'], username: '1:x', credential: 'c' }],
};

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** MOCK RTCPeerConnection: records calls; SDP steps resolve immediately unless held. */
class MockPeerConnection implements PeerConnectionLike {
  static last: MockPeerConnection | null = null;
  iceConnectionState: RTCIceConnectionState = 'new';
  localDescription: { sdp: string } | null = null;
  onicecandidate: PeerConnectionLike['onicecandidate'] = null;
  oniceconnectionstatechange: PeerConnectionLike['oniceconnectionstatechange'] = null;
  ontrack: PeerConnectionLike['ontrack'] = null;
  configurations: RTCConfiguration[] = [];
  transceivers: { trackOrKind: unknown; init: RTCRtpTransceiverInit }[] = [];
  offerOptions: (RTCOfferOptions | undefined)[] = [];
  remoteDescriptions: RTCSessionDescriptionInit[] = [];
  candidates: RTCIceCandidateInit[] = [];
  closeCalls = 0;
  holdOffer: Deferred<RTCSessionDescriptionInit> | null = null;
  holdRemote: Deferred<void> | null = null;
  rejectCandidates = false;
  answerCalls = 0;
  /**
   * MOCK of browser behaviour: applying a remote offer creates one new transceiver per
   * m-line (recvonly, no track) and never reuses transceivers made by addTransceiver.
   */
  offerTransceivers: (PeerTransceiverLike & { sender: { track: MediaStreamTrack | null } })[] = [];

  constructor(configuration: RTCConfiguration) {
    this.configurations.push(configuration);
    MockPeerConnection.last = this;
  }
  addTransceiver(trackOrKind: MediaStreamTrack | 'audio' | 'video', init: RTCRtpTransceiverInit) {
    this.transceivers.push({ trackOrKind, init });
    return { sender: { mockSender: this.transceivers.length } as unknown as RTCRtpSender };
  }
  createOffer(options?: RTCOfferOptions) {
    this.offerOptions.push(options);
    if (this.holdOffer) return this.holdOffer.promise;
    return Promise.resolve({ type: 'offer' as const, sdp: `offer-${this.offerOptions.length}` });
  }
  createAnswer() {
    this.answerCalls += 1;
    return Promise.resolve({ type: 'answer' as const, sdp: 'answer-sdp' });
  }
  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.localDescription = { sdp: description.sdp ?? '' };
  }
  async setRemoteDescription(description: RTCSessionDescriptionInit) {
    this.remoteDescriptions.push(description);
    if (this.holdRemote) await this.holdRemote.promise;
    if (description.type === 'offer' && this.offerTransceivers.length === 0) {
      this.offerTransceivers = (['audio', 'video'] as const).map((kind, index) => {
        const sender = {
          track: null as MediaStreamTrack | null,
          async replaceTrack(track: MediaStreamTrack | null) {
            sender.track = track;
          },
        };
        return {
          mid: String(index),
          direction: 'recvonly' as RTCRtpTransceiverDirection,
          sender: sender as unknown as RTCRtpSender & { track: MediaStreamTrack | null },
          receiver: { track: { kind } },
        };
      });
    }
  }
  getTransceivers() {
    return this.offerTransceivers;
  }
  async addIceCandidate(candidate: RTCIceCandidateInit) {
    this.candidates.push(candidate);
    if (this.rejectCandidates) throw new DOMException('obsolete', 'OperationError');
  }
  setConfiguration(configuration: RTCConfiguration) {
    this.configurations.push(configuration);
  }
  close() {
    this.closeCalls += 1;
  }
  setIceState(next: RTCIceConnectionState) {
    this.iceConnectionState = next;
    this.oniceconnectionstatechange?.(new Event('iceconnectionstatechange'));
  }
}

/** MOCK timers: callbacks run only when `fire` is called. */
function mockTimers() {
  const pending = new Map<number, { callback: () => void; ms: number }>();
  let next = 1;
  return {
    pending,
    setTimeout(callback: () => void, ms: number) {
      pending.set(next, { callback, ms });
      return next++;
    },
    clearTimeout(handle: unknown) {
      pending.delete(handle as number);
    },
    fireAll() {
      const due = [...pending.values()];
      pending.clear();
      for (const t of due) t.callback();
    },
  };
}

/** MOCK MediaStreamTrack. */
const mockTrack = (kind: string) => ({ kind, mockTrack: true }) as unknown as MediaStreamTrack;

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function setup(overrides: Partial<PeerSessionOptions> = {}) {
  const sent: ClientMessage[] = [];
  const router = createSignalRouter();
  const timers = mockTimers();
  const session = createPeerSession({
    matchId: MATCH,
    gen: 1,
    role: 'offerer',
    iceConfig: ICE_CONFIG,
    privacyMode: false,
    videoTrack: mockTrack('video'),
    micTrack: mockTrack('audio'),
    router,
    send: (m) => sent.push(m),
    RTCPeerConnection: MockPeerConnection,
    timers,
    ...overrides,
  });
  const pc = MockPeerConnection.last!;
  return { session, pc, sent, router, timers };
}

const signal = (type: 'offer' | 'answer', gen: number, sdp = 'remote'): InboundSignal => ({
  v: PROTOCOL_VERSION,
  type,
  matchId: MATCH,
  gen,
  sdp,
});
const ice = (gen: number, n: number): InboundSignal => ({
  v: PROTOCOL_VERSION,
  type: 'ice',
  matchId: MATCH,
  gen,
  candidate: { candidate: `candidate:${n}`, sdpMid: '0', sdpMLineIndex: 0 },
});

describe('createPeerSession (with MOCK RTCPeerConnection)', () => {
  it('uses relay-only policy in Privacy_Mode, also after an ICE restart', async () => {
    const { session, pc } = setup({ privacyMode: true });
    expect(pc.configurations[0]?.iceTransportPolicy).toBe('relay');
    await session.restartIce({ matchId: MATCH, gen: 2, iceConfig: ICE_CONFIG, reason: 'ice-restart' });
    expect(pc.configurations[1]?.iceTransportPolicy).toBe('relay');
    expect(setup().pc.configurations[0]?.iceTransportPolicy).toBe('all');
  });

  it('reserves audio then video transceivers in the initial negotiation', () => {
    const { pc } = setup({ micTrack: null });
    expect(pc.transceivers.map((t) => [t.trackOrKind, t.init.direction])).toEqual([
      ['audio', 'sendrecv'],
      [expect.objectContaining({ kind: 'video' }), 'sendrecv'],
    ]);
  });

  it('Offerer offers and applies the answer, flushing buffered ICE in arrival order', async () => {
    const { session, pc, sent } = setup();
    await session.start();
    expect(sent).toEqual([{ v: 1, type: 'offer', matchId: MATCH, gen: 1, sdp: 'offer-1' }]);
    await session.handleSignal(ice(1, 1));
    await session.handleSignal(ice(1, 2));
    expect(pc.candidates).toHaveLength(0);
    await session.handleSignal(signal('answer', 1));
    await flush();
    expect(pc.candidates.map((c) => c.candidate)).toEqual(['candidate:1', 'candidate:2']);
  });

  it('Answerer never offers and answers the offer of the current generation', async () => {
    const { session, sent } = setup({ role: 'answerer' });
    await session.start();
    expect(sent).toEqual([]);
    await session.handleSignal(signal('offer', 2)); // stale generation: discarded
    expect(sent).toEqual([]);
    await session.handleSignal(signal('offer', 1));
    expect(sent).toEqual([{ v: 1, type: 'answer', matchId: MATCH, gen: 1, sdp: 'answer-sdp' }]);
  });

  it('drops a late createOffer result after close or a generation change', async () => {
    const closedCase = setup();
    closedCase.pc.holdOffer = deferred();
    const pending = closedCase.session.start();
    closedCase.session.close();
    closedCase.pc.holdOffer.resolve({ type: 'offer', sdp: 'late' });
    await pending;
    expect(closedCase.sent).toEqual([]);

    const genCase = setup();
    genCase.pc.holdOffer = deferred();
    const first = genCase.session.start();
    const restart = genCase.session.restartIce({ matchId: MATCH, gen: 2, iceConfig: ICE_CONFIG, reason: 'resume' });
    genCase.pc.holdOffer.resolve({ type: 'offer', sdp: 'any' });
    await Promise.all([first, restart]);
    expect(genCase.sent.filter((m) => m.type === 'offer').map((m) => 'gen' in m && m.gen)).toEqual([2]);
    expect(genCase.pc.offerOptions[1]).toEqual({ iceRestart: true });
  });

  it('tags emitted ICE with the current generation and stops emitting after close', async () => {
    const { session, pc, sent } = setup();
    const candidate = { candidate: 'candidate:9', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'u' };
    await session.restartIce({ matchId: MATCH, gen: 3, iceConfig: ICE_CONFIG, reason: 'resume' });
    sent.length = 0;
    pc.onicecandidate?.({ candidate } as unknown as RTCPeerConnectionIceEvent);
    expect(sent).toEqual([{ v: 1, type: 'ice', matchId: MATCH, gen: 3, candidate }]);
    session.close();
    expect(pc.onicecandidate).toBeNull();
  });

  it('Offerer requests one restart on ICE failed, then reports relay-failed after the grace', () => {
    const { session, pc, sent, timers } = setup({ privacyMode: true });
    pc.setIceState('failed');
    pc.setIceState('checking');
    pc.setIceState('failed');
    expect(sent.filter((m) => m.type === 'restart-ice')).toEqual([
      { v: 1, type: 'restart-ice', matchId: MATCH, gen: 1 },
    ]);
    expect([...timers.pending.values()].map((t) => t.ms)).toEqual([ICE_RESTART_GRACE_MS]);
    timers.fireAll();
    expect(sent.at(-1)).toEqual({ v: 1, type: 'connect-failed', matchId: MATCH, gen: 1, reason: 'relay-failed' });
    expect(session.state).toEqual({ kind: 'failed', reason: 'relay-failed' });
  });

  // Regression: the Answerer pre-added its own transceivers, which browsers never associate
  // with a remote offer, so it answered recvonly and its video never left the device
  // (media-source present, no outbound-rtp on the real-device desktop Answerer).
  it('Answerer sends on the transceivers created by the offer, not on pre-added ones', async () => {
    const video = mockTrack('video');
    const mic = mockTrack('audio');
    const { session, pc } = setup({ role: 'answerer', videoTrack: video, micTrack: mic });
    expect(pc.transceivers).toEqual([]);
    expect(session.videoSender.track).toBe(video);

    await session.handleSignal(signal('offer', 1));
    const [audioT, videoT] = pc.offerTransceivers;
    expect(audioT?.direction).toBe('sendrecv');
    expect(videoT?.direction).toBe('sendrecv');
    expect(audioT?.sender.track).toBe(mic);
    expect(videoT?.sender.track).toBe(video);
    expect(pc.answerCalls).toBe(1);

    // Later replaceTrack (camera-off, canvas swap, mic retry) reaches the bound sender.
    const blank = mockTrack('video');
    await session.videoSender.replaceTrack(blank);
    expect(videoT?.sender.track).toBe(blank);
    expect(session.videoSender.track).toBe(blank);
  });

  it('Answerer keeps a track replaced before the offer arrives', async () => {
    const { session, pc } = setup({ role: 'answerer', micTrack: null });
    const lateMic = mockTrack('audio');
    await session.audioSender.replaceTrack(lateMic);
    await session.handleSignal(signal('offer', 1));
    expect(pc.offerTransceivers[0]?.sender.track).toBe(lateMic);
  });

  it('Answerer never requests a restart', () => {
    const { pc, sent } = setup({ role: 'answerer' });
    pc.setIceState('failed');
    expect(sent).toEqual([]);
  });

  it('reports peer-connected once per generation, also when ICE stays connected', async () => {
    const { session, pc, sent } = setup({ role: 'answerer' });
    pc.setIceState('connected');
    pc.setIceState('completed');
    await session.restartIce({ matchId: MATCH, gen: 2, iceConfig: ICE_CONFIG, reason: 'ice-restart' });
    expect(sent.filter((m) => m.type === 'peer-connected')).toEqual([
      { v: 1, type: 'peer-connected', matchId: MATCH, gen: 1 },
      { v: 1, type: 'peer-connected', matchId: MATCH, gen: 2 },
    ]);
  });

  it('close() is idempotent and releases the connection, timers and router target', () => {
    const { session, pc, router, timers } = setup();
    pc.setIceState('failed');
    session.close();
    session.close();
    expect(pc.closeCalls).toBe(1);
    expect(timers.pending.size).toBe(0);
    expect(pc.oniceconnectionstatechange).toBeNull();
    expect(pc.ontrack).toBeNull();
    expect(router.getCurrent()).toBeNull();
    expect(session.state).toEqual({ kind: 'closed' });
  });
});

describe('createPeerSession late results and restart rules (with MOCK RTCPeerConnection)', () => {
  it('drops a late setRemoteDescription after a generation change: no answer, no ICE flush', async () => {
    const { session, pc, sent, router } = setup({ role: 'answerer' });
    pc.holdRemote = deferred();
    const pending = session.handleSignal(signal('offer', 1));
    await session.handleSignal(ice(1, 1));
    expect(router.bufferedCount()).toBe(1);

    await session.restartIce({ matchId: MATCH, gen: 2, iceConfig: ICE_CONFIG, reason: 'resume' });
    pc.holdRemote.resolve();
    await pending;
    await flush();
    expect(pc.answerCalls).toBe(0);
    expect(pc.candidates).toEqual([]);
    expect(router.isRemoteDescriptionSet()).toBe(false);
    // The Answerer never offers, also not on a restart.
    expect(pc.offerOptions).toEqual([]);
    expect(sent).toEqual([]);

    pc.holdRemote = null;
    await session.handleSignal(signal('offer', 2));
    expect(sent).toEqual([{ v: 1, type: 'answer', matchId: MATCH, gen: 2, sdp: 'answer-sdp' }]);
  });

  it('drops a late setRemoteDescription after close without flushing ICE or failing', async () => {
    const { session, pc, sent } = setup();
    await session.start();
    pc.holdRemote = deferred();
    await session.handleSignal(ice(1, 1));
    const pending = session.handleSignal(signal('answer', 1));
    session.close();
    pc.holdRemote.resolve();
    await pending;
    await flush();
    expect(pc.candidates).toEqual([]);
    expect(sent.map((m) => m.type)).toEqual(['offer']);
    expect(session.state).toEqual({ kind: 'closed' });
  });

  it('discards signals of another Match_ID and SDP that does not fit the fixed role', async () => {
    const answerer = setup({ role: 'answerer' });
    await answerer.session.handleSignal({ ...signal('offer', 1), matchId: 'match-other' } as InboundSignal);
    await answerer.session.handleSignal(signal('answer', 1));
    expect(answerer.pc.remoteDescriptions).toEqual([]);

    const offerer = setup();
    await offerer.session.handleSignal(signal('offer', 1));
    await offerer.session.handleSignal({ ...ice(1, 1), matchId: 'match-other' } as InboundSignal);
    expect(offerer.pc.remoteDescriptions).toEqual([]);
    expect(offerer.router.bufferedCount()).toBe(0);
  });

  it('a rejected addIceCandidate is dropped without failing the session', async () => {
    const { session, pc } = setup();
    await session.start();
    await session.handleSignal(signal('answer', 1));
    pc.rejectCandidates = true;
    await session.handleSignal(ice(1, 1));
    await flush();
    expect(pc.candidates).toHaveLength(1);
    expect(session.state).toEqual({ kind: 'connecting' });
  });

  it('requests a restart at most once and reports connect-failed (ice-failed) after the grace', async () => {
    const { session, pc, sent, timers } = setup();
    pc.setIceState('failed');
    await session.restartIce({ matchId: MATCH, gen: 2, iceConfig: ICE_CONFIG, reason: 'ice-restart' });
    expect(pc.offerOptions.at(-1)).toEqual({ iceRestart: true });
    // Still failing inside the grace of the restart: no second request (no loop).
    pc.setIceState('failed');
    // An older generation update is ignored.
    await session.restartIce({ matchId: MATCH, gen: 1, iceConfig: ICE_CONFIG, reason: 'ice-restart' });
    expect(session.gen).toBe(2);
    expect(timers.pending.size).toBe(1);

    timers.fireAll();
    pc.setIceState('failed');
    expect(sent.filter((m) => m.type === 'restart-ice')).toEqual([
      { v: 1, type: 'restart-ice', matchId: MATCH, gen: 1 },
    ]);
    expect(sent.filter((m) => m.type === 'connect-failed')).toEqual([
      { v: 1, type: 'connect-failed', matchId: MATCH, gen: 2, reason: 'ice-failed' },
    ]);
    expect(session.state).toEqual({ kind: 'failed', reason: 'ice-failed' });
  });

  it('cancels the grace when ICE recovers', () => {
    const { session, pc, sent, timers } = setup();
    pc.setIceState('failed');
    expect(timers.pending.size).toBe(1);
    pc.setIceState('connected');
    expect(timers.pending.size).toBe(0);
    expect(session.state).toEqual({ kind: 'connected' });
    expect(sent.map((m) => m.type)).toEqual(['restart-ice', 'peer-connected']);
  });

  it('the Answerer fails after the grace but leaves connect-failed to the Offerer', async () => {
    const { session, sent, timers } = setup({ role: 'answerer', privacyMode: true });
    await session.restartIce({ matchId: MATCH, gen: 2, iceConfig: ICE_CONFIG, reason: 'ice-restart' });
    timers.fireAll();
    expect(sent).toEqual([]);
    expect(session.state).toEqual({ kind: 'failed', reason: 'relay-failed' });
  });

  it('keeps relay-only with fresh credentials on a resume restart', async () => {
    const { session, pc } = setup({ privacyMode: true });
    const fresh: IceConfig = { iceServers: [{ urls: ['turns:turn.test:5349'], username: '2:x', credential: 'c2' }] };
    await session.restartIce({ matchId: MATCH, gen: 2, iceConfig: fresh, reason: 'resume' });
    expect(pc.configurations[1]).toEqual({
      iceServers: [{ urls: ['turns:turn.test:5349'], username: '2:x', credential: 'c2' }],
      iceTransportPolicy: 'relay',
    });
  });

  it('closing an old session does not clear the router target of the next Match', async () => {
    const router = createSignalRouter();
    const old = setup({ router });
    old.pc.holdRemote = deferred();
    await old.session.start();
    const late = old.session.handleSignal(signal('answer', 1));

    const next = setup({ router, matchId: 'match-bbbbbbbbbbbbbbbb' });
    old.session.close();
    expect(router.getCurrent()).toEqual({ matchId: 'match-bbbbbbbbbbbbbbbb', gen: 1 });
    old.pc.holdRemote.resolve();
    await late;
    expect(router.isRemoteDescriptionSet()).toBe(false);

    // Signals for the old Match are discarded by the new session.
    await next.session.handleSignal(ice(1, 1));
    expect(router.bufferedCount()).toBe(0);
  });
});
