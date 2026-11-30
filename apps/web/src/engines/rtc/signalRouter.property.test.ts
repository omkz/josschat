// Feature: m2-random-video-chat, Property 4: Client applies only Current_Match signals
/**
 * **Validates: Requirements 8.4, 8.8, 8.9**
 *
 * Part 1 drives `createSignalRouter` with random interleavings of offer/answer/ice messages
 * tagged with old, current and future Match_IDs and generations, mixed with `setCurrent`
 * changes (new match, new generation, `null`), `markRemoteDescriptionSet` (current or stale
 * target) and `drain`. An independent model checks every `accept` result, and each drained
 * candidate is checked against the target that was current when it was buffered and when
 * it was drained.
 *
 * Part 2 drives `createPeerSession` with a mock RTCPeerConnection whose async steps stay
 * pending until the test resolves or rejects them in random order. Every SDP and candidate
 * carries its Match_ID and generation in its content, and every description/candidate the
 * session hands to the mock must carry the session's generation at the moment of the call.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ICE_BUFFER_MAX, PROTOCOL_VERSION } from '@josschat/shared';
import type { ClientMessage } from '@josschat/shared';
import {
  createPeerSession,
  type PeerConnectionConstructor,
  type PeerConnectionLike,
} from './peerConnection';
import { createSignalRouter, type InboundSignal, type SignalTarget } from './signalRouter';

type IceSignal = Extract<InboundSignal, { type: 'ice' }>;

const MATCH_IDS = ['match-a', 'match-b', 'match-c'] as const;
const MAX_GEN = 4;

const labelOf = (matchId: string, gen: number): string => `${matchId}#${gen}`;

const parseLabel = (text: string): { matchId: string; gen: number } => {
  const m = /([a-z-]+)#(\d+)/.exec(text);
  if (m === null) throw new Error(`unlabelled value: ${text}`);
  return { matchId: m[1]!, gen: Number(m[2]) };
};

let serial = 0;
function makeSignal(kind: 'offer' | 'answer' | 'ice', matchId: string, gen: number): InboundSignal {
  serial += 1;
  const label = `${labelOf(matchId, gen)}@${serial}`;
  if (kind === 'ice') {
    return {
      v: PROTOCOL_VERSION,
      type: 'ice',
      matchId,
      gen,
      candidate: { candidate: `candidate:${serial} 1 udp 1 10.0.0.1 9 typ host ${label}`, sdpMid: '0' },
    };
  }
  return { v: PROTOCOL_VERSION, type: kind, matchId, gen, sdp: `v=0 ${label}` };
}

const targetArb: fc.Arbitrary<SignalTarget> = fc.record({
  matchId: fc.constantFrom(...MATCH_IDS),
  gen: fc.integer({ min: 1, max: MAX_GEN }),
});

const signalArb = fc.record({
  kind: fc.constantFrom('offer' as const, 'answer' as const, 'ice' as const, 'ice' as const),
  matchId: fc.constantFrom(...MATCH_IDS),
  gen: fc.integer({ min: 1, max: MAX_GEN }),
});

// ---------------------------------------------------------------------------
// Part 1: signal router
// ---------------------------------------------------------------------------

type RouterCommand =
  | { readonly op: 'setCurrent'; readonly target: SignalTarget | null }
  | { readonly op: 'accept'; readonly kind: 'offer' | 'answer' | 'ice'; readonly matchId: string; readonly gen: number }
  | { readonly op: 'mark'; readonly target: SignalTarget | undefined }
  | { readonly op: 'drain' };

const routerCommandArb: fc.Arbitrary<RouterCommand> = fc.oneof(
  { weight: 2, arbitrary: fc.option(targetArb, { nil: null, freq: 4 }).map((target) => ({ op: 'setCurrent' as const, target })) },
  { weight: 8, arbitrary: signalArb.map((s) => ({ op: 'accept' as const, ...s })) },
  { weight: 2, arbitrary: fc.option(targetArb, { nil: undefined }).map((target) => ({ op: 'mark' as const, target })) },
  { weight: 2, arbitrary: fc.constant({ op: 'drain' as const }) },
);

const same = (a: SignalTarget | null | undefined, b: SignalTarget | null | undefined): boolean =>
  a != null && b != null && a.matchId === b.matchId && a.gen === b.gen;

describe('Property 4: Client applies only Current_Match signals', () => {
  it('signal router applies or buffers only Current_Match signals and never drains a previous target', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(2, 5, ICE_BUFFER_MAX),
        fc.array(routerCommandArb, { minLength: 1, maxLength: 80 }),
        (bufferMax, commands) => {
          const router = createSignalRouter(bufferMax);
          // Independent model.
          let current: SignalTarget | null = null;
          let remoteSet = false;
          let buffered: { msg: IceSignal; target: SignalTarget }[] = [];

          for (const cmd of commands) {
            switch (cmd.op) {
              case 'setCurrent': {
                if (!(same(current, cmd.target) || (current === null && cmd.target === null))) {
                  current = cmd.target;
                  remoteSet = false;
                  buffered = [];
                }
                router.setCurrent(cmd.target);
                break;
              }
              case 'accept': {
                const msg = makeSignal(cmd.kind, cmd.matchId, cmd.gen);
                const result = router.accept(msg);
                const isCurrent = same(msg, current);
                if (!isCurrent) {
                  expect(result).toEqual({ action: 'discard' });
                } else if (msg.type !== 'ice' || remoteSet) {
                  expect(result).toEqual({ action: 'apply' });
                } else if (buffered.length >= bufferMax) {
                  expect(result).toEqual({ action: 'discard' });
                } else {
                  expect(result).toEqual({ action: 'buffer' });
                  buffered.push({ msg, target: current! });
                }
                // Whatever is applied or buffered matches the target at acceptance time.
                if (result.action !== 'discard') expect(same(msg, current)).toBe(true);
                break;
              }
              case 'mark': {
                router.markRemoteDescriptionSet(cmd.target);
                if (current !== null && (cmd.target === undefined || same(cmd.target, current))) remoteSet = true;
                break;
              }
              case 'drain': {
                const out = router.drain();
                if (!remoteSet) {
                  expect(out).toEqual([]);
                  break;
                }
                expect(out).toEqual(buffered.map((b) => b.msg));
                for (const [i, candidate] of out.entries()) {
                  expect(same(candidate, current)).toBe(true);
                  expect(same(buffered[i]!.target, current)).toBe(true);
                }
                buffered = [];
                break;
              }
            }
            expect(router.getCurrent()).toEqual(current);
            expect(router.isRemoteDescriptionSet()).toBe(remoteSet);
            expect(router.bufferedCount()).toBe(buffered.length);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  // -------------------------------------------------------------------------
  // Part 2: peer session with delayed async resolution
  // -------------------------------------------------------------------------

  interface Pending {
    readonly resolve: () => void;
    readonly reject: () => void;
  }

  type PeerCommand =
    | { readonly op: 'signal'; readonly kind: 'offer' | 'answer' | 'ice'; readonly matchId: string; readonly gen: number }
    | { readonly op: 'restart'; readonly bump: number }
    | { readonly op: 'settle'; readonly pick: number; readonly ok: boolean }
    | { readonly op: 'close' };

  const peerCommandArb: fc.Arbitrary<PeerCommand> = fc.oneof(
    { weight: 8, arbitrary: signalArb.map((s) => ({ op: 'signal' as const, ...s })) },
    { weight: 2, arbitrary: fc.integer({ min: 1, max: 2 }).map((bump) => ({ op: 'restart' as const, bump })) },
    {
      weight: 8,
      arbitrary: fc.record({ pick: fc.nat(), ok: fc.boolean() }).map((s) => ({ op: 'settle' as const, ...s })),
    },
    { weight: 1, arbitrary: fc.constant({ op: 'close' as const }) },
  );

  const flushMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('peer session hands the connection only descriptions and candidates of its current generation', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('offerer' as const, 'answerer' as const),
        fc.constantFrom(...MATCH_IDS),
        fc.integer({ min: 1, max: 2 }),
        fc.array(peerCommandArb, { minLength: 1, maxLength: 60 }),
        async (role, matchId, startGen, commands) => {
          const pending: Pending[] = [];
          const violations: string[] = [];
          const sent: ClientMessage[] = [];
          // Assigned once the session exists; mock calls before that cannot carry signals.
          let sessionGen = (): number => startGen;
          let sessionClosed = false;

          const hold = <T>(value: () => T): Promise<T> =>
            new Promise<T>((resolve, reject) => {
              pending.push({ resolve: () => resolve(value()), reject: () => reject(new Error('mock rejection')) });
            });

          const checkLabel = (what: string, text: string | undefined): void => {
            const label = parseLabel(text ?? '');
            if (sessionClosed) violations.push(`${what} after close: ${text}`);
            else if (label.matchId !== matchId || label.gen !== sessionGen()) {
              violations.push(`${what} ${text} applied at ${labelOf(matchId, sessionGen())}`);
            }
          };

          class MockPeerConnection implements PeerConnectionLike {
            iceConnectionState: RTCIceConnectionState = 'new';
            localDescription: { sdp: string } | null = null;
            onicecandidate: PeerConnectionLike['onicecandidate'] = null;
            oniceconnectionstatechange: PeerConnectionLike['oniceconnectionstatechange'] = null;
            ontrack: PeerConnectionLike['ontrack'] = null;
            addTransceiver() {
              return { sender: {} as RTCRtpSender };
            }
            getTransceivers() {
              return [];
            }
            createOffer() {
              return hold(() => ({ type: 'offer' as const, sdp: 'local-offer' }));
            }
            createAnswer() {
              return hold(() => ({ type: 'answer' as const, sdp: 'local-answer' }));
            }
            setLocalDescription(description: RTCSessionDescriptionInit) {
              return hold(() => {
                this.localDescription = { sdp: description.sdp ?? '' };
              });
            }
            setRemoteDescription(description: RTCSessionDescriptionInit) {
              checkLabel('remote description', description.sdp);
              return hold(() => undefined);
            }
            addIceCandidate(candidate: RTCIceCandidateInit) {
              checkLabel('candidate', candidate.candidate);
              return hold(() => undefined);
            }
            setConfiguration() {}
            close() {}
          }

          const router = createSignalRouter();
          const session = createPeerSession({
            matchId,
            gen: startGen,
            role,
            iceConfig: { iceServers: [] },
            privacyMode: false,
            videoTrack: null,
            micTrack: null,
            router,
            send: (message) => {
              sent.push(message);
              if ((message.type === 'offer' || message.type === 'answer') && message.gen !== session.gen) {
                violations.push(`${message.type} sent for gen ${message.gen} at gen ${session.gen}`);
              }
            },
            RTCPeerConnection: MockPeerConnection as unknown as PeerConnectionConstructor,
            timers: { setTimeout: () => 0, clearTimeout: () => {} },
          });
          sessionGen = () => session.gen;

          const tasks: Promise<void>[] = [];
          tasks.push(session.start());

          for (const cmd of commands) {
            switch (cmd.op) {
              case 'signal':
                tasks.push(session.handleSignal(makeSignal(cmd.kind, cmd.matchId, cmd.gen)));
                break;
              case 'restart':
                tasks.push(
                  session.restartIce({
                    matchId,
                    gen: session.gen + cmd.bump,
                    iceConfig: { iceServers: [] },
                    reason: 'resume',
                  }),
                );
                break;
              case 'settle': {
                if (pending.length === 0) break;
                const [p] = pending.splice(cmd.pick % pending.length, 1);
                if (cmd.ok) p!.resolve();
                else p!.reject();
                break;
              }
              case 'close':
                session.close();
                sessionClosed = true;
                break;
            }
            await flushMicrotasks();
          }

          // Let every outstanding step finish.
          while (pending.length > 0) {
            pending.shift()!.resolve();
            await flushMicrotasks();
          }
          await Promise.all(tasks);

          expect(violations).toEqual([]);
          // The router never holds candidates of a target other than its current one.
          const current = router.getCurrent();
          if (current !== null) expect(same(current, { matchId, gen: session.gen })).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });
});
