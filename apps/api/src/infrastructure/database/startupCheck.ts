/**
 * Startup checks shared by the API (`index.ts`) and the Operator_Script
 * (`scripts/testers.ts`) (R1.1, R1.2, R2.3, R2.4). Opens the Database_File in
 * `existing` mode and refuses a missing file, an unwritable directory (API
 * only), pending migrations and a schema newer than the code. Messages name
 * only variables, commands and migration tags, never paths.
 */
import { accessSync, constants, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDatabase, type DatabaseHandle } from './client';
import { INIT_COMMAND } from './migrate';
import {
  getSchemaState,
  newerSchemaMessage,
  pendingMigrationsMessage,
  readJournal,
} from './pendingMigrations';

export type StartupCheckResult =
  | { readonly ok: true; readonly handle: DatabaseHandle }
  | { readonly ok: false; readonly message: string };

export interface StartupCheckOptions {
  /** API only: the database directory must be writable (WAL and journal files). */
  readonly requireWritableDirectory?: boolean;
  /**
   * Runs after the existence and directory checks and before the database is opened
   * (the API takes its Database_Lock here). A thrown error propagates to the caller.
   */
  readonly beforeOpen?: () => void;
}

function fail(message: string): StartupCheckResult {
  return { ok: false, message };
}

export function checkDatabaseForStartup(
  file: string,
  migrationsFolder: string,
  options: StartupCheckOptions = {},
): StartupCheckResult {
  if (!existsSync(file)) {
    return fail(`Database: JOSSCHAT_DATABASE_FILE does not exist. Create it with \`${INIT_COMMAND}\`.`);
  }
  if (options.requireWritableDirectory) {
    try {
      accessSync(dirname(file), constants.W_OK);
    } catch {
      return fail('Database: the directory of JOSSCHAT_DATABASE_FILE is not writable.');
    }
  }
  options.beforeOpen?.();
  let handle: DatabaseHandle;
  try {
    handle = openDatabase(file, { mode: 'existing' });
  } catch {
    return fail('Database: cannot open JOSSCHAT_DATABASE_FILE');
  }
  try {
    const state = getSchemaState(handle.db, migrationsFolder);
    if (state.kind === 'current') return { ok: true, handle };
    handle.close();
    if (state.kind === 'newer') return fail(newerSchemaMessage());
    // `empty` means no migration ran yet: every journal entry is pending.
    return fail(pendingMigrationsMessage(state.kind === 'pending' ? state.pending : readJournal(migrationsFolder)));
  } catch {
    handle.close();
    return fail('Database: cannot read migration state');
  }
}
