// Feature: m2-random-video-chat, Property 6: Server forwards signals only within the sender's Current_Match
/**
 * For any SDP or ICE message and any sequence of prior resume and ICE-restart
 * operations, the API_Server forwards the message to exactly the partner of the
 * sender's Current_Match when the message Match_ID and generation are current, and
 * forwards nothing when the Match_ID or generation is stale, the sender is outside the
 * match, or the socket is not the sender's current connection.
 *
 * Part 1 checks `decideForward` against an independent oracle over generated
 * sender/match/socket states. Part 2 drives a real Matchmaker through random
 * operations, tracks every (Match_ID, generation) binding each Tester was ever told
 * about from the emitted commands, and checks that `forwardingViewOf` + `decideForward`
 * never forwards a message bound to an ended Match or an older generation, never to
 * anyone but the current partner, and never beyond the per-Match ICE cap.
 *
 * **Validates: Requirements 8.2, 8.3, 8.9, 5.12**
 */
import { ICE_BUFFER_MAX, MAX_NEGOTIATION_GENERATION, RECONNECT_GRACE_MS } from '@josschat/shared';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Matchmaker, type ForwardingView, type MatchmakerCommand } from '../matchmaking/matchmaker';
import { decideForward, type SignalType } from './forwarding';

const TIMEOUT_MS = 120_000;
const signalTypeArb: fc.Arbitrary<SignalType> = fc.constantFrom('offer', 'answer', 'ice');

// ------------------------------------------------------------ Part 1: pure guard

type MatchIdRef = 'current' | 'old' | 'unknown';
type GenRef = 'current' | 'older' | 'newer';

const pureCaseArb = fc.record({
  hasMatch: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
  matchIdRef: fc.oneof(
    { weight: 4, arbitrary: fc.constant<MatchIdRef>('current') },
    { weight: 1, arbitrary: fc.constant<MatchIdRef>('old') },
    { weight: 1, arbitrary: fc.constant<MatchIdRef>('unknown') },
  ),
  genRef: fc.oneof(
    { weight: 4, arbitrary: fc.constant<GenRef>('current') },
    { weight: 1, arbitrary: fc.constant<GenRef>('older') },
    { weight: 1, arbitrary: fc.constant<GenRef>('newer') },
  ),
  currentGen: fc.integer({ min: 0, max: MAX_NEGOTIATION_GENERATION }),
  genOffset: fc.integer({ min: 1, max: 5 }),
  type: signalTypeArb,
  role: fc.constantFrom('offerer' as const, 'answerer' as const),
  senderSocketCurrent: fc.oneof(
    { weight: 5, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  senderAway: fc.oneof({ weight: 5, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  partnerAway: fc.oneof({ weight: 5, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
  partnerSocketOpen: fc.oneof(
    { weight: 5, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  iceForwarded: fc.oneof(
    fc.integer({ min: 0, max: ICE_BUFFER_MAX + 10 }),
    fc.constantFrom(ICE_BUFFER_MAX - 1, ICE_BUFFER_MAX, ICE_BUFFER_MAX + 1),
  ),
});

describe('Property 6 (pure): decideForward', () => {
  it(
    'forwards iff every condition holds, only to the partner, never beyond the ICE cap',
    () => {
      fc.assert(
        fc.property(pureCaseArb, (c) => {
          const currentMatchId = 'match-current-000001';
          const view: ForwardingView | null = c.hasMatch
            ? {
                matchId: currentMatchId,
                gen: c.currentGen,
                role: c.role,
                partnerId: 'partner',
                senderAway: c.senderAway,
                partnerAway: c.partnerAway,
                iceForwarded: c.iceForwarded,
              }
            : null;
          const matchId =
            c.matchIdRef === 'current'
              ? currentMatchId
              : c.matchIdRef === 'old'
                ? 'match-old-000000001'
                : 'match-unknown-000001';
          const gen =
            c.genRef === 'current'
              ? c.currentGen
              : c.genRef === 'older'
                ? c.currentGen - c.genOffset
                : c.currentGen + c.genOffset;

          const decision = decideForward({
            senderId: 'sender',
            message: { type: c.type, matchId, gen },
            senderSocketCurrent: c.senderSocketCurrent,
            match: view,
            partnerSocketOpen: c.partnerSocketOpen,
          });

          const roleOk =
            c.type === 'ice' ||
            (c.type === 'offer' && c.role === 'offerer') ||
            (c.type === 'answer' && c.role === 'answerer');
          const expected =
            c.senderSocketCurrent &&
            c.hasMatch &&
            c.matchIdRef === 'current' &&
            c.genRef === 'current' &&
            !c.senderAway &&
            !c.partnerAway &&
            c.partnerSocketOpen &&
            roleOk &&
            (c.type !== 'ice' || c.iceForwarded < ICE_BUFFER_MAX);

          expect(decision.forward).toBe(expected);
          if (decision.forward) {
            expect(decision.to).toBe('partner');
          }
        }),
        { numRuns: 1_000 },
      );
    },
    TIMEOUT_MS,
  );
});

// ------------------------------------------------- Part 2: real Matchmaker state

const TESTERS = ['u1', 'u2', 'u3', 'u4'] as const;
type TesterId = (typeof TESTERS)[number];
const testerArb = fc.constantFrom(...TESTERS);

/** Which binding a signal names: the latest the sender was told about, an older one, or an unknown one. */
type BindingRef = 'latest' | 'older' | 'unknown';

type Op =
  | { kind: 'join'; t: TesterId }
  | { kind: 'next'; t: TesterId }
  | { kind: 'stop'; t: TesterId }
  | { kind: 'disconnect'; t: TesterId }
  | { kind: 'resume'; t: TesterId; peerAlive: boolean }
  | { kind: 'restartIce'; t: TesterId }
  | { kind: 'advance'; ms: number }
  | {
      kind: 'signal';
      t: TesterId;
      type: SignalType;
      ref: BindingRef;
      pick: number;
      senderSocketCurrent: boolean;
      partnerSocketOpen: boolean;
    };

const signalArb = fc.record({
  kind: fc.constant('signal' as const),
  t: testerArb,
  type: signalTypeArb,
  ref: fc.oneof(
    { weight: 6, arbitrary: fc.constant<BindingRef>('latest') },
    { weight: 3, arbitrary: fc.constant<BindingRef>('older') },
    { weight: 1, arbitrary: fc.constant<BindingRef>('unknown') },
  ),
  pick: fc.nat(),
  senderSocketCurrent: fc.oneof(
    { weight: 6, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  partnerSocketOpen: fc.oneof({ weight: 6, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }),
});

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('join' as const), t: testerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('next' as const), t: testerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('stop' as const), t: testerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('disconnect' as const), t: testerArb }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('resume' as const), t: testerArb, peerAlive: fc.boolean() }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('restartIce' as const), t: testerArb }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('advance' as const),
      ms: fc.constantFrom(0, 1_000, RECONNECT_GRACE_MS, 20_000),
    }),
  },
  { weight: 8, arbitrary: signalArb },
);

/** Operation sequences; an ICE burst group lets a Match reach the ICE cap. */
const opsArb: fc.Arbitrary<Op[]> = fc
  .array(
    fc.oneof(
      { weight: 12, arbitrary: opArb.map((op) => [op]) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(testerArb, fc.integer({ min: ICE_BUFFER_MAX - 5, max: ICE_BUFFER_MAX + 10 }))
          .map(([t, n]): Op[] =>
            Array.from({ length: n }, () => ({
              kind: 'signal' as const,
              t,
              type: 'ice' as const,
              ref: 'latest' as const,
              pick: 0,
              senderSocketCurrent: true,
              partnerSocketOpen: true,
            })),
          ),
      },
    ),
    { minLength: 1, maxLength: 80 },
  )
  .map((groups) => groups.flat());

interface Binding {
  readonly matchId: string;
  readonly gen: number;
}

/** A Tester's Current_Match as derived only from emitted commands. */
interface ModelMatch {
  readonly matchId: string;
  gen: number;
  readonly partnerId: string;
}

function runScenario(ops: readonly Op[]): { forwarded: number } {
  let now = 1_000;
  let matchCounter = 0;
  const mm = new Matchmaker({
    clock: () => now,
    random: () => 0,
    isBlocked: () => false,
    createMatchId: () => `match-${String(++matchCounter).padStart(12, '0')}`,
  });

  const current = new Map<string, ModelMatch>();
  /** Every binding each Tester was told about, in order. */
  const seen = new Map<string, Binding[]>(TESTERS.map((t) => [t, []]));
  /** ICE forwarded per `sender|matchId`, counted independently of the Matchmaker. */
  const iceCount = new Map<string, number>();
  let forwarded = 0;

  const remember = (testerId: string, matchId: string, gen: number): void => {
    seen.get(testerId)?.push({ matchId, gen });
  };

  const apply = (commands: readonly MatchmakerCommand[]): void => {
    for (const cmd of commands) {
      switch (cmd.type) {
        case 'matched': {
          const partner = commands.find(
            (c) => c.type === 'matched' && c.matchId === cmd.matchId && c.testerId !== cmd.testerId,
          );
          expect(partner).toBeDefined();
          current.set(cmd.testerId, { matchId: cmd.matchId, gen: cmd.gen, partnerId: partner!.testerId });
          remember(cmd.testerId, cmd.matchId, cmd.gen);
          break;
        }
        case 'negotiation':
        case 'match-resumed':
        case 'partner-resumed': {
          const m = current.get(cmd.testerId);
          if (m && m.matchId === cmd.matchId) m.gen = cmd.gen;
          remember(cmd.testerId, cmd.matchId, cmd.gen);
          break;
        }
        case 'match-ended':
        case 'partner-left': {
          const m = current.get(cmd.testerId);
          if (m && m.matchId === cmd.matchId) current.delete(cmd.testerId);
          break;
        }
        default:
          break;
      }
    }
  };

  for (const op of ops) {
    switch (op.kind) {
      case 'join':
        apply(mm.join(op.t, false));
        break;
      case 'next':
        apply(mm.next(op.t));
        break;
      case 'stop':
        apply(mm.stop(op.t));
        break;
      case 'disconnect':
        apply(mm.disconnect(op.t));
        break;
      case 'resume': {
        const m = current.get(op.t);
        if (m) apply(mm.resume(op.t, m.matchId, op.peerAlive));
        break;
      }
      case 'restartIce': {
        const m = current.get(op.t);
        if (m) apply(mm.restartIce(op.t, m.matchId, m.gen));
        break;
      }
      case 'advance':
        now += op.ms;
        apply(mm.tick(now));
        break;
      case 'signal': {
        const history = seen.get(op.t)!;
        let binding: Binding;
        if (op.ref === 'unknown' || history.length === 0) {
          binding = { matchId: 'match-unknown-0000', gen: op.pick % (MAX_NEGOTIATION_GENERATION + 1) };
        } else if (op.ref === 'latest') {
          binding = history[history.length - 1]!;
        } else {
          binding = history[op.pick % history.length]!;
        }

        const view = mm.forwardingViewOf(op.t);
        const decision = decideForward({
          senderId: op.t,
          message: { type: op.type, matchId: binding.matchId, gen: binding.gen },
          senderSocketCurrent: op.senderSocketCurrent,
          match: view,
          partnerSocketOpen: op.partnerSocketOpen,
        });

        if (decision.forward) {
          forwarded += 1;
          const m = current.get(op.t);
          // Bound to the sender's Current_Match and its current generation (R8.2, R8.3, R8.9).
          expect(m).toBeDefined();
          expect(binding.matchId).toBe(m!.matchId);
          expect(binding.gen).toBe(m!.gen);
          // Only from the current socket, only to the current partner, who shares the Match.
          expect(op.senderSocketCurrent).toBe(true);
          expect(op.partnerSocketOpen).toBe(true);
          expect(decision.to).toBe(m!.partnerId);
          expect(current.get(decision.to)?.matchId).toBe(m!.matchId);
          if (op.type === 'ice') {
            const key = `${op.t}|${binding.matchId}`;
            const count = (iceCount.get(key) ?? 0) + 1;
            // Never beyond the per-Match ICE cap (R8.7, R5.12 path).
            expect(count).toBeLessThanOrEqual(ICE_BUFFER_MAX);
            iceCount.set(key, count);
            mm.recordIceForwarded(op.t, binding.matchId);
          }
        } else if (
          op.senderSocketCurrent &&
          op.partnerSocketOpen &&
          op.type === 'ice' &&
          view !== null &&
          !view.senderAway &&
          !view.partnerAway &&
          binding.matchId === current.get(op.t)?.matchId &&
          binding.gen === current.get(op.t)?.gen
        ) {
          // A current, well-formed ICE candidate is discarded only at the cap.
          expect(iceCount.get(`${op.t}|${binding.matchId}`) ?? 0).toBe(ICE_BUFFER_MAX);
        }
        break;
      }
    }
  }
  return { forwarded };
}

describe('Property 6 (Matchmaker-driven): forwardingViewOf + decideForward', () => {
  it(
    'never forwards a message bound to an ended Match or an older generation, or beyond the ICE cap',
    () => {
      let totalForwarded = 0;
      fc.assert(
        fc.property(opsArb, (ops) => {
          totalForwarded += runScenario(ops).forwarded;
        }),
        { numRuns: 300 },
      );
      // Guard against a vacuous run where nothing is ever forwarded.
      expect(totalForwarded).toBeGreaterThan(0);
    },
    TIMEOUT_MS,
  );
});
