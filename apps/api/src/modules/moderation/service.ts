/**
 * Report/block service (design "Report/block flow", R12.1, R12.2, R12.4,
 * R12.5, R12.9 to R12.11).
 *
 * 1. Resolve the target from the Match_ID through the Matchmaker's
 *    Match_History; unknown or expired → `unknown-match`, nothing stored.
 * 2. Reports only: apply the per-Tester report rate limit.
 * 3. Store the Block (and the Report) in one transaction.
 * 4. Ask the Matchmaker to end the Current_Match. It does so only when the
 *    target is the Current_Match partner, and the returned commands are executed
 *    by the signaling layer (partner-left, requeue).
 *
 * Results carry no partner identifier (R12.6).
 */
import { REPORT_RATE_LIMIT, type ReportReason } from '@josschat/shared';
import type { AppDatabase } from '../../infrastructure/database/client';
import { createFixedWindowLimiter, type FixedWindowLimiter } from '../auth/signInLimiter';
import type { Matchmaker, MatchmakerCommand } from '../matchmaking/matchmaker';
import { storeModeration } from './repository';

export type ModerationResult =
  | { readonly ok: true; readonly ended: boolean }
  | { readonly ok: false; readonly error: 'unknown-match' | 'rate-limited' };

export interface ModerationService {
  report(testerId: string, matchId: string, reason: ReportReason): ModerationResult;
  block(testerId: string, matchId: string): ModerationResult;
}

export interface ModerationServiceOptions {
  readonly db: AppDatabase;
  readonly matchmaker: Pick<Matchmaker, 'resolveReportTarget' | 'endForBlock'>;
  /** Executes Matchmaker commands (signaling dispatcher `execute`). */
  readonly execute: (commands: readonly MatchmakerCommand[]) => void;
  /** Injected wall clock in milliseconds. */
  readonly now?: () => number;
  /** Per-Tester report limiter; defaults to REPORT_RATE_LIMIT in memory. */
  readonly reportLimiter?: FixedWindowLimiter;
}

/** Upper bound on Testers tracked by the report limiter (the cohort is far smaller). */
export const REPORT_LIMITER_MAX_KEYS = 10_000;

export function createReportLimiter(now: () => number = Date.now): FixedWindowLimiter {
  return createFixedWindowLimiter({ ...REPORT_RATE_LIMIT, maxKeys: REPORT_LIMITER_MAX_KEYS, now });
}

export function createModerationService(options: ModerationServiceOptions): ModerationService {
  const { db, matchmaker, execute, now = Date.now } = options;
  const reportLimiter = options.reportLimiter ?? createReportLimiter(now);

  function handle(testerId: string, matchId: string, reason: ReportReason | undefined): ModerationResult {
    const time = now();
    const target = matchmaker.resolveReportTarget(testerId, matchId, time);
    if (target === null) return { ok: false, error: 'unknown-match' };
    if (reason !== undefined && !reportLimiter.consume(testerId).allowed) {
      return { ok: false, error: 'rate-limited' };
    }
    // Stored before the Match ends, so the pairing that follows already sees the Block (R6.3).
    storeModeration(db, { actorId: testerId, targetId: target.partnerId, matchId, reason, now: new Date(time) });
    const commands = matchmaker.endForBlock(testerId, target.partnerId);
    execute(commands);
    return { ok: true, ended: commands.length > 0 };
  }

  return {
    report: (testerId, matchId, reason) => handle(testerId, matchId, reason),
    block: (testerId, matchId) => handle(testerId, matchId, undefined),
  };
}
