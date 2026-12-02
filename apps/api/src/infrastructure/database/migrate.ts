/**
 * Applies the versioned Drizzle migrations in `apps/api/drizzle/` (R2.2).
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import type { AppDatabase } from './client';

/** Absolute path of the generated migrations folder. */
export const MIGRATIONS_FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), '../../../drizzle');

/** Command developers run to apply pending migrations. */
export const MIGRATE_COMMAND = 'pnpm --filter @josschat/api db:migrate';

/** Command that creates and migrates a new database file. */
export const INIT_COMMAND = `${MIGRATE_COMMAND} --init`;

/** Applies every pending migration in order; already-applied ones are skipped. */
export function runMigrations(db: AppDatabase, migrationsFolder: string = MIGRATIONS_FOLDER): void {
  migrate(db, { migrationsFolder });
}
