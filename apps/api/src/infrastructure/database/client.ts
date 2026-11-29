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

export function openDatabase(file: string): DatabaseHandle {
  const sqlite = new Database(file);
  try {
    sqlite.pragma('journal_mode = WAL');
    sqlite.pragma('foreign_keys = ON');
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
