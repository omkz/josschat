// Feature: m2-random-video-chat, Property 7: Report/block ends the Current_Match only for its partner
/**
 * For any history of join, next, stop and clock-advance+tick operations over a few
 * Testers, interleaved with report and block requests that name a random Match_ID
 * (the requester's Current_Match, a previous Match inside or outside the report
 * window, another Tester's Match, or an unknown id), the moderation service:
 * - rejects a Match_ID outside the requester's Match_History or window with
 *   `unknown-match` and stores nothing (R12.4);
 * - resolves the target from the Match_History entry of the Match_ID, never from
 *   anything else, and stores a Block (and for a report a Report) for that pair
 *   (R12.1, R12.2, R12.10);
 * - ends the Current_Match (`ended: true`, `match-ended`/blocked to the requester,
 *   `partner-left` to the partner, requester requeued) if and only if the resolved
 *   Tester is the Current_Match partner (R12.1, R12.2, R12.11); otherwise the
 *   Current_Match is unchanged and no command is executed (R12.9).
 *
 * Matches and their end times are tracked from the emitted commands, independently
 * of the Matchmaker's Match_History. Storage is a real migrated temporary SQLite
 * database, created once per file and cleared between runs.
 *
 * **Validates: Requirements 12.1, 12.2, 12.4, 12.9, 12.10, 12.11**
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONNECT_TIMEOUT_MS,
  REMATCH_COOLDOWN_MS,
  REPORT_REASONS,
  REPORT_WINDOW_MS,
  type ReportReason,
} from '@josschat/shared';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createFixedWindowLimiter } from '../auth/signInLimiter';
import { Matchmaker, type MatchmakerCommand } from '../matchmaking/matchmaker';
import { pairKey } from '../matchmaking/pairKey';
import { isPairBlocked } from './repository';
import { createModerationService } from './service';

const TESTERS = ['u1', 'u2', 'u3', 'u4'] as const;
type TesterId = (typeof TESTERS)[number];

/** Which Match_ID a moderation request names, relative to the requester. */
type MatchRef = 'current' | 'previous' | 'foreign' | 'unknown';

type Op =
  | { kind: 'join'; t: TesterId }
  | { kind: 'next'; t: TesterId }
  | { kind: 'stop'; t: TesterId }
  | { kind: 'advance'; ms: number }
  | { kind: 'moderate'; t: TesterId; ref: MatchRef; pick: number; reason: ReportReason | null };

const testerArb = fc.constantFrom(...TESTERS);
// Mostly short steps, so Matches survive the connect deadline and previous Matches stay
// inside the report window; sometimes exactly at or just past the window boundary.
const advanceArb = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 1, max: 3_000 }) },
  { weight: 2, arbitrary: fc.constant(REMATCH_COOLDOWN_MS) },
  {
    weight: 1,
    arbitrary: fc.constantFrom(CONNECT_TIMEOUT_MS, REPORT_WINDOW_MS - 1, REPORT_WINDOW_MS, REPORT_WINDOW_MS + 1),
  },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: REPORT_WINDOW_MS + 60_000 }) },
);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant('join' as const), t: testerArb }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('next' as const), t: testerArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('stop' as const), t: testerArb }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('advance' as const), ms: advanceArb }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('moderate' as const),
      t: testerArb,
      ref: fc.oneof(
        { weight: 2, arbitrary: fc.constant<MatchRef>('current') },
        { weight: 3, arbitrary: fc.constant<MatchRef>('previous') },
        { weight: 1, arbitrary: fc.constant<MatchRef>('foreign') },
        { weight: 1, arbitrary: fc.constant<MatchRef>('unknown') },
      ),
      pick: fc.nat(),
      reason: fc.option(fc.constantFrom(...REPORT_REASONS), { nil: null }),
    }),
  },
);

/** Values cycled as the Matchmaker's random source, so pairing choices vary per run. */
const randomsArb = fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), {
  minLength: 1,
  maxLength: 8,
});

/** A Match as observed from the emitted commands. */
interface ObservedMatch {
  readonly matchId: string;
  readonly testers: readonly [string, string];
  endedAt: number | null;
}

interface BlockRow {
  blocker_id: string;
  blocked_id: string;
  pair_key: string;
}
interface ReportRow {
  reporter_id: string;
  reported_id: string;
  match_id: string;
  reason: string;
}

describe('Property 7: Report/block ends the Current_Match only for its partner', () => {
  let dir: string;
  let handle: DatabaseHandle;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-moderation-pbt-'));
    handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
    runMigrations(handle.db);
    const insert = handle.sqlite.prepare(
      'insert into user (id, name, email, email_verified, created_at, updated_at, role) values (?, ?, ?, 0, ?, ?, ?)',
    );
    for (const id of TESTERS) insert.run(id, id, `${id}@example.com`, 0, 0, 'user');
  });

  afterAll(() => {
    handle?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const blocks = (): BlockRow[] =>
    handle.sqlite.prepare('select blocker_id, blocked_id, pair_key from block order by id').all() as BlockRow[];
  const reports = (): ReportRow[] =>
    handle.sqlite
      .prepare('select reporter_id, reported_id, match_id, reason from report order by id')
      .all() as ReportRow[];
  const sortRows = <T>(rows: T[]): string[] => rows.map((r) => JSON.stringify(r)).sort();

  it('stores a Block for the resolved pair and ends the Current_Match iff the target is its partner', () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 5, maxLength: 60, size: 'max' }), randomsArb, (ops, randoms) => {
        handle.sqlite.exec('delete from report; delete from block;');

        let time = 1_000_000;
        let matchCounter = 0;
        let draws = 0;
        const matchmaker = new Matchmaker({
          clock: () => time,
          random: () => randoms[draws++ % randoms.length] ?? 0,
          isBlocked: (key) => isPairBlocked(handle.db, key),
          createMatchId: () => `match-${String(++matchCounter).padStart(8, '0')}`,
        });
        let executed: MatchmakerCommand[] = [];
        const service = createModerationService({
          db: handle.db,
          matchmaker,
          execute: (commands) => executed.push(...commands),
          now: () => time,
          // The report rate limit (R12.5) is outside this property; never hit here.
          reportLimiter: createFixedWindowLimiter({ limit: 1_000, windowMs: 3_600_000, maxKeys: 100, now: () => time }),
        });

        const observed = new Map<string, ObservedMatch>();
        const observe = (commands: readonly MatchmakerCommand[]): void => {
          for (const c of commands) {
            if (c.type === 'matched' && !observed.has(c.matchId)) {
              const current = matchmaker.currentMatch(c.testerId);
              if (current?.matchId !== c.matchId) throw new Error('matched command without Current_Match');
              observed.set(c.matchId, { matchId: c.matchId, testers: [current.a, current.b], endedAt: null });
            } else if (c.type === 'match-ended' || c.type === 'partner-left') {
              const m = observed.get(c.matchId);
              if (m && m.endedAt === null) m.endedAt = time;
            }
          }
        };
        const currentOf = (t: string): ObservedMatch | undefined =>
          [...observed.values()].find((m) => m.endedAt === null && m.testers.includes(t));
        const partnerIn = (m: ObservedMatch, t: string): string => (m.testers[0] === t ? m.testers[1] : m.testers[0]);

        for (const op of ops) {
          switch (op.kind) {
            case 'join':
              observe(matchmaker.join(op.t, false));
              break;
            case 'next':
              observe(matchmaker.next(op.t));
              break;
            case 'stop':
              observe(matchmaker.stop(op.t));
              break;
            case 'advance':
              time += op.ms;
              observe(matchmaker.tick(time));
              break;
            case 'moderate': {
              const own = [...observed.values()].filter((m) => m.testers.includes(op.t));
              const pickFrom = (list: ObservedMatch[]): ObservedMatch | undefined =>
                list.length === 0 ? undefined : list[op.pick % list.length];
              let named: ObservedMatch | undefined;
              if (op.ref === 'current') named = currentOf(op.t);
              else if (op.ref === 'previous') named = pickFrom(own.filter((m) => m.endedAt !== null));
              else if (op.ref === 'foreign')
                named = pickFrom([...observed.values()].filter((m) => !m.testers.includes(op.t)));
              const matchId = named?.matchId ?? `unknown-${op.pick}`;

              const valid =
                named !== undefined &&
                named.testers.includes(op.t) &&
                (named.endedAt === null || time - named.endedAt <= REPORT_WINDOW_MS);
              const before = currentOf(op.t);
              const beforeView = matchmaker.currentMatch(op.t);
              const beforeGen = beforeView?.gen;
              const blocksBefore = sortRows(blocks());
              const reportsBefore = sortRows(reports());

              executed = [];
              const result =
                op.reason === null ? service.block(op.t, matchId) : service.report(op.t, matchId, op.reason);
              const commands = executed;
              observe(commands);

              if (!valid || named === undefined) {
                // R12.4: rejected, nothing stored, nothing changed.
                expect(result).toEqual({ ok: false, error: 'unknown-match' });
                expect(commands).toEqual([]);
                expect(sortRows(blocks())).toEqual(blocksBefore);
                expect(sortRows(reports())).toEqual(reportsBefore);
                expect(matchmaker.currentMatch(op.t)?.matchId).toBe(before?.matchId);
                break;
              }

              // R12.10: the target is the other Tester of the named Match.
              const target = partnerIn(named, op.t);
              const key = pairKey(op.t, target);
              const blockRows = blocks().filter((b) => b.pair_key === key);
              expect(blockRows).toHaveLength(1);
              const blockRow = blockRows[0] as BlockRow;
              expect([blockRow.blocker_id, blockRow.blocked_id].sort()).toEqual([op.t, target].sort());
              // At most this one new Block row, and only for the resolved pair.
              const newBlocks = sortRows(blocks()).filter((r) => !blocksBefore.includes(r));
              expect(newBlocks.every((r) => (JSON.parse(r) as BlockRow).pair_key === key)).toBe(true);
              expect(newBlocks.length).toBeLessThanOrEqual(1);

              // A block stores no Report; a report stores exactly one for the resolved pair.
              const expectedReports =
                op.reason === null
                  ? reportsBefore
                  : [
                      ...reportsBefore,
                      JSON.stringify({ reporter_id: op.t, reported_id: target, match_id: matchId, reason: op.reason }),
                    ].sort();
              expect(sortRows(reports())).toEqual(expectedReports);

              const endsCurrent = before !== undefined && partnerIn(before, op.t) === target;
              expect(result).toEqual({ ok: true, ended: endsCurrent });
              if (endsCurrent) {
                // R12.1, R12.2, R12.11: the Current_Match ends for both, requester requeued.
                expect(commands).toContainEqual({
                  type: 'match-ended',
                  testerId: op.t,
                  matchId: before.matchId,
                  reason: 'blocked',
                });
                expect(commands).toContainEqual({ type: 'partner-left', testerId: target, matchId: before.matchId });
                expect(commands).toContainEqual({ type: 'searching', testerId: op.t });
                expect(observed.get(before.matchId)?.endedAt).toBe(time);
                // The blocked pair is never matched again (R6.3).
                expect(matchmaker.currentMatch(op.t)?.matchId).not.toBe(before.matchId);
                const after = matchmaker.currentMatch(op.t);
                if (after) expect([after.a, after.b]).not.toContain(target);
              } else {
                // R12.9: the Current_Match keeps running untouched.
                expect(commands).toEqual([]);
                expect(matchmaker.currentMatch(op.t)?.matchId).toBe(before?.matchId);
                expect(matchmaker.currentMatch(op.t)?.gen).toBe(beforeGen);
              }
              break;
            }
          }
        }
      }),
      { numRuns: 150 },
    );
  }, 120_000);
});
