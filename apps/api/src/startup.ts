/**
 * API startup helpers used by `index.ts` (R1.1, R1.2, R7.1, R7.2). Order:
 * existence check, directory writability, shared Database_Lock (`api.json`),
 * open in `existing` mode and schema state, then services. Any failure after
 * the database is open closes it and releases the lock before the caller exits.
 */
import { type DatabaseHandle } from './infrastructure/database/client';
import { checkDatabaseForStartup } from './infrastructure/database/startupCheck';
import { acquireShared, LockRefusedError, type LockDeps, type LockHandle } from './infrastructure/lockFile';

export interface ApiStorage {
  readonly database: DatabaseHandle;
  readonly lock: LockHandle;
}

export type StartupResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

/** Thrown by a services builder to fail startup with a message that names no URL or secret. */
export class StartupFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupFailure';
  }
}

export function openApiStorage(
  databaseFile: string,
  migrationsFolder: string,
  lockDeps?: LockDeps,
): StartupResult<ApiStorage> {
  let lock: LockHandle | undefined;
  try {
    const result = checkDatabaseForStartup(databaseFile, migrationsFolder, {
      requireWritableDirectory: true,
      beforeOpen: () => {
        lock = acquireShared(databaseFile, 'api', lockDeps);
      },
    });
    if (!result.ok) {
      lock?.release();
      return { ok: false, message: result.message };
    }
    return { ok: true, value: { database: result.handle, lock: lock as LockHandle } };
  } catch (error) {
    lock?.release();
    if (error instanceof LockRefusedError) return { ok: false, message: error.message };
    return { ok: false, message: 'Database: cannot acquire the database lock' };
  }
}

/** Runs `build`; on failure closes the database and releases the lock. */
export function buildServicesOrRelease<T>(storage: ApiStorage, build: () => T): StartupResult<T> {
  try {
    return { ok: true, value: build() };
  } catch (error) {
    try {
      storage.database.close();
    } finally {
      storage.lock.release();
    }
    return { ok: false, message: error instanceof StartupFailure ? error.message : 'Startup failed' };
  }
}
