/**
 * Unit tests for the Matchmaker: queue, pairing, Next, Stop, cancel, Rematch_Cooldown,
 * Match_History, Reconnect_Grace, resume, Negotiation_Generation, ICE restart and
 * Connect_Timeout (R17.3, R6.1 to R6.7, R6.10 to R6.12, R7.1 to R7.9, R12.4).
 * The invariant property test lives in matchmaker.property.test.ts.
 */
import {
  CONNECT_TIMEOUT_MS,
  ICE_RESTART_GRACE_MS,
  MAX_NEGOTIATION_GENERATION,
  matchIdSchema,
  RECONNECT_GRACE_MS,
  REMATCH_COOLDOWN_MS,
  REPORT_WINDOW_MS,
} from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import { Matchmaker, type MatchmakerDeps } from './matchmaker';
import { pairKey } from './pairKey';

function setup(overrides: Partial<MatchmakerDeps> & { blocked?: string[] } = {}) {
  let now = 1_000;
  const blocked = new Set(overrides.blocked ?? []);
  const mm = new Matchmaker({
    clock: () => now,
    random: overrides.random ?? (() => 0),
    isBlocked: overrides.isBlocked ?? ((key) => blocked.has(key)),
    ...(overrides.createMatchId ? { createMatchId: overrides.createMatchId } : {}),
  });
  return { mm, advance: (ms: number) => (now += ms) };
}

describe('pairKey', () => {
  it('is order-independent and sorted like block.pair_key', () => {
    expect(pairKey('u2', 'u1')).toBe('u1:u2');
    expect(pairKey('u1', 'u2')).toBe('u1:u2');
  });
});

describe('Matchmaker queue and pairing', () => {
  it('queues a single joiner as searching', () => {
    const { mm } = setup();
    expect(mm.join('u1', false)).toEqual([{ type: 'searching', testerId: 'u1' }]);
    expect(mm.stateOf('u1').kind).toBe('searching');
  });

  it('pairs two joiners with an unguessable Match_ID and a deterministic Offerer', () => {
    const { mm } = setup();
    mm.join('u2', true);
    const commands = mm.join('u1', false);
    const matched = commands.filter((c) => c.type === 'matched');
    expect(matched).toHaveLength(2);
    const match = mm.currentMatch('u1');
    expect(match).toBeDefined();
    expect(matchIdSchema.safeParse(match?.matchId).success).toBe(true);
    expect(match?.offerer).toBe('u1');
    expect(matched).toContainEqual(
      expect.objectContaining({ testerId: 'u1', role: 'offerer', gen: 1, privacyMode: false }),
    );
    expect(matched).toContainEqual(
      expect.objectContaining({ testerId: 'u2', role: 'answerer', gen: 1, privacyMode: true }),
    );
    expect(mm.queuedTesters()).toHaveLength(0);
  });

  it('issues distinct Match_IDs', () => {
    const { mm } = setup();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      mm.join(`a${i}`, false);
      mm.join(`b${i}`, false);
      ids.add(mm.currentMatch(`a${i}`)?.matchId ?? '');
    }
    expect(ids.size).toBe(20);
  });

  it('ignores duplicate joins while searching or matched', () => {
    const { mm } = setup();
    mm.join('u1', false);
    expect(mm.join('u1', false)).toEqual([]);
    expect(mm.queuedTesters()).toHaveLength(1);
    mm.join('u2', false);
    const matchId = mm.currentMatch('u1')?.matchId;
    expect(mm.join('u1', false)).toEqual([]);
    expect(mm.currentMatch('u1')?.matchId).toBe(matchId);
    expect(mm.queuedTesters()).toHaveLength(0);
  });

  it('never pairs a blocked pair and pairs around it', () => {
    const { mm } = setup({ blocked: [pairKey('u1', 'u2')] });
    mm.join('u1', false);
    expect(mm.join('u2', false)).toEqual([{ type: 'searching', testerId: 'u2' }]);
    mm.join('u3', false);
    const partner = mm.currentMatch('u3');
    expect(partner).toBeDefined();
    expect([partner?.a, partner?.b]).toContain('u3');
    expect(mm.queuedTesters()).toHaveLength(1);
  });

  it('chooses among matchable pairs using the random source', () => {
    const picks = new Set<string>();
    for (const r of [0, 0.5, 0.99]) {
      // x1, x2, x3 block each other, so they wait; y can pair with any of them.
      const { mm } = setup({ random: () => r, blocked: [pairKey('x1', 'x2'), pairKey('x1', 'x3'), pairKey('x2', 'x3')] });
      mm.join('x1', false);
      mm.join('x2', false);
      mm.join('x3', false);
      mm.join('y', false);
      const match = mm.currentMatch('y');
      expect(match).toBeDefined();
      picks.add(match?.a === 'y' ? match.b : (match?.a ?? ''));
    }
    expect(picks.size).toBeGreaterThan(1);
  });

  it('cancel and disconnect remove a searching tester', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.cancel('u1');
    expect(mm.stateOf('u1').kind).toBe('idle');
    mm.join('u2', false);
    mm.disconnect('u2');
    expect(mm.stateOf('u2').kind).toBe('idle');
  });

  it('stop while searching leaves the queue', () => {
    const { mm } = setup();
    mm.join('u1', false);
    expect(mm.stop('u1')).toEqual([]);
    expect(mm.stateOf('u1').kind).toBe('idle');
  });

  it('stop during a match ends it, notifies the partner and requeues the partner', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.join('u2', true);
    const matchId = mm.currentMatch('u1')?.matchId ?? '';
    const commands = mm.stop('u1');
    expect(commands).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'stop' },
      { type: 'partner-left', testerId: 'u2', matchId },
      { type: 'searching', testerId: 'u2' },
    ]);
    expect(mm.stateOf('u1').kind).toBe('idle');
    const u2 = mm.stateOf('u2');
    expect(u2.kind === 'searching' && u2.entry.privacyMode).toBe(true);
    expect(mm.activeMatches()).toHaveLength(0);
  });
});

describe('Matchmaker Next and Rematch_Cooldown', () => {
  function matchedPair(mm: Matchmaker, x: string, y: string) {
    mm.join(x, false);
    mm.join(y, false);
    return mm.currentMatch(x)?.matchId ?? '';
  }

  it('next ends the match, notifies the partner, requeues both and prevents an immediate rematch', () => {
    const { mm } = setup();
    const matchId = matchedPair(mm, 'u1', 'u2');
    const commands = mm.next('u1');
    expect(commands).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'next' },
      { type: 'partner-left', testerId: 'u2', matchId },
      { type: 'searching', testerId: 'u1' },
      { type: 'searching', testerId: 'u2' },
    ]);
    expect(mm.stateOf('u1').kind).toBe('searching');
    expect(mm.stateOf('u2').kind).toBe('searching');
    expect(mm.isInCooldown('u1', 'u2')).toBe(true);
    expect(mm.nextWakeAt()).toBe(1_000 + REMATCH_COOLDOWN_MS);
    expect(mm.next('u1')).toEqual([]);
  });

  it('pairs a cooldown tester with another compatible tester at once', () => {
    const { mm } = setup();
    matchedPair(mm, 'u1', 'u2');
    mm.next('u1');
    mm.join('u3', false);
    const match = mm.currentMatch('u3');
    expect(match).toBeDefined();
    expect(pairKey(match?.a ?? '', match?.b ?? '')).not.toBe(pairKey('u1', 'u2'));
    expect(mm.queuedTesters()).toHaveLength(1);
  });

  it('never rematches before expiry and rematches on tick after expiry without tester action', () => {
    const { mm, advance } = setup();
    matchedPair(mm, 'u1', 'u2');
    mm.next('u2');
    advance(REMATCH_COOLDOWN_MS - 1);
    expect(mm.tick()).toEqual([]);
    expect(mm.currentMatch('u1')).toBeUndefined();
    advance(1);
    const commands = mm.tick();
    expect(commands.filter((c) => c.type === 'matched')).toHaveLength(2);
    expect(mm.currentMatch('u1')?.b).toBe('u2');
    // No cooldown is pending any more; only the new match's connect deadline remains.
    expect(mm.nextWakeAt()).toBe(mm.currentMatch('u1')?.connectDeadline);
  });

  it('prefers a fresh partner over the expired cooldown pair', () => {
    for (const r of [0, 0.5, 0.99]) {
      const { mm, advance } = setup({ random: () => r });
      matchedPair(mm, 'u1', 'u2');
      mm.next('u1');
      advance(REMATCH_COOLDOWN_MS + 1);
      // No tick ran yet; the join evaluates pairing after expiry.
      mm.join('u3', false);
      const match = mm.currentMatch('u3');
      expect(match).toBeDefined();
      expect(mm.currentMatch('u1')?.matchId === mm.currentMatch('u2')?.matchId).toBe(false);
    }
  });

  it('keeps blocks in force after the cooldown expires', () => {
    const blocked = new Set<string>();
    const { mm, advance } = setup({ isBlocked: (key) => blocked.has(key) });
    matchedPair(mm, 'u1', 'u2');
    mm.next('u1');
    blocked.add(pairKey('u1', 'u2'));
    advance(REMATCH_COOLDOWN_MS + 1);
    expect(mm.tick()).toEqual([]);
    expect(mm.activeMatches()).toHaveLength(0);
  });
});

describe('Matchmaker Match_History and block ending', () => {
  it('resolves current and recent matches within REPORT_WINDOW_MS only', () => {
    const { mm, advance } = setup();
    mm.join('u1', false);
    mm.join('u2', false);
    const first = mm.currentMatch('u1')?.matchId ?? '';
    expect(mm.resolveReportTarget('u1', first)).toEqual({ partnerId: 'u2', isCurrent: true });
    expect(mm.resolveReportTarget('u3', first)).toBeNull();
    mm.stop('u1');
    expect(mm.resolveReportTarget('u1', first)).toEqual({ partnerId: 'u2', isCurrent: false });
    advance(REPORT_WINDOW_MS);
    expect(mm.resolveReportTarget('u1', first)).not.toBeNull();
    advance(1);
    mm.tick();
    expect(mm.resolveReportTarget('u1', first)).toBeNull();
    expect(mm.historyOf('u1')).toEqual([]);
  });

  it('endForBlock ends the current match only when the partner is the blocked tester', () => {
    const blocked = new Set<string>();
    const { mm } = setup({ isBlocked: (key) => blocked.has(key) });
    mm.join('u1', false);
    mm.join('u2', false);
    const matchId = mm.currentMatch('u1')?.matchId ?? '';
    expect(mm.endForBlock('u1', 'u3')).toEqual([]);
    expect(mm.currentMatch('u1')?.matchId).toBe(matchId);
    blocked.add(pairKey('u1', 'u2'));
    expect(mm.endForBlock('u1', 'u2')).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'blocked' },
      { type: 'partner-left', testerId: 'u2', matchId },
      { type: 'searching', testerId: 'u1' },
      { type: 'searching', testerId: 'u2' },
    ]);
    expect(mm.activeMatches()).toHaveLength(0);
    expect(mm.queuedTesters()).toHaveLength(2);
  });
});

// Sanity tests for task 8.3 (R7.4 to R7.6, R7.8, R7.9, R8.9, R9.4). Full coverage in 8.4/8.5.
describe('Matchmaker grace, resume, generations and connect timeout', () => {
  function connectedPair() {
    const env = setup();
    env.mm.join('u1', false);
    env.mm.join('u2', true);
    const matchId = env.mm.currentMatch('u1')?.matchId ?? '';
    return { ...env, matchId };
  }

  it('keeps the match through a disconnect and resumes it within the grace', () => {
    const { mm, advance, matchId } = connectedPair();
    expect(mm.disconnect('u2')).toEqual([{ type: 'partner-reconnecting', testerId: 'u1', matchId }]);
    expect(mm.resumableMatch('u2')).toEqual({ matchId, role: 'answerer' });
    advance(RECONNECT_GRACE_MS - 1);
    expect(mm.tick()).toEqual([]);
    const common = { matchId, gen: 2, renegotiate: 'fresh', issueIceConfig: true } as const;
    expect(mm.resume('u2', matchId, false)).toEqual([
      { type: 'match-resumed', testerId: 'u2', role: 'answerer', privacyMode: true, ...common },
      { type: 'partner-resumed', testerId: 'u1', role: 'offerer', privacyMode: false, ...common },
    ]);
    const match = mm.currentMatch('u1');
    expect(match?.graceUntil).toBeNull();
    expect(match?.gen).toBe(2);
    expect(mm.resume('u2', matchId, true)).toEqual([
      { type: 'rejected', testerId: 'u2', request: 'resume', reason: 'not-in-grace' },
    ]);
  });

  it('renegotiates with an ICE restart when the peer connection is alive', () => {
    const { mm, matchId } = connectedPair();
    mm.disconnect('u1');
    const commands = mm.resume('u1', matchId, true);
    expect(commands.map((c) => c.type === 'match-resumed' || c.type === 'partner-resumed' ? c.renegotiate : null))
      .toEqual(['ice-restart', 'ice-restart']);
  });

  it('ends the match after the grace and requeues the remaining tester', () => {
    const { mm, advance, matchId } = connectedPair();
    mm.disconnect('u2');
    expect(mm.nextWakeAt()).toBe(1_000 + RECONNECT_GRACE_MS);
    advance(RECONNECT_GRACE_MS);
    expect(mm.tick()).toEqual([
      { type: 'partner-left', testerId: 'u1', matchId },
      { type: 'searching', testerId: 'u1' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'disconnect' },
    ]);
    expect(mm.stateOf('u2').kind).toBe('idle');
    expect(mm.resume('u2', matchId, false)).toEqual([
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'disconnect' },
    ]);
  });

  it('rejects a resume for a foreign or old Match_ID without side effects', () => {
    const { mm, matchId } = connectedPair();
    mm.disconnect('u2');
    expect(mm.resume('u2', 'x'.repeat(32), false)).toEqual([
      { type: 'match-ended', testerId: 'u2', matchId: 'x'.repeat(32), reason: 'disconnect' },
    ]);
    expect(mm.currentMatch('u2')?.matchId).toBe(matchId);
    expect(mm.currentMatch('u2')?.gen).toBe(1);
  });

  it('accepts restartIce only from the Offerer, at the current gen, once per gen', () => {
    const { mm, matchId } = connectedPair();
    expect(mm.restartIce('u2', matchId, 1)).toEqual([
      { type: 'rejected', testerId: 'u2', request: 'restart-ice', reason: 'not-offerer' },
    ]);
    expect(mm.restartIce('u1', matchId, 1)).toEqual([
      { type: 'negotiation', testerId: 'u1', matchId, gen: 2, reason: 'ice-restart', privacyMode: false },
      { type: 'negotiation', testerId: 'u2', matchId, gen: 2, reason: 'ice-restart', privacyMode: true },
    ]);
    expect(mm.restartIce('u1', matchId, 1)).toEqual([
      { type: 'rejected', testerId: 'u1', request: 'restart-ice', reason: 'stale' },
    ]);
    expect(mm.currentMatch('u1')?.gen).toBe(2);
  });

  it('ignores stale generations for peerConnected and connectFailed', () => {
    const { mm, matchId } = connectedPair();
    mm.restartIce('u1', matchId, 1);
    expect(mm.connectFailed('u2', matchId, 1)).toEqual([]);
    expect(mm.peerConnected('u2', matchId, 1)).toEqual([]);
    expect(mm.currentMatch('u1')?.connectedAt).toBeNull();
    expect(mm.connectFailed('u2', matchId, 2)).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'connect-failed' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'connect-failed' },
    ]);
    expect(mm.queuedTesters()).toHaveLength(0);
  });

  it('ends the match with connect-failed once the generation cap is reached', () => {
    const { mm, matchId } = connectedPair();
    for (let gen = 1; gen < MAX_NEGOTIATION_GENERATION; gen++) {
      expect(mm.restartIce('u1', matchId, gen)[0]?.type).toBe('negotiation');
    }
    expect(mm.currentMatch('u1')?.gen).toBe(MAX_NEGOTIATION_GENERATION);
    expect(mm.restartIce('u1', matchId, MAX_NEGOTIATION_GENERATION)).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'connect-failed' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'connect-failed' },
    ]);
    expect(mm.activeMatches()).toHaveLength(0);
  });

  it('reaps matches not connected within CONNECT_TIMEOUT_MS and spares connected ones', () => {
    const { mm, advance, matchId } = connectedPair();
    mm.join('u3', false);
    mm.join('u4', false);
    const other = mm.currentMatch('u3')?.matchId ?? '';
    mm.peerConnected('u3', other, 1);
    expect(mm.nextWakeAt()).toBe(1_000 + CONNECT_TIMEOUT_MS);
    advance(CONNECT_TIMEOUT_MS);
    expect(mm.tick()).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'timeout' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'timeout' },
    ]);
    expect(mm.currentMatch('u3')?.matchId).toBe(other);
  });

  it('gives an ICE restart ICE_RESTART_GRACE_MS to reconnect', () => {
    const { mm, advance, matchId } = connectedPair();
    mm.peerConnected('u1', matchId, 1);
    advance(CONNECT_TIMEOUT_MS);
    mm.restartIce('u1', matchId, 1);
    advance(ICE_RESTART_GRACE_MS - 1);
    expect(mm.tick()).toEqual([]);
    advance(1);
    expect(mm.tick().map((c) => c.type === 'match-ended' && c.reason)).toEqual(['timeout', 'timeout']);
  });
});

// Task 8.4: lifecycle tests beyond the sanity tests above (R17.3).

/** Serializable view of all Matchmaker state that a request could change. */
function snapshot(mm: Matchmaker): string {
  return JSON.stringify({
    queue: mm.queuedTesters(),
    matches: mm.activeMatches().map((m) => ({ ...m, away: [...m.away] })),
    wake: mm.nextWakeAt(),
  });
}

function pairOf(mm: Matchmaker, testerId: string): string | null {
  const match = mm.currentMatch(testerId);
  return match ? pairKey(match.a, match.b) : null;
}

describe('Matchmaker Next, Stop and cancel edge cases', () => {
  it('next and stop without a match or queue entry do nothing', () => {
    const { mm } = setup();
    expect(mm.next('u1')).toEqual([]);
    expect(mm.stop('u1')).toEqual([]);
    expect(mm.cancel('u1')).toEqual([]);
    expect(mm.stateOf('u1').kind).toBe('idle');
  });

  it('next from the searching state does not leave the queue', () => {
    const { mm } = setup();
    mm.join('u1', false);
    expect(mm.next('u1')).toEqual([]);
    expect(mm.stateOf('u1').kind).toBe('searching');
  });

  it('cancel during a match does not end it', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.join('u2', false);
    const before = snapshot(mm);
    expect(mm.cancel('u1')).toEqual([]);
    expect(snapshot(mm)).toBe(before);
  });

  it('next by the Answerer ends the match with the partner requeued too', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.join('u2', true);
    const matchId = mm.currentMatch('u2')?.matchId ?? '';
    expect(mm.next('u2')).toEqual([
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'next' },
      { type: 'partner-left', testerId: 'u1', matchId },
      { type: 'searching', testerId: 'u2' },
      { type: 'searching', testerId: 'u1' },
    ]);
    const u2 = mm.stateOf('u2');
    expect(u2.kind === 'searching' && u2.entry.privacyMode).toBe(true);
  });

  it('next while the partner is in Reconnect_Grace requeues only the actor', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.join('u2', false);
    const matchId = mm.currentMatch('u1')?.matchId ?? '';
    mm.disconnect('u2');
    expect(mm.next('u1')).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'next' },
      { type: 'partner-left', testerId: 'u2', matchId },
      { type: 'searching', testerId: 'u1' },
    ]);
    expect(mm.stateOf('u2').kind).toBe('idle');
    expect(mm.resumableMatch('u2')).toBeNull();
    expect(mm.isInCooldown('u1', 'u2')).toBe(true);
  });

  it('stop while the partner is in Reconnect_Grace leaves both idle', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.join('u2', false);
    mm.disconnect('u2');
    mm.stop('u1');
    expect(mm.stateOf('u1').kind).toBe('idle');
    expect(mm.stateOf('u2').kind).toBe('idle');
    expect(mm.nextWakeAt()).toBeNull();
  });

  it('stop does not start a Rematch_Cooldown', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.join('u2', false);
    mm.stop('u1');
    expect(mm.isInCooldown('u1', 'u2')).toBe(false);
    mm.join('u1', false);
    expect(pairOf(mm, 'u1')).toBe(pairKey('u1', 'u2'));
  });

  it('ignores a duplicate join while the Tester is in Reconnect_Grace', () => {
    const { mm } = setup();
    mm.join('u1', false);
    mm.join('u2', false);
    mm.disconnect('u1');
    const before = snapshot(mm);
    expect(mm.join('u1', true)).toEqual([]);
    expect(snapshot(mm)).toBe(before);
  });
});

describe('Matchmaker Rematch_Cooldown with automatic retry', () => {
  it('never rematches at REMATCH_COOLDOWN_MS - 1 for any random choice, then prefers an alternative partner on tick', () => {
    expect(REMATCH_COOLDOWN_MS).toBe(5_000);
    for (const r of [0, 0.25, 0.5, 0.75, 0.999]) {
      // u3 is blocked with both, so the cooldown pair is the only candidate until unblocked.
      const blocked = new Set([pairKey('u1', 'u3'), pairKey('u2', 'u3')]);
      const { mm, advance } = setup({ random: () => r, isBlocked: (key) => blocked.has(key) });
      mm.join('u1', false);
      mm.join('u2', false);
      mm.next('u1');
      mm.join('u3', false);
      advance(REMATCH_COOLDOWN_MS - 1);
      expect(mm.tick()).toEqual([]);
      expect(mm.join('u1', false)).toEqual([]);
      expect(mm.activeMatches()).toHaveLength(0);
      expect(mm.isInCooldown('u1', 'u2')).toBe(true);

      blocked.delete(pairKey('u1', 'u3'));
      advance(1);
      const commands = mm.tick();
      expect(commands.filter((c) => c.type === 'matched')).toHaveLength(2);
      expect(pairOf(mm, 'u3')).toBe(pairKey('u1', 'u3'));
      expect(mm.stateOf('u2').kind).toBe('searching');
    }
  });

  it('rematches the expired pair on tick when no alternative exists, for any random choice', () => {
    for (const r of [0, 0.5, 0.999]) {
      const blocked = new Set([pairKey('u1', 'u3'), pairKey('u2', 'u3')]);
      const { mm, advance } = setup({ random: () => r, isBlocked: (key) => blocked.has(key) });
      mm.join('u1', false);
      mm.join('u2', false);
      mm.next('u2');
      mm.join('u3', false);
      advance(REMATCH_COOLDOWN_MS);
      const matched = mm.tick().filter((c) => c.type === 'matched');
      expect(matched.map((c) => c.testerId).sort()).toEqual(['u1', 'u2']);
      expect(mm.stateOf('u3').kind).toBe('searching');
    }
  });

  it('keeps a block made during the cooldown in force after expiry even with an alternative waiting', () => {
    const blocked = new Set<string>();
    const { mm, advance } = setup({ isBlocked: (key) => blocked.has(key) });
    mm.join('u1', false);
    mm.join('u2', false);
    mm.next('u1');
    blocked.add(pairKey('u1', 'u2'));
    advance(REMATCH_COOLDOWN_MS);
    mm.tick();
    mm.join('u3', false);
    expect(pairOf(mm, 'u3')).not.toBe(null);
    expect(pairOf(mm, 'u1')).not.toBe(pairKey('u1', 'u2'));
    expect(pairOf(mm, 'u2')).not.toBe(pairKey('u1', 'u2'));
  });
});

describe('Matchmaker Reconnect_Grace and resume', () => {
  function connectedPair() {
    const env = setup();
    env.mm.join('u1', false);
    env.mm.join('u2', true);
    const matchId = env.mm.currentMatch('u1')?.matchId ?? '';
    return { ...env, matchId };
  }

  it('does not extend the grace when the second Tester also disconnects, and ends it for both', () => {
    const { mm, advance, matchId } = connectedPair();
    mm.disconnect('u1');
    advance(RECONNECT_GRACE_MS / 2);
    expect(mm.disconnect('u2')).toEqual([]);
    expect(mm.disconnect('u2')).toEqual([]);
    expect(mm.currentMatch('u1')?.graceUntil).toBe(1_000 + RECONNECT_GRACE_MS);
    advance(RECONNECT_GRACE_MS / 2);
    expect(mm.tick()).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'disconnect' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'disconnect' },
    ]);
    expect(mm.queuedTesters()).toHaveLength(0);
    expect(mm.activeMatches()).toHaveLength(0);
  });

  it('a resume while the partner is still away keeps the grace for the partner', () => {
    const { mm, advance, matchId } = connectedPair();
    mm.disconnect('u1');
    mm.disconnect('u2');
    expect(mm.resume('u1', matchId, false).map((c) => c.type)).toEqual(['match-resumed', 'partner-resumed']);
    expect(mm.currentMatch('u1')?.graceUntil).toBe(1_000 + RECONNECT_GRACE_MS);
    expect(mm.restartIce('u1', matchId, 2)).toEqual([
      { type: 'rejected', testerId: 'u1', request: 'restart-ice', reason: 'partner-away' },
    ]);
    advance(RECONNECT_GRACE_MS);
    expect(mm.tick()).toEqual([
      { type: 'partner-left', testerId: 'u1', matchId },
      { type: 'searching', testerId: 'u1' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'disconnect' },
    ]);
  });

  it('rejects a resume at grace expiry even before tick and ends the match as tick would', () => {
    const { mm, advance, matchId } = connectedPair();
    mm.disconnect('u2');
    advance(RECONNECT_GRACE_MS);
    expect(mm.resumableMatch('u2')).toBeNull();
    expect(mm.resume('u2', matchId, true)).toEqual([
      { type: 'partner-left', testerId: 'u1', matchId },
      { type: 'searching', testerId: 'u1' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'disconnect' },
    ]);
    expect(mm.stateOf('u2').kind).toBe('idle');
    expect(mm.activeMatches()).toHaveLength(0);
  });

  it('preserves join-time Privacy_Mode and requests ICE_Config issuance in both resume commands', () => {
    const { mm, matchId } = connectedPair();
    mm.disconnect('u1');
    const commands = mm.resume('u1', matchId, true);
    expect(commands).toEqual([
      {
        type: 'match-resumed', testerId: 'u1', matchId, gen: 2, role: 'offerer',
        privacyMode: false, renegotiate: 'ice-restart', issueIceConfig: true,
      },
      {
        type: 'partner-resumed', testerId: 'u2', matchId, gen: 2, role: 'answerer',
        privacyMode: true, renegotiate: 'ice-restart', issueIceConfig: true,
      },
    ]);
    mm.disconnect('u2');
    const again = mm.resume('u2', matchId, false);
    expect(again).toEqual([
      expect.objectContaining({ type: 'match-resumed', testerId: 'u2', privacyMode: true, renegotiate: 'fresh', issueIceConfig: true }),
      expect.objectContaining({ type: 'partner-resumed', testerId: 'u1', privacyMode: false, renegotiate: 'fresh', issueIceConfig: true }),
    ]);
  });

  it('requeues the remaining Tester with its join-time Privacy_Mode after the grace', () => {
    const { mm, advance } = connectedPair();
    mm.disconnect('u1');
    advance(RECONNECT_GRACE_MS);
    mm.tick();
    const u2 = mm.stateOf('u2');
    expect(u2.kind === 'searching' && u2.entry.privacyMode).toBe(true);
  });
});

describe('Matchmaker Connect_Timeout', () => {
  function connectedPair() {
    const env = setup();
    env.mm.join('u1', false);
    env.mm.join('u2', false);
    const matchId = env.mm.currentMatch('u1')?.matchId ?? '';
    return { ...env, matchId };
  }

  it('does not enforce the connect deadline during the grace and restarts it on resume', () => {
    const { mm, advance, matchId } = connectedPair();
    advance(CONNECT_TIMEOUT_MS - 5_000);
    mm.disconnect('u2');
    advance(RECONNECT_GRACE_MS - 1);
    expect(mm.tick()).toEqual([]);
    mm.resume('u2', matchId, false);
    advance(CONNECT_TIMEOUT_MS - 1);
    expect(mm.tick()).toEqual([]);
    advance(1);
    expect(mm.tick()).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId, reason: 'timeout' },
      { type: 'match-ended', testerId: 'u2', matchId, reason: 'timeout' },
    ]);
    expect(mm.queuedTesters()).toHaveLength(0);
  });

  it('requires a new peerConnected after a generation change', () => {
    const { mm, advance, matchId } = connectedPair();
    mm.peerConnected('u2', matchId, 1);
    expect(mm.nextWakeAt()).toBeNull();
    mm.restartIce('u1', matchId, 1);
    expect(mm.currentMatch('u1')?.connectedAt).toBeNull();
    mm.peerConnected('u2', matchId, 2);
    advance(CONNECT_TIMEOUT_MS * 2);
    expect(mm.tick()).toEqual([]);
    expect(mm.currentMatch('u1')?.gen).toBe(2);
  });
});

describe('Matchmaker Negotiation_Generation', () => {
  function connectedPair() {
    const env = setup();
    env.mm.join('u1', false);
    env.mm.join('u2', false);
    const matchId = env.mm.currentMatch('u1')?.matchId ?? '';
    const gen = () => env.mm.currentMatch('u1')?.gen;
    return { ...env, matchId, gen };
  }

  it('changes only on an accepted resume or restart-ice', () => {
    const { mm, matchId, gen } = connectedPair();
    const foreign = 'y'.repeat(32);
    expect(mm.restartIce('u2', matchId, 1)[0]).toMatchObject({ type: 'rejected', reason: 'not-offerer' });
    expect(mm.restartIce('u1', matchId, 2)[0]).toMatchObject({ type: 'rejected', reason: 'stale' });
    expect(mm.restartIce('u1', foreign, 1)[0]).toMatchObject({ type: 'rejected', reason: 'stale' });
    expect(mm.resume('u1', matchId, true)[0]).toMatchObject({ type: 'rejected', reason: 'not-in-grace' });
    mm.peerConnected('u1', matchId, 1);
    mm.disconnect('u2');
    expect(mm.restartIce('u1', matchId, 1)[0]).toMatchObject({ type: 'rejected', reason: 'partner-away' });
    expect(mm.resume('u2', foreign, false)[0]).toMatchObject({ type: 'match-ended', testerId: 'u2' });
    expect(gen()).toBe(1);

    expect(mm.resume('u2', matchId, false)[0]).toMatchObject({ type: 'match-resumed', gen: 2 });
    expect(gen()).toBe(2);
    expect(mm.restartIce('u2', matchId, 2)[0]).toMatchObject({ type: 'rejected', reason: 'not-offerer' });
    expect(gen()).toBe(2);
    expect(mm.restartIce('u1', matchId, 2)[0]).toMatchObject({ type: 'negotiation', gen: 3 });
    // A repeated request for the generation already restarted is refused.
    expect(mm.restartIce('u1', matchId, 2)[0]).toMatchObject({ type: 'rejected', reason: 'stale' });
    expect(gen()).toBe(3);
  });

  it('ends the match at MAX_NEGOTIATION_GENERATION when recovery alternates resume and restart-ice', () => {
    const { mm, matchId, gen } = connectedPair();
    let accepted = 0;
    for (let step = 0; step < 100 && mm.currentMatch('u1'); step++) {
      const current = gen() ?? 0;
      let commands: ReturnType<Matchmaker['resume']>;
      if (step % 2 === 0) {
        mm.disconnect('u2');
        commands = mm.resume('u2', matchId, step % 4 === 0);
      } else {
        commands = mm.restartIce('u1', matchId, current);
      }
      if (commands[0]?.type === 'match-resumed' || commands[0]?.type === 'negotiation') accepted++;
      else {
        expect(current).toBe(MAX_NEGOTIATION_GENERATION);
        expect(commands).toEqual([
          { type: 'match-ended', testerId: 'u1', matchId, reason: 'connect-failed' },
          { type: 'match-ended', testerId: 'u2', matchId, reason: 'connect-failed' },
        ]);
      }
    }
    expect(accepted).toBe(MAX_NEGOTIATION_GENERATION - 1);
    expect(mm.activeMatches()).toHaveLength(0);
    expect(mm.queuedTesters()).toHaveLength(0);
  });

  it('ignores inputs for an earlier Match_ID or a wrong generation without side effects', () => {
    const { mm, matchId: first } = connectedPair();
    mm.stop('u1');
    mm.join('u1', false);
    const second = mm.currentMatch('u1')?.matchId ?? '';
    expect(second).not.toBe(first);
    mm.join('u3', false);
    const before = snapshot(mm);
    const history = JSON.stringify(mm.historyOf('u1'));

    expect(mm.peerConnected('u1', first, 1)).toEqual([]);
    expect(mm.connectFailed('u2', first, 1)).toEqual([]);
    expect(mm.connectFailed('u1', second, 2)).toEqual([]);
    expect(mm.connectFailed('u1', second, 0)).toEqual([]);
    expect(mm.peerConnected('u3', second, 1)).toEqual([]);
    expect(mm.restartIce('u1', first, 1)[0]).toMatchObject({ type: 'rejected', reason: 'stale' });
    expect(mm.restartIce('u3', second, 1)[0]).toMatchObject({ type: 'rejected', reason: 'stale' });
    expect(mm.resume('u1', first, true)).toEqual([
      { type: 'match-ended', testerId: 'u1', matchId: first, reason: 'disconnect' },
    ]);
    expect(mm.resume('u3', second, true)[0]).toMatchObject({ type: 'match-ended', testerId: 'u3' });

    expect(snapshot(mm)).toBe(before);
    expect(JSON.stringify(mm.historyOf('u1'))).toBe(history);
  });
});
