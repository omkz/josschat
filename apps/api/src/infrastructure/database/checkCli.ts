/**
 * `pnpm --filter @josschat/api db:check` entry point.
 *
 * Runs the Integrity_Check on a Snapshot of the Live_Database. Prints `OK` or
 * the problem counts per table; never row data or paths.
 * Exit codes: 0 OK, 1 problems or failure, 2 usage.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvSource } from '../config';
import { acquireShared, LockRefusedError, type LockHandle } from '../lockFile';
import { lockDepsFromEnv } from '../lockEnv';
import { openDatabase, type DatabaseHandle, type OpenDatabaseOptions } from './client';
import { MIGRATIONS_FOLDER } from './migrate';
import { getSchemaState, newerSchemaMessage } from './pendingMigrations';
import { BUSY_MESSAGE, checkLiveDatabase, isBusyError, loadToolEnv, ToolError } from './tools';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export interface CheckCliDeps {
  readonly openDatabase: (file: string, options: OpenDatabaseOptions) => DatabaseHandle;
  readonly migrationsFolder: string;
  readonly out: (message: string) => void;
  readonly err: (message: string) => void;
}

const defaultDeps: CheckCliDeps = {
  openDatabase,
  migrationsFolder: MIGRATIONS_FOLDER,
  out: (message) => console.log(message),
  err: (message) => console.error(message),
};

export function run(
  argv: readonly string[],
  env: EnvSource,
  deps: Partial<CheckCliDeps> = {},
): number {
  const d: CheckCliDeps = { ...defaultDeps, ...deps };

  if (argv.length > 0) {
    d.err('Usage: db:check');
    return EXIT_USAGE;
  }

  let lock: LockHandle | undefined;
  try {
    const toolEnv = loadToolEnv(env, { needsBackupDir: false });

    lock = acquireShared(toolEnv.databaseFile, 'check', lockDepsFromEnv(env));

    const handle = d.openDatabase(toolEnv.databaseFile, { mode: 'readonly' });
    try {
      if (getSchemaState(handle.db, d.migrationsFolder).kind === 'newer') {
        d.err(newerSchemaMessage());
        return EXIT_FAILURE;
      }
    } finally {
      handle.close();
    }

    const result = checkLiveDatabase(toolEnv.databaseFile);
    if (result.ok) {
      d.out('OK');
      return EXIT_OK;
    }
    d.err('Database check found problems:');
    if (result.integrityProblems > 0) d.err(`integrity_check: ${result.integrityProblems} problem(s)`);
    for (const [table, count] of result.foreignKeyProblems) {
      d.err(`foreign key violations in ${table}: ${count}`);
    }
    return EXIT_FAILURE;
  } catch (error) {
    d.err(
      error instanceof LockRefusedError || error instanceof ToolError
        ? error.message
        : isBusyError(error)
          ? BUSY_MESSAGE
          : 'Database check failed.',
    );
    return EXIT_FAILURE;
  } finally {
    lock?.release();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2), process.env);
}
