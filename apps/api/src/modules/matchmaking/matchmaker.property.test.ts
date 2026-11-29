// Feature: m2-random-video-chat, Property 3: Matchmaker single-slot and block/cooldown invariants
/**
 * For any sequence of join, cancel, next, stop, block, disconnect, resume, restartIce,
 * peerConnected, connectFailed and clock-advance+tick operations over a small set of
 * Testers, after each operation:
 * - every Tester is in at most one of the Tester_Queue and one Current_Match (R6.4);
 * - no Match pairs a blocked pair (R6.3);
 * - no pair is matched while its Rematch_Cooldown (started by Next) is active (R6.10);
 * - no Negotiation_Generation exceeds MAX_NEGOTIATION_GENERATION and a Match's
 *   generation never decreases.
 *
 * Matches, Rematch_Cooldowns and generations are tracked from the emitted commands,
 * independently of the Matchmaker's internal state, and then cross-checked against it.
 *
 * **Validates: Requirements 6.3, 6.4, 6.9, 6.10**
 */
import { MAX_NEGOTIATION_GENERATION, REMATCH_COOLDOWN_MS } from '@josschat/shared';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Matchmaker, type MatchmakerCommand } from './matchmaker';
import { pairKey } from './pairKey';

const TESTERS = ['u1', 'u2', 'u3', 'u4'] as const;
type TesterId = (typeof TESTERS)[number];

/** Which Match_ID a Match-bound request names, relative to the requester's view. */
type MatchRef = 'current' | 'previous' | 'unknown';

type Op =
  | { kind: 'join'; t: TesterId; privacy: boolean }
  | { kind: 'cancel'; t: TesterId }
  | { kind: 'next'; t: TesterId }
  | { kind: 'stop'; t: TesterId }
  | { kind: 'block'; t: TesterId; other: TesterId }
  | { kind: 'disconnect'; t: TesterId }
  | { kind: 'resume'; t: TesterId; ref: MatchRef; peerAlive: boolean }
  /** `fromOfferer`: sent by the Offerer of `t`'s Current_Match (as announced), if any. */
  | { kind: 'restartIce'; t: TesterId; ref: MatchRef; genDelta: number; fromOfferer: boolean }
  | { kind: 'peerConnected'; t: TesterId; ref: MatchRef; genDelta: number }
  | { kind: 'connectFailed'; t: TesterId; ref: MatchRef; genDelta: number }
  | { kind: 'advance'; ms: number };

const testerArb = fc.constantFrom(...TESTERS);
const refArb: fc.Arbitrary<MatchRef> = fc.oneof(
  { weight: 6, arbitrary: fc.constant('current' as const) },
  { weight: 1, arbitrary: fc.constant('previous' as const) },
  { weight: 1, arbitrary: fc.constant('unknown' as const) },
);
const genDeltaArb = fc.oneof(
  { weight: 6, arbitrary: fc.constant(0) },
  { weight: 1, arbitrary: fc.constantFrom(-1, 1) },
);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('join' as const), t: testerArb, privacy: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('cancel' as const), t: testerArb }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('next' as const), t: testerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('stop' as const), t: testerArb }) },
  {
    weight: 1,
    arbitrary: fc
      .tuple(testerArb, testerArb)
      .filter(([t, other]) => t !== other)
      .map(([t, other]) => ({ kind: 'block' as const, t, other })),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('disconnect' as const), t: testerArb }) },
  {
    weight: 2,
    arbitrary: fc.record({ kind: fc.constant('resume' as const), t: testerArb, ref: refArb, peerAlive: fc.boolean() }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('restartIce' as const),
      t: testerArb,
      ref: refArb,
      genDelta: genDeltaArb,
      fromOfferer: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('peerConnected' as const),
      t: testerArb,
      ref: refArb,
      genDelta: genDeltaArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('connectFailed' as const),
      t: testerArb,
      ref: refArb,
      genDelta: genDeltaArb,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('advance' as const),
      ms: fc.constantFrom(0, 1, 1_000, REMATCH_COOLDOWN_MS - 1, REMATCH_COOLDOWN_MS, 10_000, 20_000),
    }),
  },
);

/**
 * Operation sequences. A run of identical Offerer ICE restarts is generated as a group
 * so a Match can reach MAX_NEGOTIATION_GENERATION before another operation ends it.
 */
const opsArb: fc.Arbitrary<Op[]> = fc
  .array(
    fc.oneof(
      { weight: 9, arbitrary: opArb.map((op) => [op]) },
      {
        weight: 1,
        arbitrary: fc
          .tuple(testerArb, fc.integer({ min: 2, max: MAX_NEGOTIATION_GENERATION + 1 }))
          .map(([t, n]): Op[] =>
            Array.from({ length: n }, () => ({
              kind: 'restartIce' as const,
              t,
              ref: 'current' as const,
              genDelta: 0,
              fromOfferer: true,
            })),
          ),
      },
    ),
    { minLength: 1, maxLength: 100, size: 'max' },
  )
  .map((groups) => groups.flat());

/** Deterministic [0, 1) source (mulberry32) so failing runs replay exactly. */
function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = s;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Where a Tester is, as derived only from emitted commands and the operations sent. */
type Location = { kind: 'idle' } | { kind: 'searching' } | { kind: 'matched'; matchId: string; gen: number };

function runScenario(ops: readonly Op[], seed: number): void {
  let now = 1_000;
  let matchCounter = 0;
  const blocked = new Set<string>();
  const mm = new Matchmaker({
    clock: () => now,
    random: seededRandom(seed),
    isBlocked: (key) => blocked.has(key),
    createMatchId: () => `match-${String(++matchCounter).padStart(12, '0')}`,
  });

  // Independent model, fed by commands.
  const location = new Map<string, Location>(TESTERS.map((t) => [t, { kind: 'idle' }]));
  const previousMatchId = new Map<string, string>();
  const pairOfMatch = new Map<string, readonly [string, string]>();
  const offererOfMatch = new Map<string, TesterId>();
  const lastGenOfMatch = new Map<string, number>();
  const cooldownUntil = new Map<string, number>();

  const fail = (message: string): never => {
    throw new Error(message);
  };

  const observeGen = (matchId: string, gen: number): void => {
    if (gen > MAX_NEGOTIATION_GENERATION) fail(`gen ${gen} of ${matchId} exceeds the cap`);
    const last = lastGenOfMatch.get(matchId);
    if (last !== undefined && gen < last) fail(`gen of ${matchId} went from ${last} to ${gen}`);
    lastGenOfMatch.set(matchId, gen);
  };

  const leaveMatch = (testerId: string, matchId: string): void => {
    const loc = location.get(testerId);
    if (loc?.kind === 'matched' && loc.matchId === matchId) {
      previousMatchId.set(testerId, matchId);
      location.set(testerId, { kind: 'idle' });
    }
  };

  const apply = (commands: readonly MatchmakerCommand[]): void => {
    const matchedBy = new Map<string, string[]>();
    for (const c of commands) {
      switch (c.type) {
        case 'searching': {
          const loc = location.get(c.testerId);
          if (loc?.kind !== 'idle') fail(`searching sent to ${c.testerId} while ${loc?.kind}`);
          location.set(c.testerId, { kind: 'searching' });
          break;
        }
        case 'matched': {
          const loc = location.get(c.testerId);
          if (loc?.kind !== 'searching') fail(`matched sent to ${c.testerId} while ${loc?.kind}`);
          observeGen(c.matchId, c.gen);
          location.set(c.testerId, { kind: 'matched', matchId: c.matchId, gen: c.gen });
          if (c.role === 'offerer') offererOfMatch.set(c.matchId, c.testerId as TesterId);
          const ids = matchedBy.get(c.matchId) ?? [];
          ids.push(c.testerId);
          matchedBy.set(c.matchId, ids);
          break;
        }
        case 'match-ended': {
          const pair = pairOfMatch.get(c.matchId);
          if (c.reason === 'next' && pair) {
            cooldownUntil.set(pairKey(pair[0], pair[1]), now + REMATCH_COOLDOWN_MS);
          }
          leaveMatch(c.testerId, c.matchId);
          break;
        }
        case 'partner-left':
          leaveMatch(c.testerId, c.matchId);
          break;
        case 'match-resumed':
        case 'partner-resumed':
        case 'negotiation': {
          observeGen(c.matchId, c.gen);
          const loc = location.get(c.testerId);
          if (loc?.kind !== 'matched' || loc.matchId !== c.matchId) {
            fail(`${c.type} for ${c.matchId} sent to ${c.testerId} outside that match`);
          }
          location.set(c.testerId, { kind: 'matched', matchId: c.matchId, gen: c.gen });
          break;
        }
        case 'partner-reconnecting':
        case 'rejected':
          break;
      }
    }
    // Every new Match is announced to exactly two distinct Testers, never a blocked or
    // cooling-down pair.
    for (const [matchId, ids] of matchedBy) {
      if (ids.length !== 2 || ids[0] === ids[1]) fail(`match ${matchId} announced to ${ids.join(',')}`);
      const [x, y] = ids as [string, string];
      const key = pairKey(x, y);
      if (blocked.has(key)) fail(`blocked pair ${key} matched`);
      const until = cooldownUntil.get(key);
      if (until !== undefined && now < until) fail(`pair ${key} matched during cooldown (until ${until}, now ${now})`);
      pairOfMatch.set(matchId, [x, y]);
    }
  };

  /** Match_ID and generation the Tester would send, per the op's reference. */
  const target = (t: TesterId, ref: MatchRef, genDelta = 0): { matchId: string; gen: number } => {
    const loc = location.get(t);
    const prev = previousMatchId.get(t);
    if (ref === 'current' && loc?.kind === 'matched') return { matchId: loc.matchId, gen: loc.gen + genDelta };
    if (ref !== 'unknown' && prev !== undefined) return { matchId: prev, gen: (lastGenOfMatch.get(prev) ?? 1) + genDelta };
    return { matchId: 'match-unknown-000000', gen: 1 + genDelta };
  };

  const execute = (op: Op): MatchmakerCommand[] => {
    switch (op.kind) {
      case 'join':
        return mm.join(op.t, op.privacy);
      case 'cancel':
        return mm.cancel(op.t);
      case 'next':
        return mm.next(op.t);
      case 'stop':
        return mm.stop(op.t);
      case 'block':
        blocked.add(pairKey(op.t, op.other));
        return mm.endForBlock(op.t, op.other);
      case 'disconnect':
        return mm.disconnect(op.t);
      case 'resume':
        return mm.resume(op.t, target(op.t, op.ref).matchId, op.peerAlive);
      case 'restartIce': {
        const loc = location.get(op.t);
        const sender = (op.fromOfferer && loc?.kind === 'matched' && offererOfMatch.get(loc.matchId)) || op.t;
        const { matchId, gen } = target(sender, op.ref, op.genDelta);
        return mm.restartIce(sender, matchId, gen);
      }
      case 'peerConnected': {
        const { matchId, gen } = target(op.t, op.ref, op.genDelta);
        return mm.peerConnected(op.t, matchId, gen);
      }
      case 'connectFailed': {
        const { matchId, gen } = target(op.t, op.ref, op.genDelta);
        return mm.connectFailed(op.t, matchId, gen);
      }
      case 'advance':
        now += op.ms;
        return mm.tick(now);
    }
  };

  for (const op of ops) {
    // Operations that leave the queue without emitting a command (R6.7, R7.2).
    const before = 't' in op ? location.get(op.t) : undefined;
    const commands = execute(op);
    if (
      before?.kind === 'searching' &&
      (op.kind === 'cancel' || op.kind === 'stop' || op.kind === 'disconnect')
    ) {
      location.set(op.t, { kind: 'idle' });
    }
    apply(commands);

    // Cross-check the command-derived model against the Matchmaker.
    const slots = new Map<string, number>();
    for (const { testerId } of mm.queuedTesters()) slots.set(testerId, (slots.get(testerId) ?? 0) + 1);
    for (const match of mm.activeMatches()) {
      expect(match.a).not.toBe(match.b);
      for (const id of [match.a, match.b]) slots.set(id, (slots.get(id) ?? 0) + 1);
      const key = pairKey(match.a, match.b);
      expect(blocked.has(key), `active match of blocked pair ${key}`).toBe(false);
      expect(match.gen).toBeLessThanOrEqual(MAX_NEGOTIATION_GENERATION);
      expect(match.gen).toBe(lastGenOfMatch.get(match.matchId));
    }
    for (const t of TESTERS) {
      expect(slots.get(t) ?? 0, `${t} occupies more than one slot`).toBeLessThanOrEqual(1);
      const actual = mm.stateOf(t);
      const modeled = location.get(t);
      expect(actual.kind, `state of ${t} after ${JSON.stringify(op)}`).toBe(modeled?.kind);
      if (actual.kind === 'matched' && modeled?.kind === 'matched') {
        expect(actual.match.matchId).toBe(modeled.matchId);
        expect(actual.match.gen).toBe(modeled.gen);
      }
    }
  }
}

describe('Property 3: Matchmaker single-slot and block/cooldown invariants', () => {
  it('holds for any sequence of operations', () => {
    fc.assert(
      fc.property(opsArb, fc.integer(), (ops, seed) => {
        runScenario(ops, seed);
      }),
      { numRuns: 300 },
    );
    // 300 runs take about 5 s on a loaded machine; the 5 s default is too tight.
  }, 30_000);
});
