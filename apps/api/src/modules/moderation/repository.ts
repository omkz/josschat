/**
 * Moderation storage (R12.1 to R12.3, R12.8, R6.3): Blocks keyed by the
 * canonical pair key and metadata-only Reports. Synchronous better-sqlite3
 * calls, so the Matchmaker's `isBlocked` predicate can read Blocks during
 * pairing. The listing and removal functions back the Operator_Script.
 */
import { randomUUID } from 'node:crypto';
import type { ReportReason } from '@josschat/shared';
import { desc, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { AppDatabase } from '../../infrastructure/database/client';
import { block, report, user } from '../../infrastructure/database/schema';
import { pairKey } from '../matchmaking/pairKey';

export interface ModerationRecord {
  /** The requesting Tester (blocker and, for a report, reporter). */
  readonly actorId: string;
  /** The Tester resolved server-side from the Match_History (R12.10). */
  readonly targetId: string;
  readonly matchId: string;
  /** Present for a report; a block stores no Report. */
  readonly reason?: ReportReason;
  readonly now: Date;
}

/**
 * Stores the Block for the pair and, with a `reason`, the Report, in one
 * transaction. A Block that already exists for the pair (from either side) is
 * kept as is, so repeated blocks are idempotent.
 */
export function storeModeration(db: AppDatabase, record: ModerationRecord): void {
  const { actorId, targetId, matchId, reason, now } = record;
  db.transaction((tx) => {
    tx.insert(block)
      .values({ id: randomUUID(), blockerId: actorId, blockedId: targetId, pairKey: pairKey(actorId, targetId), createdAt: now })
      .onConflictDoNothing({ target: block.pairKey })
      .run();
    if (reason !== undefined) {
      tx.insert(report)
        .values({ id: randomUUID(), reporterId: actorId, reportedId: targetId, matchId, reason, createdAt: now })
        .run();
    }
  });
}

/** True when a Block exists for the canonical `key` (either Tester blocked the other). */
export function isPairBlocked(db: AppDatabase, key: string): boolean {
  return db.select({ id: block.id }).from(block).where(eq(block.pairKey, key)).get() !== undefined;
}

/** Default and maximum number of Reports one `listReports` call returns. */
export const DEFAULT_REPORT_LIST_LIMIT = 50;
export const MAX_REPORT_LIST_LIMIT = 1000;

/** Operator-only view of one Report: metadata, no media and no other account data (R12.3, R12.8). */
export interface ReportListing {
  readonly id: string;
  readonly reporterId: string;
  readonly reportedId: string;
  readonly reportedRole: string | null;
  /** Raw ban flag and expiry of the reported account; derive "enabled" with the `isAccountEnabled` rule. */
  readonly reportedBanned: boolean | null;
  readonly reportedBanExpires: Date | null;
  readonly createdAt: Date;
  readonly reporterEmail: string;
  readonly reportedEmail: string;
  readonly matchId: string;
  readonly reason: string;
}

const reporterUser = alias(user, 'reporter_user');
const reportedUser = alias(user, 'reported_user');

/** Newest Reports first, at most `limit` (an integer from 1 to MAX_REPORT_LIST_LIMIT). */
export function listReports(db: AppDatabase, limit: number = DEFAULT_REPORT_LIST_LIMIT): ReportListing[] {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REPORT_LIST_LIMIT) {
    throw new RangeError(`limit must be an integer from 1 to ${MAX_REPORT_LIST_LIMIT}`);
  }
  return db
    .select({
      id: report.id,
      reporterId: report.reporterId,
      reportedId: report.reportedId,
      reportedRole: reportedUser.role,
      reportedBanned: reportedUser.banned,
      reportedBanExpires: reportedUser.banExpires,
      createdAt: report.createdAt,
      reporterEmail: reporterUser.email,
      reportedEmail: reportedUser.email,
      matchId: report.matchId,
      reason: report.reason,
    })
    .from(report)
    .innerJoin(reporterUser, eq(report.reporterId, reporterUser.id))
    .innerJoin(reportedUser, eq(report.reportedId, reportedUser.id))
    .orderBy(desc(report.createdAt), desc(report.id))
    .limit(limit)
    .all();
}

/** The id of the account with this (already normalized) email, or null. */
export function findUserIdByEmail(db: AppDatabase, email: string): string | null {
  return db.select({ id: user.id }).from(user).where(eq(user.email, email)).get()?.id ?? null;
}

/**
 * Removes the Block between two Testers, whichever side blocked, through the
 * canonical pair key. Returns false when no Block exists for the pair.
 */
export function removeBlock(db: AppDatabase, userIdA: string, userIdB: string): boolean {
  return db.delete(block).where(eq(block.pairKey, pairKey(userIdA, userIdB))).run().changes > 0;
}
