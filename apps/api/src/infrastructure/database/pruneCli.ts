/**
 * `pnpm --filter @josschat/api db:prune` entry point.
 *
 * Deletes expired Sessions (older than 7 days past expiry) and expired
 * Verifications, and prints the deleted count per table. Reports, Blocks and
 * attestations are never touched. Exit codes: 0 success, 1 failure, 2 usage.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvSource } from '../config';
import { acquireShared, LockRefusedError, type LockHandle } from '../lockFile';
import { lockDepsFromEnv } from '../lockEnv';
import { openDatabase, type DatabaseHandle, type OpenDatabaseOptions } from './client';
import { MIGRATIONS_FOLDER } from './migrate';
import { getSchemaState, newerSchemaMessage } from './pendingMigrations';
import { BUSY_MESSAGE, isBusyError, loadToolEnv, pruneExpired, ToolError } from './tools';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export interface PruneCliDeps {
  readonly openDatabase: (file: string, options: OpenDatabaseOptions) => DatabaseHandle;
  readonly migrationsFolder: string;
  readonly now: () => Date;
  readonly out: (message: string) => void;
  readonly err: (message: string) => void;
}

const defaultDeps: PruneCliDeps = {
  openDatabase,
  migrationsFolder: MIGRATIONS_FOLDER,
  now: () => new Date(),
  out: (message) => console.log(message),
  err: (message) => console.error(message),
};

export function run(
  argv: readonly string[],
  env: EnvSource,
  deps: Partial<PruneCliDeps> = {},
): number {
  const d: PruneCliDeps = { ...defaultDeps, ...deps };

  if (argv.length > 0) {
    d.err('Usage: db:prune');
    return EXIT_USAGE;
  }

  let lock: LockHandle | undefined;
  try {
    const toolEnv = loadToolEnv(env, { needsBackupDir: false });

    lock = acquireShared(toolEnv.databaseFile, 'prune', lockDepsFromEnv(env));

    const handle = d.openDatabase(toolEnv.databaseFile, { mode: 'existing' });
    try {
      const state = getSchemaState(handle.db, d.migrationsFolder);
      if (state.kind === 'newer') {
        d.err(newerSchemaMessage());
        return EXIT_FAILURE;
      }
      const result = pruneExpired(handle.db, d.now());
      d.out(`Pruned session: ${result.sessions}`);
      d.out(`Pruned verification: ${result.verifications}`);
      return EXIT_OK;
    } finally {
      handle.close();
    }
  } catch (error) {
    d.err(
      error instanceof LockRefusedError || error instanceof ToolError
        ? error.message
        : isBusyError(error)
          ? BUSY_MESSAGE
          : 'Prune failed; nothing was deleted.',
    );
    return EXIT_FAILURE;
  } finally {
    lock?.release();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2), process.env);
}
