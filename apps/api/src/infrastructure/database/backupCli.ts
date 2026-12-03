/**
 * `pnpm --filter @josschat/api db:backup` entry point.
 *
 * Writes a verified backup of the Live_Database into JOSSCHAT_BACKUP_DIR and
 * prints its file name, size and check result. Output never contains paths.
 * Exit codes: 0 success, 1 failure, 2 usage.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvSource } from '../config';
import { acquireShared, LockRefusedError, type LockHandle } from '../lockFile';
import { lockDepsFromEnv } from '../lockEnv';
import { openDatabase, type DatabaseHandle, type OpenDatabaseOptions } from './client';
import { MIGRATIONS_FOLDER } from './migrate';
import { getSchemaState, newerSchemaMessage } from './pendingMigrations';
import { BUSY_MESSAGE, createBackupFile, isBusyError, loadToolEnv, ToolError } from './tools';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export interface BackupCliDeps {
  readonly openDatabase: (file: string, options: OpenDatabaseOptions) => DatabaseHandle;
  readonly migrationsFolder: string;
  readonly now: () => Date;
  readonly out: (message: string) => void;
  readonly err: (message: string) => void;
}

const defaultDeps: BackupCliDeps = {
  openDatabase,
  migrationsFolder: MIGRATIONS_FOLDER,
  now: () => new Date(),
  out: (message) => console.log(message),
  err: (message) => console.error(message),
};

export function run(
  argv: readonly string[],
  env: EnvSource,
  deps: Partial<BackupCliDeps> = {},
): number {
  const d: BackupCliDeps = { ...defaultDeps, ...deps };

  if (argv.length > 0) {
    d.err('Usage: db:backup');
    return EXIT_USAGE;
  }

  let lock: LockHandle | undefined;
  try {
    const toolEnv = loadToolEnv(env, { needsBackupDir: true });

    lock = acquireShared(toolEnv.databaseFile, 'backup', lockDepsFromEnv(env));

    const handle = d.openDatabase(toolEnv.databaseFile, { mode: 'readonly' });
    try {
      if (getSchemaState(handle.db, d.migrationsFolder).kind === 'newer') {
        d.err(newerSchemaMessage());
        return EXIT_FAILURE;
      }
    } finally {
      handle.close();
    }

    // createBackupFile runs the Integrity_Check and deletes the file on failure,
    // so reaching this line means the check passed.
    const backup = createBackupFile(toolEnv.databaseFile, toolEnv.backupDir, 'backup', d.now());
    d.out(`Backup created: ${backup.name}`);
    d.out(`Size: ${backup.bytes} bytes`);
    d.out('Integrity check: OK');
    return EXIT_OK;
  } catch (error) {
    d.err(
      error instanceof LockRefusedError || error instanceof ToolError
        ? error.message
        : isBusyError(error)
          ? BUSY_MESSAGE
          : 'Backup failed; no backup file was kept.',
    );
    return EXIT_FAILURE;
  } finally {
    lock?.release();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2), process.env);
}
