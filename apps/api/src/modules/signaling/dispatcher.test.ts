/**
 * Signaling dispatcher (task 10.2): Matchmaker commands reach the right
 * sockets, async steps are guarded against stale sockets, relay-only is never
 * downgraded, and logs carry ids only. Uses the real Matchmaker and registry
 * with in-memory sockets and a fake ICE provider (test doubles, not real I/O).
 */
import {
  RECONNECT_GRACE_MS,
  REMATCH_COOLDOWN_MS,
  serverMessage,
  type ClientMessage,
  type IceConfig,
} from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import type { IceCredentialProvider } from '../../infrastructure/ice/iceCredentialProvider';
import { createLogger } from '../../infrastructure/logger';
import type { SessionInfo } from '../auth/session';
import { Matchmaker } from '../matchmaking/matchmaker';
import type { Eligibility } from '../users/service';
import type { SignalingConnection } from './connection';
import { createSignalingDispatcher, type EligibilityCheck, type SignalingDispatcher } from './dispatcher';
import type { IntervalTimers } from './lifecycle';
import { createConnectionRegistry, type ConnectionLease } from './registry';

type Sent = { type: string; matchId?: unknown; iceConfig?: unknown; [key: string]: unknown };

/** In-memory socket (mock). Records every server message after validating it against the schema. */
function fakeConn() {
  const sent: Sent[] = [];
  let open = true;
  const conn: SignalingConnection = {
    send: (data) => {
      const message = JSON.parse(data);
      expect(serverMessage.safeParse(message).success).toBe(true);
      sent.push(message);
    },
    close: () => {
      open = false;
    },
    isOpen: () => open,
  };
  return { conn, sent, drop: () => (open = false) };
}

/** Manually driven interval timers (mock). */
function fakeTimers() {
  const callbacks = new Map<number, () => void>();
  let next = 1;
  const timers: IntervalTimers = {
    setInterval: (callback) => {
      callbacks.set(next, callback);
      return next++;
    },
    clearInterval: (handle) => callbacks.delete(handle as number),
  };
  return { timers, fire: () => [...callbacks.values()].forEach((cb) => cb()), count: () => callbacks.size };
}

const SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n';
const CANDIDATE = { candidate: 'candidate:1 1 udp 2122260223 192.0.2.10 54400 typ host', sdpMid: '0', sdpMLineIndex: 0 };

function setup(options: { relay?: boolean; eligibility?: EligibilityCheck } = {}) {
  let clock = 1_700_000_000_000;
  let relay = options.relay ?? true;
  let issued = 0;
  let matchCount = 0;
  const matchmaker = new Matchmaker({
    clock: () => clock,
    random: () => 0,
    isBlocked: () => false,
    createMatchId: () => `match-id-${String(++matchCount).padStart(16, '0')}`,
  });
  // Fake ICE provider (mock): every issue has a distinct TURN username.
  const ice: IceCredentialProvider = {
    get relayAvailable() {
      return relay;
    },
    issue(): IceConfig {
      issued += 1;
      const stun = { urls: ['stun:stun.example.org:3478'] };
      if (!relay) return { iceServers: [stun] };
      return { iceServers: [stun, { urls: ['turn:turn.example.org:3478'], username: `${issued}:opaque`, credential: 'cred' }] };
    },
  };
  const logs: string[] = [];
  const timers = fakeTimers();
  let dispatcher: SignalingDispatcher | null = null;
  const registry = createConnectionRegistry({ onTesterDisconnected: (lease) => dispatcher?.onTesterDisconnected(lease) });
  dispatcher = createSignalingDispatcher({
    matchmaker,
    registry,
    ice,
    checkEligibility: options.eligibility ?? (() => ({ eligible: true })),
    logger: createLogger({ sink: (_level, line) => logs.push(line) }),
    now: () => clock,
    timers: timers.timers,
  });
  const d = dispatcher;

  const connect = (testerId: string) => {
    const socket = fakeConn();
    const lease = registry.register(testerId, socket.conn);
    const session: SessionInfo = { userId: testerId, email: `${testerId}@example.com`, expiresAt: new Date(clock + 3_600_000) };
    d.onAccepted(lease, session);
    const send = (message: Record<string, unknown>) => d.dispatch(lease, { v: 1, ...message } as ClientMessage);
    const close = () => {
      socket.drop();
      registry.unregister(testerId, lease.generation);
    };
    const types = () => socket.sent.map((m) => m.type);
    const last = (type: string) => [...socket.sent].reverse().find((m) => m.type === type);
    return { ...socket, lease, send, close, types, last };
  };

  /** Connects and matches alice (Offerer) and bob (Answerer); returns the Match_ID. */
  const matchPair = (privacy = { alice: false, bob: false }) => {
    const alice = connect('alice');
    const bob = connect('bob');
    alice.send({ type: 'join', privacyMode: privacy.alice });
    bob.send({ type: 'join', privacyMode: privacy.bob });
    const matchId = alice.last('matched')?.matchId as string;
    return { alice, bob, matchId };
  };

  return {
    d,
    matchmaker,
    registry,
    logs,
    timers,
    connect,
    matchPair,
    advance: (ms: number) => (clock += ms),
    setRelay: (value: boolean) => (relay = value),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('signaling dispatcher: join and pairing', () => {
  it('sends searching then matched with roles and a separate ICE_Config per recipient', () => {
    const { matchPair } = setup();
    const { alice, bob, matchId } = matchPair();
    expect(alice.types()).toEqual(['searching', 'matched']);
    expect(bob.types()).toEqual(['searching', 'matched']);
    const a = alice.last('matched');
    const b = bob.last('matched');
    expect(a).toMatchObject({ matchId, gen: 1, role: 'offerer' });
    expect(b).toMatchObject({ matchId, gen: 1, role: 'answerer' });
    expect(a?.iceConfig).not.toEqual(b?.iceConfig);
  });

  it.each<[Eligibility & { eligible: false }]>([[{ eligible: false, reason: 'attestation-required' }], [{ eligible: false, reason: 'not-eligible' }]])(
    'refuses a join that fails eligibility (%o)',
    (eligibility) => {
      const { connect, matchmaker } = setup({ eligibility: () => eligibility });
      const alice = connect('alice');
      alice.send({ type: 'join', privacyMode: false });
      expect(alice.sent).toEqual([expect.objectContaining({ type: 'error', code: eligibility.reason })]);
      expect(matchmaker.stateOf('alice').kind).toBe('idle');
    },
  );

  it('refuses a Privacy_Mode join when no relay is available', () => {
    const { connect, matchmaker } = setup({ relay: false });
    const alice = connect('alice');
    alice.send({ type: 'join', privacyMode: true });
    expect(alice.sent).toEqual([expect.objectContaining({ type: 'error', code: 'relay-unavailable' })]);
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
  });

  it('gives a Privacy_Mode tester a relay-only ICE_Config', () => {
    const { matchPair } = setup();
    const { alice, bob } = matchPair({ alice: true, bob: false });
    const urls = (m: Sent | undefined) => (m?.iceConfig as IceConfig).iceServers.flatMap((s) => s.urls);
    expect(urls(alice.last('matched')).every((url) => url.startsWith('turn:'))).toBe(true);
    expect(urls(bob.last('matched'))).toContain('stun:stun.example.org:3478');
  });
});

describe('signaling dispatcher: async stale-lease guard', () => {
  it('ignores a join whose socket was replaced during the eligibility check', async () => {
    const check = deferred<Eligibility>();
    const { connect, d, matchmaker } = setup({ eligibility: () => check.promise });
    const first = connect('alice');
    first.send({ type: 'join', privacyMode: false });
    const second = connect('alice');
    check.resolve({ eligible: true });
    await d.settled(first.lease);
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
    expect(first.sent).toEqual([]);
    expect(second.sent).toEqual([]);
  });

  it('ignores a join whose socket closed during the eligibility check', async () => {
    const check = deferred<Eligibility>();
    const { connect, d, matchmaker } = setup({ eligibility: () => check.promise });
    const alice = connect('alice');
    alice.send({ type: 'join', privacyMode: false });
    alice.close();
    check.resolve({ eligible: true });
    await d.settled(alice.lease);
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
  });

  it('processes later messages of the same socket after the pending join, in order', async () => {
    const check = deferred<Eligibility>();
    const { connect, d, matchmaker } = setup({ eligibility: () => check.promise });
    const alice = connect('alice');
    alice.send({ type: 'join', privacyMode: false });
    alice.send({ type: 'cancel' });
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
    check.resolve({ eligible: true });
    await d.settled(alice.lease);
    // join ran first, then cancel removed the Tester again.
    expect(alice.types()).toEqual(['searching']);
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
  });

  it('answers a failing eligibility check with internal and keeps the Tester idle', async () => {
    const { connect, d, matchmaker, logs } = setup({ eligibility: () => Promise.reject(new Error('db secret@example.com')) });
    const alice = connect('alice');
    alice.send({ type: 'join', privacyMode: false });
    await d.settled(alice.lease);
    expect(alice.sent).toEqual([expect.objectContaining({ type: 'error', code: 'internal' })]);
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
    expect(logs.join('\n')).not.toContain('example.com');
  });
});

describe('signaling dispatcher: forwarding', () => {
  it('forwards Offerer offers, Answerer answers and ICE within the current Match and generation', () => {
    const { matchPair, matchmaker } = setup();
    const { alice, bob, matchId } = matchPair();
    alice.send({ type: 'offer', matchId, gen: 1, sdp: SDP });
    bob.send({ type: 'answer', matchId, gen: 1, sdp: SDP });
    alice.send({ type: 'ice', matchId, gen: 1, candidate: CANDIDATE });
    expect(bob.last('offer')).toEqual({ v: 1, type: 'offer', matchId, gen: 1, sdp: SDP });
    expect(alice.last('answer')).toEqual({ v: 1, type: 'answer', matchId, gen: 1, sdp: SDP });
    expect(bob.last('ice')).toEqual({ v: 1, type: 'ice', matchId, gen: 1, candidate: CANDIDATE });
    expect(matchmaker.forwardingViewOf('alice')?.iceForwarded).toBe(1);
  });

  it('discards wrong-role, stale-generation and stale-match signals', () => {
    const { matchPair, matchmaker } = setup();
    const { alice, bob, matchId } = matchPair();
    bob.send({ type: 'offer', matchId, gen: 1, sdp: SDP });
    alice.send({ type: 'ice', matchId, gen: 2, candidate: CANDIDATE });
    alice.send({ type: 'ice', matchId: 'match-id-other-000000001', gen: 1, candidate: CANDIDATE });
    expect(alice.types()).not.toContain('offer');
    expect(bob.types()).not.toContain('ice');
    expect(matchmaker.forwardingViewOf('alice')?.iceForwarded).toBe(0);
  });
});

describe('signaling dispatcher: grace, resume and ICE restart', () => {
  it('tells the partner, reports resumable in hello and sends fresh ICE_Configs to both on resume', () => {
    const { matchPair, connect, d } = setup();
    const { alice, bob, matchId } = matchPair({ alice: true, bob: false });
    alice.close();
    expect(bob.last('partner-reconnecting')).toMatchObject({ matchId });
    expect(d.getHelloState('alice')).toEqual({ kind: 'resumable', matchId, role: 'offerer' });
    expect(d.getHelloState('bob')).toEqual({ kind: 'idle' });

    const back = connect('alice');
    back.send({ type: 'resume', matchId, peerAlive: false });
    const resumed = back.last('match-resumed');
    const partner = bob.last('partner-resumed');
    expect(resumed).toMatchObject({ matchId, gen: 2, role: 'offerer', privacyMode: true, renegotiate: 'fresh' });
    expect(partner).toMatchObject({ matchId, gen: 2, renegotiate: 'fresh' });
    expect(resumed?.iceConfig).not.toEqual(alice.last('matched')?.iceConfig);
    expect(partner?.iceConfig).not.toEqual(bob.last('matched')?.iceConfig);
    expect(partner?.iceConfig).not.toEqual(resumed?.iceConfig);
  });

  it('ends a Privacy_Mode resume with relay-unavailable instead of falling back', () => {
    const { matchPair, connect, setRelay, matchmaker } = setup();
    const { alice, bob, matchId } = matchPair({ alice: true, bob: false });
    alice.close();
    setRelay(false);
    const back = connect('alice');
    back.send({ type: 'resume', matchId, peerAlive: true });
    expect(back.types()).toEqual(['error', 'match-ended']);
    expect(back.sent[0]).toMatchObject({ code: 'relay-unavailable' });
    expect(back.last('match-ended')).toMatchObject({ matchId, reason: 'connect-failed' });
    expect(bob.types()).not.toContain('partner-resumed');
    expect(bob.last('match-ended')).toMatchObject({ matchId, reason: 'connect-failed' });
    expect(matchmaker.currentMatch('alice')).toBeUndefined();
  });

  it('puts the Match into grace when a newer socket replaces the current one', () => {
    const { matchPair, connect, d } = setup();
    const { bob, matchId } = matchPair();
    connect('alice');
    expect(bob.last('partner-reconnecting')).toMatchObject({ matchId });
    expect(d.getHelloState('alice')).toMatchObject({ kind: 'resumable', matchId });
  });

  it('sends negotiation to both on an accepted restart and request-rejected otherwise', () => {
    const { matchPair } = setup();
    const { alice, bob, matchId } = matchPair();
    bob.send({ type: 'restart-ice', matchId, gen: 1 });
    expect(bob.last('error')).toMatchObject({ code: 'request-rejected' });
    alice.send({ type: 'restart-ice', matchId, gen: 1 });
    expect(alice.last('negotiation')).toMatchObject({ matchId, gen: 2, reason: 'ice-restart' });
    expect(bob.last('negotiation')).toMatchObject({ matchId, gen: 2 });
  });

  it('ends the Match for both on connect-failed', () => {
    const { matchPair } = setup();
    const { alice, bob, matchId } = matchPair();
    bob.send({ type: 'connect-failed', matchId, gen: 1, reason: 'timeout' });
    expect(alice.last('match-ended')).toMatchObject({ reason: 'connect-failed' });
    expect(bob.last('match-ended')).toMatchObject({ reason: 'connect-failed' });
  });
});

describe('signaling dispatcher: next, stop and tick', () => {
  it('ignores a Next for an earlier Match', () => {
    const { matchPair, matchmaker } = setup();
    const { alice, matchId } = matchPair();
    alice.send({ type: 'next', matchId: 'match-id-other-000000001' });
    expect(matchmaker.currentMatch('alice')?.matchId).toBe(matchId);
  });

  it('Next requeues both and the tick re-pairs them after the cooldown', () => {
    const { matchPair, d, timers, advance } = setup();
    const { alice, bob, matchId } = matchPair();
    alice.send({ type: 'next', matchId });
    expect(alice.last('match-ended')).toMatchObject({ reason: 'next' });
    expect(bob.last('partner-left')).toMatchObject({ matchId });
    d.start();
    d.start();
    expect(timers.count()).toBe(1);
    advance(REMATCH_COOLDOWN_MS);
    timers.fire();
    const rematch = alice.last('matched');
    expect(rematch?.matchId).not.toBe(matchId);
    expect(bob.last('matched')?.matchId).toBe(rematch?.matchId);
    d.stop();
    expect(timers.count()).toBe(0);
  });

  it('Stop ends the Match, partner-left goes to the partner', () => {
    const { matchPair, matchmaker } = setup();
    const { alice, bob, matchId } = matchPair();
    bob.send({ type: 'stop' });
    expect(bob.last('match-ended')).toMatchObject({ matchId, reason: 'stop' });
    expect(alice.last('partner-left')).toMatchObject({ matchId });
    expect(matchmaker.stateOf('bob').kind).toBe('idle');
    expect(matchmaker.stateOf('alice').kind).toBe('searching');
  });

  it('drops commands for a Tester without an open socket and logs ids only', () => {
    const { matchPair, d, timers, advance, logs } = setup();
    const { alice, bob, matchId } = matchPair();
    alice.send({ type: 'offer', matchId, gen: 1, sdp: SDP });
    alice.close();
    d.start();
    advance(RECONNECT_GRACE_MS);
    timers.fire();
    expect(bob.last('partner-left')).toMatchObject({ matchId });
    const dropped = logs.map((line) => JSON.parse(line)).find((r) => r.event === 'ws.command-dropped');
    expect(dropped).toMatchObject({ testerId: 'alice', code: 'match-ended' });
    const all = logs.join('\n');
    for (const secret of ['v=0', 'candidate:', '192.0.2.10', '@example.com', 'cred', 'opaque']) {
      expect(all).not.toContain(secret);
    }
  });
});

describe('signaling dispatcher: lease release', () => {
  it('drops messages of a released lease', () => {
    const { connect, matchmaker, d } = setup();
    const alice = connect('alice');
    const lease: ConnectionLease = alice.lease;
    alice.close();
    d.dispatch(lease, { v: 1, type: 'join', privacyMode: false });
    expect(matchmaker.stateOf('alice').kind).toBe('idle');
  });
});
