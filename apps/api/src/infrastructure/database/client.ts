/**
 * SQLite connection (better-sqlite3) wrapped in Drizzle.
 *
 * Every connection enables foreign keys (SQLite leaves them off by default)
 * and WAL journaling for concurrent reads while the API writes.
 */
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema';

export type AppDatabase = BetterSQLite3Database<typeof schema>;

export interface DatabaseHandle {
  readonly db: AppDatabase;
  readonly sqlite: Database.Database;
  /** Closes the underlying connection. Safe to call more than once. */
  close(): void;
}

/** How long a connection waits on a locked database before SQLITE_BUSY. */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * - `existing` (default): the file must exist; a missing path throws and creates nothing.
 * - `create`: creates the file when missing. Only for initialization and tests.
 * - `readonly`: the file must exist; no writes, no journal mode change.
 */
export type OpenMode = 'existing' | 'create' | 'readonly';

export interface OpenDatabaseOptions {
  readonly mode?: OpenMode;
}

export function openDatabase(file: string, options: OpenDatabaseOptions = {}): DatabaseHandle {
  const mode = options.mode ?? 'existing';
  const sqlite = new Database(
    file,
    mode === 'create'
      ? { timeout: BUSY_TIMEOUT_MS }
      : mode === 'readonly'
        ? { readonly: true, fileMustExist: true, timeout: BUSY_TIMEOUT_MS }
        : { fileMustExist: true, timeout: BUSY_TIMEOUT_MS },
  );
  try {
    if (mode !== 'readonly') sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
    if (mode === 'readonly') sqlite.pragma('query_only = ON');
  } catch (error) {
    sqlite.close();
    throw error;
  }
  const db = drizzle(sqlite, { schema });
  return {
    db,
    sqlite,
    close: () => {
      if (sqlite.open) sqlite.close();
    },
  };
}
