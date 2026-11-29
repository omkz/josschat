/**
 * `pnpm --filter @josschat/api db:migrate` entry point.
 *
 * Reads only JOSSCHAT_DATABASE_FILE, so migrations can run before the other
 * API secrets are configured. Prints the target path, never other env values.
 */
import { openDatabase } from './client';
import { runMigrations } from './migrate';

const file = process.env['JOSSCHAT_DATABASE_FILE']?.trim() ?? '';
if (file === '') {
  console.error('JOSSCHAT_DATABASE_FILE: missing (required)');
  process.exit(1);
}

const handle = openDatabase(file);
try {
  runMigrations(handle.db);
  console.log(`Migrations applied to ${file}`);
} catch (error) {
  console.error('Migration failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  handle.close();
}
