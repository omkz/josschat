/**
 * `pnpm --filter @josschat/api db:restore <backup-file> [--yes]` entry point.
 *
 * Without --yes it validates the Backup_File and prints what would happen.
 * With --yes it takes the exclusive Database_Lock, writes a Restore_Safety_Backup
 * and replaces the Database_File. Output names base names and variables only.
 * Exit codes: 0 success, 1 failure, 2 usage.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvSource } from '../config';
import { acquireExclusive, LockRefusedError, type LockHandle } from '../lockFile';
import { lockDepsFromEnv } from '../lockEnv';
import { MIGRATE_COMMAND, MIGRATIONS_FOLDER } from './migrate';
import {
  loadToolEnv,
  restoreDatabase,
  ToolError,
  validateRestoreSource,
  type RestoreOptions,
  type RestoreResult,
  type RestoreSourceInfo,
} from './tools';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export interface RestoreCliDeps {
  readonly migrationsFolder: string;
  readonly now: () => Date;
  readonly out: (message: string) => void;
  readonly err: (message: string) => void;
}

const defaultDeps: RestoreCliDeps = {
  migrationsFolder: MIGRATIONS_FOLDER,
  now: () => new Date(),
  out: (message) => console.log(message),
  err: (message) => console.error(message),
};

const USAGE = 'Usage: db:restore <backup-file> [--yes]';

function schemaLabel(info: RestoreSourceInfo): string {
  return info.schema.kind === 'pending' ? `pending (${info.schema.pending.length} migration(s) to apply)` : info.schema.kind;
}

function printRestoredWarning(result: RestoreResult, d: RestoreCliDeps): void {
  if (result.schema.kind === 'pending') {
    d.out(`The restored database has pending migrations. Run \`${MIGRATE_COMMAND}\` before starting the API.`);
  }
  d.out('WARNING: the database now has the state of the Backup_File:');
  d.out('- Sessions that were revoked since then are valid again.');
  d.out('- Testers that were removed since then are back.');
  d.out('- Password changes since then are undone.');
  d.out('- Reports, Blocks and attestations created since then exist only in the Restore_Safety_Backup.');
  d.out('Review Testers and Sessions with the Operator_Script before starting the API.');
}

export function run(
  argv: readonly string[],
  env: EnvSource,
  deps: Partial<RestoreCliDeps> = {},
): number {
  const d: RestoreCliDeps = { ...defaultDeps, ...deps };

  const flags = argv.filter((arg) => arg.startsWith('-'));
  const positional = argv.filter((arg) => !arg.startsWith('-'));
  if (positional.length !== 1 || flags.some((flag) => flag !== '--yes') || flags.length > 1) {
    d.err(USAGE);
    return EXIT_USAGE;
  }
  const confirmed = flags.length === 1;
  const source = resolve(positional[0] as string);

  let lock: LockHandle | undefined;
  try {
    // Disaster recovery: the Database_File may be missing; then no safety backup is made.
    const base = loadToolEnv(env, { needsBackupDir: false, allowMissingDatabase: true });
    const targetExists = existsSync(base.databaseFile);
    const toolEnv = targetExists ? loadToolEnv(env, { needsBackupDir: true }) : base;

    const info = validateRestoreSource(source, d.migrationsFolder, base.databaseFile);

    if (!confirmed) {
      d.out(`Backup file: ${info.name}`);
      d.out(`Size: ${info.bytes} bytes`);
      d.out(`Schema state: ${schemaLabel(info)}`);
      d.out('Target: JOSSCHAT_DATABASE_FILE');
      d.out(
        targetExists
          ? 'Dry run: nothing was changed. A Restore_Safety_Backup of the current database would be made first.'
          : 'Dry run: nothing was changed. The database file does not exist; no safety backup would be made.',
      );
      d.out('Stop the API and every other process using the database, then repeat with --yes.');
      return EXIT_OK;
    }

    lock = acquireExclusive(toolEnv.databaseFile, 'restore', lockDepsFromEnv(env));
    const options: RestoreOptions = {
      source,
      databaseFile: toolEnv.databaseFile,
      backupDir: toolEnv.backupDir,
      migrationsFolder: d.migrationsFolder,
      now: d.now(),
    };
    const result = restoreDatabase(options);

    d.out(`Restored from: ${info.name}`);
    if (result.safetyBackup !== undefined) d.out(`Restore_Safety_Backup: ${result.safetyBackup}`);
    printRestoredWarning(result, d);
    return EXIT_OK;
  } catch (error) {
    d.err(
      error instanceof LockRefusedError || error instanceof ToolError
        ? error.message
        : 'Restore failed. Run db:check on the database before starting the API.',
    );
    return EXIT_FAILURE;
  } finally {
    lock?.release();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2), process.env);
}
