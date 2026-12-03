/**
 * `pnpm --filter @josschat/api db:migrate [--init]` entry point.
 *
 * Reads only NODE_ENV and JOSSCHAT_DATABASE_FILE, so migrations can run before
 * the other API secrets are configured. Output never contains the database
 * path or other env values. Exit codes: 0 success, 1 failure, 2 usage.
 *
 * - Without `--init` the database file must exist (`existing` mode).
 * - With `--init` the file must not exist; it is created and migrated.
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRuntimeMode, validateDatabaseFilePath, type EnvSource } from '../config';
import { acquireExclusive, LockRefusedError, type LockHandle } from '../lockFile';
import { lockDepsFromEnv } from '../lockEnv';
import { openDatabase, type DatabaseHandle, type OpenDatabaseOptions } from './client';
import { INIT_COMMAND, MIGRATIONS_FOLDER, runMigrations } from './migrate';
import { getSchemaState, newerSchemaMessage } from './pendingMigrations';
import { createBackupFile, loadToolEnv, ToolError } from './tools';

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export interface MigrateCliDeps {
  readonly openDatabase: (file: string, options: OpenDatabaseOptions) => DatabaseHandle;
  readonly migrationsFolder: string;
  readonly pathExists: (path: string) => boolean;
  readonly isDirectory: (path: string) => boolean;
  readonly now: () => Date;
  readonly out: (message: string) => void;
  readonly err: (message: string) => void;
}

const defaultDeps: MigrateCliDeps = {
  openDatabase,
  migrationsFolder: MIGRATIONS_FOLDER,
  pathExists: existsSync,
  isDirectory: (path) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  now: () => new Date(),
  out: (message) => console.log(message),
  err: (message) => console.error(message),
};

const USAGE = 'Usage: db:migrate [--init]';

const SQLITE_CODE_ALLOWLIST: ReadonlySet<string> = new Set([
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_NOTADB',
  'SQLITE_READONLY',
  'SQLITE_IOERR',
  'SQLITE_FULL',
  'SQLITE_CANTOPEN',
  'SQLITE_PERM',
  'SQLITE_CONSTRAINT',
]);

function codeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') return null;
  // Drivers may append an extended code, e.g. SQLITE_IOERR_READ.
  const base = code.split('_').slice(0, 2).join('_');
  return SQLITE_CODE_ALLOWLIST.has(code) ? code : SQLITE_CODE_ALLOWLIST.has(base) ? base : null;
}

/** Fixed message plus an allowlisted SQLite code name; never driver text, paths or SQL. */
function sanitizedFailure(prefix: string, error: unknown): string {
  const code = codeOf(error) ?? codeOf((error as { cause?: unknown } | null)?.cause);
  return code === null ? `${prefix}.` : `${prefix} (${code}).`;
}

export function run(
  argv: readonly string[],
  env: EnvSource,
  deps: Partial<MigrateCliDeps> = {},
): number {
  const d: MigrateCliDeps = { ...defaultDeps, ...deps };

  const unknown = argv.filter((arg) => arg !== '--init');
  if (unknown.length > 0 || argv.length > 1) {
    d.err(USAGE);
    return EXIT_USAGE;
  }
  const init = argv.includes('--init');

  const mode = parseRuntimeMode(env['NODE_ENV']);
  if (mode === null) {
    d.err('NODE_ENV: must be one of development, test, production');
    return EXIT_FAILURE;
  }
  const file = env['JOSSCHAT_DATABASE_FILE']?.trim() ?? '';
  if (file === '') {
    d.err('JOSSCHAT_DATABASE_FILE: missing (required)');
    return EXIT_FAILURE;
  }
  const pathIssue = validateDatabaseFilePath(mode, file);
  if (pathIssue !== null) {
    d.err(`${pathIssue.variable}: ${pathIssue.problem}`);
    return EXIT_FAILURE;
  }

  const exists = d.pathExists(file);

  if (init) {
    if (exists) {
      d.err('Database file already exists (JOSSCHAT_DATABASE_FILE). --init only creates a new database; no migration was run.');
      return EXIT_FAILURE;
    }
    if (!d.isDirectory(dirname(resolve(file)))) {
      d.err('The directory of JOSSCHAT_DATABASE_FILE does not exist. Create it first; nothing was changed.');
      return EXIT_FAILURE;
    }
  } else if (!exists) {
    d.err(`Database file not found (JOSSCHAT_DATABASE_FILE). To create a new database run \`${INIT_COMMAND}\`.`);
    return EXIT_FAILURE;
  }

  // Exclusive Database_Lock, taken after the existence checks (a missing file
  // without --init takes no lock) and released in `finally`.
  let lock: LockHandle;
  try {
    lock = acquireExclusive(file, 'migrate', lockDepsFromEnv(env));
  } catch (error) {
    d.err(error instanceof LockRefusedError ? error.message : 'Cannot acquire the database lock.');
    return EXIT_FAILURE;
  }
  let handle: DatabaseHandle;
  try {
    handle = d.openDatabase(file, { mode: init ? 'create' : 'existing' });
  } catch (error) {
    lock.release();
    d.err(sanitizedFailure('Cannot open database', error));
    return EXIT_FAILURE;
  }

  try {
    const state = getSchemaState(handle.db, d.migrationsFolder);
    if (state.kind === 'newer') {
      d.err(newerSchemaMessage());
      return EXIT_FAILURE;
    }
    if (state.kind === 'current') {
      d.out('Database is up to date');
      return EXIT_OK;
    }
    // Only a `pending` database holds data worth protecting. `empty` and
    // `--init` create no backup.
    let backupName: string | null = null;
    if (state.kind === 'pending') {
      try {
        const toolEnv = loadToolEnv(env, { needsBackupDir: true });
        backupName = createBackupFile(file, toolEnv.backupDir, 'pre-migrate', d.now()).name;
      } catch (error) {
        d.err(
          error instanceof ToolError
            ? `Pre-migration backup failed; no migration was applied. ${error.message}`
            : 'Pre-migration backup failed; no migration was applied.',
        );
        return EXIT_FAILURE;
      }
      d.out(`Pre-migration backup created: ${backupName}`);
    }
    try {
      runMigrations(handle.db, d.migrationsFolder);
    } catch (error) {
      d.err(sanitizedFailure('Migration failed', error));
      if (backupName !== null) d.err(`Backup before migration: ${backupName}`);
      return EXIT_FAILURE;
    }
    d.out(init ? 'Initialized new database' : 'Migrations applied');
    return EXIT_OK;
  } catch (error) {
    d.err(sanitizedFailure('Migration failed', error));
    return EXIT_FAILURE;
  } finally {
    handle.close();
    lock.release();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = run(process.argv.slice(2), process.env);
}
