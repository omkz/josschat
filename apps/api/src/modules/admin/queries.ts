/**
 * Read-only Admin_API queries: dashboard statistics, the Tester list and the
 * report list. Pure functions over the database and in-process registry and
 * Matchmaker state; no HTTP concerns and no writes.
 */
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../infrastructure/database/client';
import { report, user } from '../../infrastructure/database/schema';
import { TESTER_ROLE } from '../auth/auth';
import type { Matchmaker } from '../matchmaking/matchmaker';
import { listReports } from '../moderation/repository';
import type { ConnectionRegistry } from '../signaling/registry';
import { getAttestationStatus } from '../users/service';

export type AccountStatus = 'enabled' | 'disabled';

export interface DashboardStats {
  readonly totalTesters: number;
  readonly onlineTesters: number;
  readonly searchingTesters: number;
  readonly activeMatches: number;
  readonly disabledTesters: number;
  readonly totalReports: number;
}

export interface StatsDependencies {
  readonly db: AppDatabase;
  readonly registry: Pick<ConnectionRegistry, 'testerIds'>;
  readonly matchmaker: Pick<Matchmaker, 'queuedTesters' | 'activeMatches'>;
  readonly now: () => Date;
}

/** Same rule as `isAccountEnabled`: an expired ban no longer disables the account. */
function statusOf(banned: boolean | null, banExpires: Date | null, now: Date): AccountStatus {
  if (banned !== true) return 'enabled';
  return banExpires !== null && banExpires.getTime() <= now.getTime() ? 'enabled' : 'disabled';
}

/** The subset of `ids` whose stored role is exactly `user`. */
function testerIdSet(db: AppDatabase, ids: readonly string[]): Set<string> {
  const unique = [...new Set(ids)];
  const result = new Set<string>();
  // Chunked to stay below SQLite's bound-parameter limit.
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = db
      .select({ id: user.id })
      .from(user)
      .where(and(inArray(user.id, chunk), eq(user.role, TESTER_ROLE)))
      .all();
    for (const row of rows) result.add(row.id);
  }
  return result;
}

export function computeStats(deps: StatsDependencies): DashboardStats {
  const { db, registry, matchmaker, now } = deps;
  const at = now();
  const testers = db
    .select({ banned: user.banned, banExpires: user.banExpires })
    .from(user)
    .where(eq(user.role, TESTER_ROLE))
    .all();
  const disabledTesters = testers.filter((row) => statusOf(row.banned, row.banExpires, at) === 'disabled').length;
  const totalReports = db.select({ n: count() }).from(report).get()?.n ?? 0;

  const online = registry.testerIds();
  const queued = matchmaker.queuedTesters().map((entry) => entry.testerId);
  const matches = matchmaker.activeMatches();
  const known = testerIdSet(db, [...online, ...queued, ...matches.flatMap((match) => [match.a, match.b])]);

  return {
    totalTesters: testers.length,
    onlineTesters: online.filter((id) => known.has(id)).length,
    searchingTesters: queued.filter((id) => known.has(id)).length,
    activeMatches: matches.filter((match) => known.has(match.a) && known.has(match.b)).length,
    disabledTesters,
    totalReports,
  };
}

export interface UserListRow {
  readonly id: string;
  readonly email: string;
  readonly createdAt: Date;
  readonly status: AccountStatus;
  readonly online: boolean;
  readonly attestation: { readonly current: boolean };
}

export interface ListTestersOptions {
  readonly q?: string;
  readonly limit?: number;
}

export const DEFAULT_USER_LIST_LIMIT = 50;

/** Escapes LIKE wildcards and the escape character itself so `q` matches literally. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Testers only (role `user`), newest first; `q` is a literal case-insensitive email substring. */
export function listTesters(
  db: AppDatabase,
  registry: Pick<ConnectionRegistry, 'isOnline'>,
  now: Date,
  options: ListTestersOptions = {},
): UserListRow[] {
  const { q, limit = DEFAULT_USER_LIST_LIMIT } = options;
  const roleFilter = eq(user.role, TESTER_ROLE);
  const where =
    q === undefined || q === ''
      ? roleFilter
      : and(roleFilter, sql`${user.email} like ${`%${escapeLike(q)}%`} escape '\\'`);
  const rows = db
    .select({
      id: user.id,
      email: user.email,
      createdAt: user.createdAt,
      banned: user.banned,
      banExpires: user.banExpires,
    })
    .from(user)
    .where(where)
    .orderBy(desc(user.createdAt), desc(user.id))
    .limit(limit)
    .all();
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    createdAt: row.createdAt,
    status: statusOf(row.banned, row.banExpires, now),
    online: registry.isOnline(row.id),
    attestation: { current: getAttestationStatus(db, row.id).current },
  }));
}

export interface ReportRow {
  readonly id: string;
  readonly createdAt: Date;
  readonly reporter: { readonly id: string; readonly email: string };
  readonly reported: {
    readonly id: string;
    readonly email: string;
    readonly role: string | null;
    readonly status: AccountStatus;
  };
  readonly matchId: string;
  readonly reason: string;
}

/** Maps the extended `listReports` result; there is no separate report query. */
export function listReportRows(db: AppDatabase, now: Date, limit?: number): ReportRow[] {
  return listReports(db, limit).map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    reporter: { id: row.reporterId, email: row.reporterEmail },
    reported: {
      id: row.reportedId,
      email: row.reportedEmail,
      role: row.reportedRole,
      status: statusOf(row.reportedBanned, row.reportedBanExpires, now),
    },
    matchId: row.matchId,
    reason: row.reason,
  }));
}
