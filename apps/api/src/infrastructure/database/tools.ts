/**
 * Shared helpers for the database CLIs (backup, check, migrate, restore, prune).
 *
 * Messages are fixed strings that name variables, commands and Backup_File
 * names only. They never contain the Database_File path, row data, SQL or
 * other configuration values (R1.7).
 */
import Database from 'better-sqlite3';
import { accessSync, chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRuntimeMode, validateDatabaseFilePath, type EnvSource, type RuntimeMode } from '../config';
import { lt } from 'drizzle-orm';
import { openDatabase, type AppDatabase } from './client';
import { INIT_COMMAND } from './migrate';
import { getSchemaState, type SchemaState } from './pendingMigrations';
import { session, verification } from './schema';

/** Failure with a fixed, path-free message that is safe to print. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export const BUSY_MESSAGE = 'Database is busy; try again';

/** True for a better-sqlite3 error caused by SQLITE_BUSY (any extended code). */
export function isBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
}

export interface ToolEnv {
  readonly mode: RuntimeMode;
  readonly databaseFile: string;
  /** Empty string when `needsBackupDir` was false. */
  readonly backupDir: string;
}

/** `apps/api/backups/`, resolved from this module and not from the working directory. */
const DEFAULT_BACKUP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../backups');

function isWritableDirectory(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads only NODE_ENV, JOSSCHAT_DATABASE_FILE and (when needed)
 * JOSSCHAT_BACKUP_DIR. Throws a `ToolError` that names the variable.
 */
export function loadToolEnv(
  env: EnvSource,
  opts: { needsBackupDir: boolean; allowMissingDatabase?: boolean },
): ToolEnv {
  const mode = parseRuntimeMode(env['NODE_ENV']);
  if (mode === null) throw new ToolError('NODE_ENV: must be one of development, test, production');

  const databaseFile = env['JOSSCHAT_DATABASE_FILE']?.trim() ?? '';
  if (databaseFile === '') throw new ToolError('JOSSCHAT_DATABASE_FILE: missing (required)');
  const pathIssue = validateDatabaseFilePath(mode, databaseFile);
  if (pathIssue !== null) throw new ToolError(`${pathIssue.variable}: ${pathIssue.problem}`);
  if (opts.allowMissingDatabase !== true && !existsSync(databaseFile)) {
    throw new ToolError(
      `Database file not found (JOSSCHAT_DATABASE_FILE). To create a new database run \`${INIT_COMMAND}\`.`,
    );
  }

  if (!opts.needsBackupDir) return { mode, databaseFile, backupDir: '' };

  const raw = env['JOSSCHAT_BACKUP_DIR']?.trim() ?? '';
  if (mode === 'production') {
    if (raw === '') throw new ToolError('JOSSCHAT_BACKUP_DIR: missing (required in production)');
    if (!isAbsolute(raw)) throw new ToolError('JOSSCHAT_BACKUP_DIR: must be an absolute path in production');
    if (!isWritableDirectory(raw)) {
      throw new ToolError('JOSSCHAT_BACKUP_DIR: must be an existing, writable directory');
    }
    return { mode, databaseFile, backupDir: raw };
  }

  const dir = raw === '' ? DEFAULT_BACKUP_DIR : resolve(raw);
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    } catch {
      throw new ToolError('JOSSCHAT_BACKUP_DIR: cannot create the backup directory');
    }
  }
  if (!isWritableDirectory(dir)) {
    throw new ToolError('JOSSCHAT_BACKUP_DIR: must be an existing, writable directory');
  }
  return { mode, databaseFile, backupDir: dir };
}

export type BackupLabel = 'backup' | 'pre-migrate' | 'pre-restore';

/** `josschat-<label>-<YYYYMMDDTHHmmssSSSZ>.db` (UTC). */
export function backupFileName(label: BackupLabel, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '');
  // 2024-01-02T03:04:05.678Z -> 20240102T030405678Z
  return `josschat-${label}-${stamp}.db`;
}

export interface IntegrityResult {
  readonly ok: boolean;
  /** Number of `integrity_check` rows other than `ok`. */
  readonly integrityProblems: number;
  /** Violation count per table from `foreign_key_check`. No rowids or row data. */
  readonly foreignKeyProblems: ReadonlyMap<string, number>;
}

/** Read-only `integrity_check` and `foreign_key_check`. */
export function runIntegrityCheck(file: string): IntegrityResult {
  const handle = openDatabase(file, { mode: 'readonly' });
  try {
    const integrityRows = handle.sqlite.pragma('integrity_check') as { integrity_check: string }[];
    const integrityProblems = integrityRows.filter((row) => row.integrity_check !== 'ok').length;

    const foreignKeyProblems = new Map<string, number>();
    for (const row of handle.sqlite.pragma('foreign_key_check') as { table: string }[]) {
      foreignKeyProblems.set(row.table, (foreignKeyProblems.get(row.table) ?? 0) + 1);
    }
    return { ok: integrityProblems === 0 && foreignKeyProblems.size === 0, integrityProblems, foreignKeyProblems };
  } finally {
    handle.close();
  }
}

/** Writes a consistent copy of `source` into `target` with `VACUUM INTO ?`. */
function vacuumInto(source: string, target: string): void {
  const handle = openDatabase(source, { mode: 'readonly' });
  try {
    // `readonly` mode sets query_only=ON, which rejects VACUUM INTO even though
    // it only writes the target. The source stays opened SQLITE_OPEN_READONLY.
    handle.sqlite.pragma('query_only = OFF');
    handle.sqlite.prepare('VACUUM INTO ?').run(target);
  } finally {
    handle.close();
  }
}

export interface BackupResult {
  readonly name: string;
  readonly bytes: number;
}

/**
 * Creates a verified backup of `source` in `dir`. The target name is reserved
 * with `wx` (never overwrites; no retry under another name), chmod 0600, then
 * filled by `VACUUM INTO` from a read-only connection and integrity-checked.
 * On any failure after the reservation only this run's file is deleted.
 */
export function createBackupFile(source: string, dir: string, label: BackupLabel, now: Date): BackupResult {
  const name = backupFileName(label, now);
  const path = join(dir, name);

  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ToolError(`Backup file already exists: ${name}. Nothing was changed; try again.`);
    }
    throw new ToolError('Cannot create the backup file in JOSSCHAT_BACKUP_DIR');
  }

  try {
    chmodSync(path, 0o600);
    vacuumInto(source, path);
    const result = runIntegrityCheck(path);
    if (!result.ok) throw new ToolError(`Backup failed the integrity check and was deleted: ${name}`);
    return { name, bytes: statSync(path).size };
  } catch (error) {
    try {
      unlinkSync(path);
    } catch {
      // Best effort: only this run's file, and it may already be gone.
    }
    if (error instanceof ToolError) throw error;
    if (isBusyError(error)) throw new ToolError(BUSY_MESSAGE);
    throw new ToolError(`Backup failed and was deleted: ${name}`);
  }
}

/**
 * Integrity check of the Live_Database through a Snapshot in a private temp
 * directory. The Snapshot is always removed; the live file is never written.
 */
export function checkLiveDatabase(file: string): IntegrityResult {
  const dir = mkdtempSync(join(tmpdir(), 'josschat-check-'));
  try {
    try {
      vacuumInto(file, join(dir, 'snapshot.db'));
    } catch (error) {
      if (isBusyError(error)) throw new ToolError(BUSY_MESSAGE);
      throw new ToolError('Cannot create a snapshot of the database for the check');
    }
    return runIntegrityCheck(join(dir, 'snapshot.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Expired Sessions are kept this long after `expires_at` (R8.2). */
export const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface PruneResult {
  readonly sessions: number;
  readonly verifications: number;
}

/**
 * Deletes Sessions expired more than 7 days before `now` and Verifications
 * expired before `now`, in one transaction. Reports, Blocks and attestations
 * are never touched. Returns the deleted row count per table.
 */
export function pruneExpired(db: AppDatabase, now: Date): PruneResult {
  return db.transaction((tx) => {
    const sessions = tx
      .delete(session)
      .where(lt(session.expiresAt, new Date(now.getTime() - SESSION_RETENTION_MS)))
      .run().changes;
    const verifications = tx.delete(verification).where(lt(verification.expiresAt, now)).run().changes;
    return { sessions, verifications };
  });
}

export const RESTORE_BUSY_MESSAGE =
  'Database is in use. Stop the API server and any process using the database, then try again.';

export interface RestoreSourceInfo {
  /** Base name only. */
  readonly name: string;
  readonly bytes: number;
  readonly schema: SchemaState;
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** True when `source` is the live database or its `-wal` or `-shm` file, compared by real path. */
function isLiveDatabaseFamily(source: string, liveDatabaseFile: string): boolean {
  const realSource = realOrResolved(source);
  const liveDir = realOrResolved(dirname(liveDatabaseFile));
  const liveName = basename(liveDatabaseFile);
  return ['', '-wal', '-shm'].some((suffix) => realSource === join(liveDir, liveName + suffix));
}

/** True when the Drizzle migrations table exists and holds at least one row. */
function hasAppliedMigration(sqlite: Database.Database): boolean {
  const table = sqlite
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!table) return false;
  return sqlite.prepare('SELECT 1 AS found FROM "__drizzle_migrations" LIMIT 1').get() !== undefined;
}

/**
 * Validates a restore source without changing anything: it must be a regular
 * file (not a symbolic link), not the live database or its -wal/-shm files,
 * non-empty, pass the Integrity_Check, have an applied migration and must not
 * have a `newer` schema.
 */
export function validateRestoreSource(
  source: string,
  migrationsFolder: string,
  liveDatabaseFile?: string,
): RestoreSourceInfo {
  const name = basename(source);
  let stat;
  try {
    stat = lstatSync(source);
  } catch {
    throw new ToolError(`Backup file not found: ${name}`);
  }
  if (stat.isSymbolicLink()) throw new ToolError(`Backup file is a symbolic link: ${name}. Nothing was changed.`);
  if (!stat.isFile()) throw new ToolError(`Backup file is not a regular file: ${name}`);
  if (liveDatabaseFile !== undefined && isLiveDatabaseFamily(source, liveDatabaseFile)) {
    throw new ToolError(`Backup file is the live database or one of its -wal or -shm files: ${name}. Nothing was changed.`);
  }
  if (stat.size === 0) throw new ToolError(`Backup file is empty: ${name}. Nothing was changed.`);

  let schema: SchemaState;
  try {
    const result = runIntegrityCheck(source);
    if (!result.ok) throw new ToolError(`Backup file failed the integrity check: ${name}. Nothing was changed.`);
    const handle = openDatabase(source, { mode: 'readonly' });
    try {
      if (!hasAppliedMigration(handle.sqlite)) {
        throw new ToolError(`Backup file has no applied migration: ${name}. Nothing was changed.`);
      }
      schema = getSchemaState(handle.db, migrationsFolder);
    } finally {
      handle.close();
    }
  } catch (error) {
    if (error instanceof ToolError) throw error;
    throw new ToolError(`Backup file is not a readable SQLite database: ${name}. Nothing was changed.`);
  }
  if (schema.kind === 'newer') {
    throw new ToolError(
      'Backup file is newer than the code: it has applied migrations this version does not know. ' +
        'Update the application code first. Nothing was changed.',
    );
  }
  return { name, bytes: stat.size, schema };
}

export interface RestoreOptions {
  readonly source: string;
  readonly databaseFile: string;
  /** Required when the Database_File exists (Restore_Safety_Backup). */
  readonly backupDir: string;
  readonly migrationsFolder: string;
  readonly now: Date;
}

export interface RestoreResult {
  /** Restore_Safety_Backup file name; undefined when no Database_File existed. */
  readonly safetyBackup?: string;
  readonly schema: SchemaState;
}

function fsyncPath(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Replaces the Database_File with a verified copy of `source`. The caller must
 * hold the exclusive Database_Lock. The SQLite journal-mode switch is an
 * additional safeguard against other users of the file, not a guarantee.
 */
export function restoreDatabase(options: RestoreOptions): RestoreResult {
  const { source, databaseFile, backupDir, migrationsFolder, now } = options;
  const targetExists = existsSync(databaseFile);

  if (!isWritableDirectory(dirname(databaseFile))) {
    throw new ToolError('The directory of JOSSCHAT_DATABASE_FILE must exist and be writable');
  }
  if (targetExists && realpathSync(databaseFile) === realpathSync(source)) {
    throw new ToolError('The backup file is the Database_File itself. Nothing was changed.');
  }

  let safetyBackup: string | undefined;
  const withSafety = (message: string): ToolError =>
    new ToolError(safetyBackup === undefined ? message : `${message} Restore_Safety_Backup: ${safetyBackup}`);

  if (targetExists) {
    safetyBackup = createBackupFile(databaseFile, backupDir, 'pre-restore', now).name;

    // Additional safeguard: switching to DELETE needs exclusive access, so it
    // fails while another connection has the database open.
    let target: Database.Database | undefined;
    try {
      target = new Database(databaseFile, { fileMustExist: true, timeout: 0 });
      const mode = target.pragma('journal_mode = DELETE', { simple: true });
      if (mode !== 'delete') throw new ToolError(RESTORE_BUSY_MESSAGE);
    } catch (error) {
      if (error instanceof ToolError) throw withSafety(error.message);
      if (isBusyError(error)) throw withSafety(RESTORE_BUSY_MESSAGE);
      throw withSafety('Cannot open the Database_File for restore.');
    } finally {
      if (target?.open) target.close();
    }
  }

  const tmp = `${databaseFile}.restore.tmp`;
  try {
    closeSync(openSync(tmp, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw withSafety('A leftover restore temp file exists (<database>.restore.tmp). Remove it by hand after checking no restore is running.');
    }
    throw withSafety('Cannot create the restore temp file next to the Database_File.');
  }

  try {
    chmodSync(tmp, 0o600);
    vacuumInto(source, tmp);
    if (!runIntegrityCheck(tmp).ok) throw new ToolError('The restored copy failed the integrity check.');
    fsyncPath(tmp);
    renameSync(tmp, databaseFile);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw withSafety(error instanceof ToolError ? error.message : 'Restore failed; the Database_File was not replaced.');
  }

  try {
    rmSync(`${databaseFile}-wal`, { force: true });
    rmSync(`${databaseFile}-shm`, { force: true });
    fsyncPath(dirname(databaseFile));
    const handle = openDatabase(databaseFile, { mode: 'readonly' });
    try {
      return { safetyBackup, schema: getSchemaState(handle.db, migrationsFolder) };
    } finally {
      handle.close();
    }
  } catch {
    throw withSafety('The database was replaced but the final cleanup failed. Run db:check.');
  }
}
