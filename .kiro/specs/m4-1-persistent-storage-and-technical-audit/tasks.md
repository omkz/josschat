# Implementation Plan: M4.1 Persistent storage and technical audit

## Overview

The plan follows the six groups of the design: a read-only technical audit, an explicit approval gate, then persistence hardening in three groups (open/init/schema state, backup/check/prune, Database_Lock/restore/shutdown), and finally re-verification, third-party notices and documentation.

Ground rules for every task:
- TypeScript strict, existing conventions in `apps/api/src/infrastructure/`. No new runtime dependency, no schema change, no migration, no commits, no repository LICENSE file.
- Tests are focused, example-based Vitest integration tests on files under `mkdtemp(os.tmpdir())`. They never open the developer's `apps/api/josschat.db`. No property-based tests.
- Each task runs only the tests it adds or changes (`pnpm --filter @josschat/api exec vitest run <files>`) plus `pnpm --filter @josschat/api typecheck`. Full `pnpm test`, `pnpm typecheck` and `pnpm build` run once, sequentially, in the final checkpoint.
- Hooks: editing `apps/api/package.json` (task 4.5) fires the Dependency Guard hook; the change is scripts only and adds no dependency. No task edits `schema.ts`; if the Migration Guard hook fires anyway, the answer is "no migration needed".
- CLI output names variables, commands, migration tags, lock file names and Backup_File names only, never full Database_File paths, row data or other configuration values. Exit codes: 0 success, 1 failure, 2 usage.

## Tasks

- [x] 1. Technical audit (read-only)
  - [x] 1.1 Run the technical audit skill and write the Audit_Report
    - Follow `.kiro/skills/technical-audit/SKILL.md` exactly, sections 1 to 3 (SQLite persistence and integrity, dependency security, license compliance)
    - Change no dependency, lockfile, source file, migration or database during the audit
    - Run `pnpm audit --prod`, `pnpm audit` and `pnpm licenses list --prod --json` once each; list every command that was run in the report
    - Do not run the optional database integrity check unless the user approves it; if approved, run it only on a Snapshot made with `VACUUM INTO` or the Backup API into a temp directory, then delete the Snapshot
    - Record the license and source of every MediaPipe WASM and `.task` model file installed by `pnpm setup:models` (from `apps/web/scripts/setup-models.mjs`, the package and the model cards) and the attribution the product must ship
    - Re-confirm that `session.ip_address` is always NULL and that no raw media, landmarks, SDP, ICE, plain-text passwords or TURN credentials are persisted
    - Write `docs/m4-1-technical-audit.md`: per-check result (OK, issues found, or not checked with reason); Finding table with severity, area, confirmed or suspected, evidence (file and line or command), recommended action, disposition (fix in M4.1, follow-up, accepted risk with reason) and status "awaiting approval"
    - List confirmed, applicable critical and high security Findings first as the proposed M4.1 fixes
    - Contain no secrets, credentials, tokens, session data, personal data or `.env` values
    - _Requirements: 8.1, 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 9.7, 10.1, 10.2, 10.3_

- [x] 2. Approval gate
  - Present the Audit_Report summary to the user, confirmed and applicable critical and high security Findings first
  - STOP and wait for explicit user approval of which Findings to fix in M4.1; the approved set may be empty
  - Record the decision per Finding in `docs/m4-1-technical-audit.md`; unapproved Findings stay awaiting approval, follow-up or accepted risk
  - No audit remediation starts before this approval
  - _Requirements: 10.1, 10.2, 10.3_

- [x] 3. Database open modes, initialization and schema state
  - [x] 3.1 Add open modes and the explicit busy timeout to `client.ts`
    - `OpenMode = 'existing' | 'create' | 'readonly'`, default `existing` (`fileMustExist: true`); `create` without `fileMustExist`; `readonly` with `{ readonly: true, fileMustExist: true }`, skipping the `journal_mode = WAL` write and setting `foreign_keys` and `query_only`
    - Export `BUSY_TIMEOUT_MS = 5000` and pass `timeout: BUSY_TIMEOUT_MS` in every mode
    - Update every test and helper that opens a new file to pass `{ mode: 'create' }`: `database.test.ts`, `pendingMigrations.test.ts`, `modules/users/testSupport.ts`, `modules/auth/{testerAccounts,routes,auth.integration}.test.ts`, `modules/moderation/{moderation.property,moderation.integration,operatorCommands}.test.ts`, `modules/signaling/{routes,signaling.integration}.test.ts`, plus any other caller found by `grep -rn "openDatabase(" apps/api/src apps/api/scripts`
    - Add `client.test.ts`: `pragma('busy_timeout')` returns 5000 in every mode; `existing` and `readonly` on a missing path throw and create no file; persistence across reopen (write a Tester, attestation, Report and Block, close, reopen in `existing` mode, rows present, `journal_mode` is `wal`, `foreign_keys` on)
    - Run the new and changed test files only
    - _Requirements: 1.1, 2.1, 11.5_

  - [x] 3.2 Add `getSchemaState` and `newerSchemaMessage` to `pendingMigrations.ts`
    - States `empty` (no migrations table and no user tables), `current`, `pending` (with entries, via the existing `findPendingMigrations`), `newer` (newest `created_at` above newest journal `when`)
    - Add `INIT_COMMAND` constant to `migrate.ts` for messages
    - Extend `pendingMigrations.test.ts` with one example per state on temp files
    - _Requirements: 2.3, 2.4, 3.5_

  - [x] 3.3 Production path rule and shared runtime mode in `config.ts`
    - Export `parseRuntimeMode(raw)` (current private mode parsing with the fail-closed production default)
    - Add `validateDatabaseFilePath(mode, path)`: relative path in production is a config issue naming `JOSSCHAT_DATABASE_FILE`; call it from `loadConfig`
    - Extend `config.test.ts`: relative path rejected in production (including unset `NODE_ENV`), accepted in development; message names only the variable
    - _Requirements: 1.3, 1.7_

  - [x] 3.4 Add `--init` and schema-state handling to `migrateCli.ts`
    - Without `--init`: missing file exits 1, creates nothing, names `--init`; `newer` exits 1 with `newerSchemaMessage()` and applies nothing; `current` prints "Database is up to date"; `pending` and `empty` migrate (the pre-migration backup is added in task 4.4, the lock in task 5.2)
    - With `--init`: refuse an existing file (exit 1, no migration); refuse a missing parent directory; otherwise open in `create` mode, migrate, print "Initialized new database"
    - Apply `parseRuntimeMode` and `validateDatabaseFilePath`; read only the needed environment variables
    - Structure the CLI as an exported `run(argv, env, deps)` returning the exit code so tests call it directly
    - Add `migrateCli.test.ts` covering each case above on temp files
    - E2E: `apps/web/e2e/m2/support/startApi.ts` currently runs `migrateCli.ts` without `--init` on the not yet existing `e2e.sqlite` in the per-run temp dir (`environment.ts`), relying on implicit creation; change it to initialize through `--init` (or the function `--init` uses) before starting the API, with no `fileMustExist` bypass. Teardown (`startApi.ts` cleanup and `globalTeardown.ts`) must keep removing the temp dir recursively, including the database, `-wal`/`-shm` and lock files
    - _Requirements: 1.3, 1.4, 1.5, 1.6, 1.7, 3.4, 3.5_

  - [x] 3.5 Startup checks in `index.ts` and `scripts/testers.ts`
    - Extract a testable startup helper (for example `checkDatabaseForStartup(file, migrationsFolder)`) that checks existence (message names `JOSSCHAT_DATABASE_FILE` and `db:migrate --init`), directory writability (`accessSync(dirname, W_OK)`, API only), opens in `existing` mode and refuses `pending` and `newer` schema states
    - Wire it into `index.ts` after `loadConfigOrExit` and into `scripts/testers.ts` (`mode: 'existing'`, newer refused)
    - Messages name only variables, commands and migration tags
    - Add tests: missing file exits 1 with the init command and creates nothing; unwritable directory refused; pending and newer refused for both API and Operator_Script helpers
    - _Requirements: 1.1, 1.2, 1.7, 2.3, 2.4_

  - [x] 3.6 Update `.gitignore` and the local `.env`
    - `.gitignore`: add `apps/api/backups/`, `*.lock`, `*.locks/`, `*.stale-*`, `*.restore.tmp` next to the existing `*.db`, `*.sqlite`, `*.sqlite3` entries
    - `.env`: run `grep -q '^NODE_ENV=' .env || printf '\nNODE_ENV=development\n' >> .env`; never read, print or edit any other line
    - _Requirements: 1.3, 4.7, 11.2_

- [x] 4. Backup, integrity check, pre-migration backup and prune
  - [x] 4.1 Create `tools.ts` with environment, backup and integrity helpers
    - `ToolError` (fixed, path-free messages), `isBusyError` (SqliteError `SQLITE_BUSY` mapped to "Database is busy; try again")
    - `loadToolEnv(env, { needsBackupDir })`: uses `parseRuntimeMode` and `validateDatabaseFilePath`; `JOSSCHAT_BACKUP_DIR` required, absolute, existing and writable in production; default `apps/api/backups/` resolved from the module location outside production, created with `mkdirSync(dir, { mode: 0o700 })` plus `chmodSync(dir, 0o700)`; existing directory mode untouched; missing Database_File is a `ToolError` naming `JOSSCHAT_DATABASE_FILE` and the init command
    - `backupFileName(label, now)`: `josschat-<label>-<YYYYMMDDTHHmmssSSSZ>.db`
    - `createBackupFile(source, dir, label, now)`: reserve with `openSync(path, 'wx', 0o600)`, close, `chmodSync(path, 0o600)`, open source `readonly`, `VACUUM INTO ?` with bound path, `runIntegrityCheck`; on `EEXIST` exit without retry; on any later failure delete only this run's file; return `{ name, bytes }`
    - `runIntegrityCheck(file)`: read-only `PRAGMA integrity_check` (count of non-`ok` rows) and `PRAGMA foreign_key_check` grouped by table; no row contents or rowids
    - `checkLiveDatabase(file)`: Snapshot into `mkdtemp(os.tmpdir()/josschat-check-)`, integrity check, directory removed in `finally`
    - _Requirements: 2.2, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 6.1, 6.2, 6.3, 6.4_

  - [x] 4.2 Add `tools.test.ts` for environment, backup and integrity
    - Production: relative or unset `JOSSCHAT_BACKUP_DIR` and unwritable directory rejected naming the variable; development default directory created with mode 0700
    - Backup under concurrent WAL writes: a second connection inserts rows in committed transactions in a loop while `createBackupFile` runs; backup passes the Integrity_Check, its row count equals a committed count, source unchanged
    - File mode 0600 with `process.umask(0o022)` set and restored; `VACUUM INTO` writes the reserved empty file
    - Existing target name refused for `backup`, `pre-migrate` and `pre-restore`, existing file left byte-identical; `VACUUM INTO` into an existing SQLite database refused
    - Failed integrity check deletes only the current run's file
    - `checkLiveDatabase` removes the Snapshot on success and on a thrown error; a foreign-key violation is reported as table plus count; the Live_Database file is not written
    - `isBusyError` maps a held write lock (second connection with `timeout: 0` against an open write transaction) to the fixed message
    - _Requirements: 2.2, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 6.1, 6.2, 6.3, 6.4, 6.5, 11.5_

  - [x] 4.3 Add `pruneExpired` to `tools.ts` with tests
    - One `db.transaction`: delete `session` with `expires_at < now − 7 days` and `verification` with `expires_at < now` through Drizzle `lt`; return per-table counts; never reference Reports, Blocks or attestations
    - Tests with injected `now`: session expired exactly 7 days ago kept, 7 days plus 1 ms deleted, unexpired kept; verification at `now` kept, `now − 1 ms` deleted; Reports, Blocks and attestations untouched; a forced failure rolls back both deletes
    - _Requirements: 8.2, 8.3, 8.4, 8.5, 8.6_

  - [x] 4.4 Add the pre-migration backup to `migrateCli.ts`
    - For `pending` state only: `createBackupFile(..., 'pre-migrate')` before `runMigrations`; backup failure or failed Integrity_Check applies no migration and exits 1; migration failure exits 1 and prints the backup file name; `current`, `empty` and `--init` create no backup
    - Use `loadToolEnv` with `needsBackupDir` for the pending path
    - Extend `migrateCli.test.ts`: backup created only for pending and non-empty; failing temp migration leaves the schema unchanged and reports the backup name; backup failure applies nothing
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 4.6, 4.7_

  - [x] 4.5 Add `backupCli.ts`, `checkCli.ts`, `pruneCli.ts` and package scripts
    - Thin entries with exported `run(argv, env, deps)`; each refuses a missing Database_File and a `newer` schema; `db:backup` prints file name, size and check result; `db:check` prints OK or per-table counts and exits 1 on problems; `db:prune` opens in `existing` mode and prints counts per table; busy errors print the fixed message
    - `apps/api/package.json`: add `db:backup`, `db:restore`, `db:check`, `db:prune` in the same `tsx --env-file-if-exists=../../.env <file>` form as `db:migrate` (`db:restore` points at the file created in task 5.3). Scripts only; the Dependency Guard hook will fire and should report no dependency change
    - Add CLI tests for exit codes 0, 1 and 2 and path-free output
    - _Requirements: 1.1, 1.7, 2.2, 2.3, 4.1, 4.4, 4.5, 6.1, 6.5, 8.5_

- [x] 5. Database_Lock, restore and graceful shutdown
  - [x] 5.1 Implement `lockFile.ts`
    - `acquireShared(dbFile, command)` and `acquireExclusive(dbFile, 'migrate' | 'restore')` returning an idempotent `LockHandle.release()` that removes only its own file after checking `pid` and `startedAt`; `LockRefusedError` with `lockFileName` and optional holder record
    - Exclusive gate `<db>.lock`; shared holders in `<db>.locks/` (created 0700): `api.json` for the API, `<command>-<pid>-<hex>.json` otherwise; every file created with `openSync(path, 'wx', 0o600)` and JSON `{pid, command, hostname, startedAt}`
    - Acquire protocol: shared writes its holder file then checks the gate; exclusive writes the gate then lists holders; on conflict remove the own marker and refuse
    - Stale rule: only a valid record with `hostname === os.hostname()` and `process.kill(pid, 0)` throwing `ESRCH`; anything else (alive, `EPERM`, unreadable, empty, corrupt, other host, other error) refuses with a message naming the lock file name, PID, command and hostname when known, and telling the Operator to verify with `ps -p <pid>` on that host and delete the named file by hand
    - Race-safe takeover: rename aside to `.stale-<pid>-<hex>` (`ENOENT` restarts the acquire once); re-read and compare `pid` and `startedAt`, on mismatch `linkSync` back, unlink the copy and refuse; unlink, re-create with `wx`, `EEXIST` refuses; at most one retry
    - Inject `kill` and `hostname` for tests
    - _Requirements: 5.2, 7.1, 11.3_

  - [x] 5.2 Add `lockFile.test.ts` and wire the lock into every command
    - Tests: shared holders coexist; second `api` refused; exclusive refused while any shared holder exists and shared refused while the exclusive gate exists; stale gate and holder (`ESRCH`, same host, PID of an exited child process) taken over; refused for corrupt file, other hostname and injected `EPERM`; live holder uses the test process PID; takeover race where the file is replaced between inspect and rename is put back and refused; release idempotent and removes only its own file; files 0600, directory 0700
    - Wiring: `scripts/testers.ts` shared `operator`; `backupCli`, `checkCli`, `pruneCli` shared with their command names; `migrateCli` exclusive `migrate` for both forms (missing file without `--init` takes no lock); release in `finally`; lock refusal exits 1 and names the lock file and holder
    - Extend `migrateCli.test.ts`: migrate refused while a shared holder exists, no migration applied
    - _Requirements: 1.1, 5.2, 11.5_

  - [x] 5.3 Implement `restoreDatabase` in `tools.ts` and `restoreCli.ts`
    - Usage `db:restore <backup-file> [--yes]`, exit 2 on bad usage
    - Validate the source first (exists, Integrity_Check, schema not `newer`); failure exits 1 with no file or lock changed
    - Dry run (no `--yes`): print source name, size, schema state and target variable name; take no lock; exit 0
    - Confirmed: `acquireExclusive(..., 'restore')`; Restore_Safety_Backup via `createBackupFile(..., 'pre-restore')` if the Database_File exists; open target with `timeout: 0` and run `PRAGMA journal_mode=DELETE` (`SQLITE_BUSY` or a result other than `delete` refuses with "Stop the API server and any process using the database"); `wx`-create `<db>.restore.tmp` (`EEXIST` refuses), `VACUUM INTO` from source, Integrity_Check the temp file; fsync, rename over target, remove leftover `-wal`/`-shm`, fsync the directory
    - After restore: if `getSchemaState` is `pending`, print the `db:migrate` command; always print the restored-state warning (revoked Sessions valid again, removed Testers back, password changes undone, later Reports, Blocks and attestations only in the Restore_Safety_Backup) and advise reviewing Testers and Sessions with the Operator_Script before starting the API
    - Failure after the safety backup names the Restore_Safety_Backup file; release the lock in `finally`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 1.7_

  - [x] 5.4 Add restore tests
    - In a new `restore.test.ts` next to `restoreCli.ts`
    - Dry run changes nothing and leaves no lock file
    - Refused while a shared lock is held by `api`, `operator`, `backup`, `check` and `prune` (one case each) and while `migrate` holds the exclusive lock; Database_File byte-identical
    - Corrupt source and `newer` source refused with the Database_File byte-identical and no lock left behind
    - Confirmed restore creates a Restore_Safety_Backup, leaves content equal to the source, no stale `-wal`/`-shm`, prints the pending-migration command for an older source and the restored-state warning
    - Leftover `<db>.restore.tmp` refuses the restore
    - Record whether the SQLite exclusive check detects an idle second connection and an open read transaction (assert the observed behavior; the result feeds the Operations_Guide)
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 11.3, 11.5_

  - [x] 5.5 Implement `shutdown.ts` with tests
    - `createShutdown({ closeServer, stopRuntime, closeDatabase, releaseLock, logger, exit, deadlineMs = 10_000, setTimer })` per design: first call logs `server.stopping`, stops the runtime, starts an unref'd deadline timer, calls `closeServer`; on close: close database, release lock, exit 0 (1 for `error`); on deadline: log `server.shutdown-timeout`, close database, release lock, exit 1; later calls ignored; close and release run once
    - `shutdown.test.ts` with fake timers: normal close exits 0 after closing the database and releasing the lock; hung `closeServer` logs `server.shutdown-timeout` and exits 1 at 10 s with database closed and lock released; second signal ignored and database closed once; error path closes the database and releases the lock
    - _Requirements: 7.1, 7.2, 7.3, 7.4_

  - [x] 5.6 Wire the lock and shutdown into `index.ts`
    - Startup order: `loadConfigOrExit` → existence check → directory writability → `acquireShared(file, 'api')` → `openDatabase(existing)` → `getSchemaState` → services → `serve`
    - SIGINT, SIGTERM and `server.on('error')` call `createShutdown(...).shutdown`; startup failures after the database is open (ICE config, auth) close the database and release the lock before exiting
    - Extend the startup helper tests: a second API on the same file is refused by the `api.json` slot; a startup failure after open releases the lock
    - _Requirements: 1.1, 1.2, 7.1, 7.2, 7.3, 7.4_

  - [x] 5.7 Implement the audit fixes approved in task 2
    - Only Findings the user explicitly approved; skip this task if the approved set is empty
    - Each fix gets an example-based Vitest test or a recorded manual check; link each Finding to its change in `docs/m4-1-technical-audit.md`
    - No dependency upgrade unless the approved Finding requires it; a lockfile or manifest change fires the Dependency Guard hook
    - _Requirements: 10.3, 10.4_

- [x] 6. Checkpoint - Ensure all tests pass
  - Run the tests added or changed in groups 3 to 5 and `pnpm --filter @josschat/api typecheck`; ask the user if questions arise.

- [x] 7. Re-verification, notices and documentation
  - [x] 7.1 Re-run affected audit checks
    - Re-run the database checks of skill section 1 and every check that produced a Finding; append results with dates and the commands run to `docs/m4-1-technical-audit.md`; no secrets or personal data
    - _Requirements: 9.6, 10.5_

  - [x] 7.2 Write `THIRD_PARTY_NOTICES.md` at the repository root
    - MediaPipe Tasks Vision WASM and both `.task` models with name, version, source URL (from `setup-models.mjs`) and license as recorded by the audit
    - Every production dependency whose license requires attribution, with name, version, license, source and the required license or NOTICE text
    - Add no repository LICENSE file and select no license
    - _Requirements: 9.7, 12.1, 12.2, 12.3_

  - [x] 7.3 Update README, `.env.example` and add the manual verification doc
    - README: rename "Database migration" to "Database setup and operations"; document `JOSSCHAT_DATABASE_FILE`, `JOSSCHAT_BACKUP_DIR` and its development default, `NODE_ENV=development` in the local `.env`, fresh install with `db:migrate --init`, `db:migrate`, `db:backup`, `db:restore`, `db:check`, `db:prune` with exit codes, which commands may run alongside the API (lock table), manual removal of a stale lock, restore limits (SQLite exclusive check is a safeguard and not a guarantee, with the result recorded in task 5.4; no detection of other hosts, processes bypassing the Database_Lock, or network file systems; PID reuse), the restored-state warning and post-restore review of Testers and Sessions, persistent storage requirement, Backup_Files contain personal data, are never deleted automatically and stay out of git and served directories
    - `.env.example`: `NODE_ENV=development` line with a comment that production never sets it, `JOSSCHAT_BACKUP_DIR`, and the `--init` command
    - `docs/m4-1-manual-verification.md`: steps for backup while the API runs, restore, pre-migration backup and Ctrl+C shutdown, with a results section kept separate from automated results and left unfilled until run
    - _Requirements: 11.1, 11.2, 11.3, 11.4_

- [x] 8. Final checkpoint - Ensure all tests pass
  - Run sequentially, once each: `pnpm test`, `pnpm typecheck`, `pnpm build`, `pnpm test:e2e`. Do not bypass failures; ask the user if questions arise.
  - `pnpm test:e2e` starts its own API (8797) and Vite (5183) on a temp database and must not disturb a running `pnpm dev`

## Notes

- No optional tasks and no property-based tests: the design has no Correctness Properties section (Requirement 11.5).
- Task 2 is a hard stop. Task 5.7 depends on its outcome and may be empty.
- No schema change, so no `db:generate`. The Migration Guard hook should not fire; if it does, no migration is needed.
- The Dependency Guard hook fires on task 4.5 (scripts only) and on task 5.7 only if an approved fix touches a manifest.
- Manual browser and host checks are documented in task 7.3 and run by the user; they are not automated results.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["2"] },
    { "id": 2, "tasks": ["3.1", "3.3", "3.6"] },
    { "id": 3, "tasks": ["3.2"] },
    { "id": 4, "tasks": ["3.4", "3.5"] },
    { "id": 5, "tasks": ["4.1"] },
    { "id": 6, "tasks": ["4.2"] },
    { "id": 7, "tasks": ["4.3"] },
    { "id": 8, "tasks": ["4.4"] },
    { "id": 9, "tasks": ["4.5", "5.1"] },
    { "id": 10, "tasks": ["5.2", "5.5"] },
    { "id": 11, "tasks": ["5.3"] },
    { "id": 12, "tasks": ["5.4", "5.6"] },
    { "id": 13, "tasks": ["5.7"] },
    { "id": 14, "tasks": ["6"] },
    { "id": 15, "tasks": ["7.1", "7.2"] },
    { "id": 16, "tasks": ["7.3"] },
    { "id": 17, "tasks": ["8"] }
  ]
}
```
