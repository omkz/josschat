/**
 * Startup check for unapplied migrations (R2.3).
 *
 * Mirrors the decision rule of the drizzle-orm 0.45 SQLite migrator
 * (`SQLiteSyncDialect.migrate`): it reads the newest `__drizzle_migrations` row
 * by `created_at` and applies every journal entry whose `when` (folderMillis)
 * is greater than that value. Drizzle stores a hash per row but does not
 * compare it, so neither does this check. Using the same rule guarantees that
 * "pending" here means exactly "would run on the next `db:migrate`".
 *
 * Read-only: unlike `migrate()`, it never creates the migrations table.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import type { AppDatabase } from './client';
import { MIGRATE_COMMAND } from './migrate';

/** Table name drizzle-orm uses when no `migrationsTable` option is given. */
export const DRIZZLE_MIGRATIONS_TABLE = '__drizzle_migrations';

export interface JournalEntry {
  readonly tag: string;
  /** Migration creation time in ms; Drizzle stores it as `created_at`. */
  readonly when: number;
}

/** Reads `meta/_journal.json` from a Drizzle migrations folder. */
export function readJournal(migrationsFolder: string): JournalEntry[] {
  const raw: unknown = JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8'));
  const entries = (raw as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) throw new Error('Invalid migrations journal: missing entries');
  return entries.map((entry: unknown) => {
    const { tag, when } = (entry ?? {}) as { tag?: unknown; when?: unknown };
    if (typeof tag !== 'string' || typeof when !== 'number' || !Number.isFinite(when)) {
      throw new Error('Invalid migrations journal entry');
    }
    return { tag, when };
  });
}

/**
 * Returns the journal entries the Drizzle migrator would still apply, in
 * journal order. A missing migrations table means every entry is pending.
 */
export function findPendingMigrations(db: AppDatabase, migrationsFolder: string): JournalEntry[] {
  const journal = readJournal(migrationsFolder);

  const tableExists = db.get<{ found: number } | undefined>(
    sql`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ${DRIZZLE_MIGRATIONS_TABLE}`,
  );
  if (!tableExists) return journal;

  const last = db.get<{ created_at: number | string | null } | undefined>(
    sql`SELECT created_at FROM ${sql.identifier(DRIZZLE_MIGRATIONS_TABLE)} ORDER BY created_at DESC LIMIT 1`,
  );
  if (!last) return journal;

  const lastApplied = Number(last.created_at);
  return journal.filter((entry) => lastApplied < entry.when);
}

export type SchemaState =
  | { kind: 'empty' }
  | { kind: 'current' }
  | { kind: 'pending'; pending: JournalEntry[] }
  | { kind: 'newer' };

/**
 * Classifies the database against the migrations folder.
 * `empty`: no migrations table and no user tables. `newer`: the newest applied
 * `created_at` is above the newest journal `when`. Read-only.
 */
export function getSchemaState(db: AppDatabase, migrationsFolder: string): SchemaState {
  const journal = readJournal(migrationsFolder);
  const tableExists = db.get<{ found: number } | undefined>(
    sql`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ${DRIZZLE_MIGRATIONS_TABLE}`,
  );
  if (!tableExists) {
    const userTable = db.get<{ found: number } | undefined>(
      sql`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' LIMIT 1`,
    );
    return userTable ? { kind: 'pending', pending: journal } : { kind: 'empty' };
  }

  const last = db.get<{ created_at: number | string | null } | undefined>(
    sql`SELECT created_at FROM ${sql.identifier(DRIZZLE_MIGRATIONS_TABLE)} ORDER BY created_at DESC LIMIT 1`,
  );
  if (last) {
    const newestJournal = journal.reduce((max, entry) => Math.max(max, entry.when), -Infinity);
    if (Number(last.created_at) > newestJournal) return { kind: 'newer' };
  }

  const pending = findPendingMigrations(db, migrationsFolder);
  return pending.length > 0 ? { kind: 'pending', pending } : { kind: 'current' };
}

/** Error for a database whose schema is ahead of the code. Names no paths. */
export function newerSchemaMessage(): string {
  return (
    'Database is newer than the code: it has applied migrations this version does not know. ' +
    'Update the application code, or restore a Backup_File made by this version. No changes were made.'
  );
}

/**
 * Startup error for pending migrations (R2.3). Names the migration command and
 * the pending tags only, never paths or secrets.
 */
export function pendingMigrationsMessage(pending: readonly JournalEntry[]): string {
  return (
    `Database has ${pending.length} pending migration(s): ${pending.map((m) => m.tag).join(', ')}. ` +
    `Run \`${MIGRATE_COMMAND}\` and start the API again.`
  );
}
