# Design Document

## Overview

M4.1 runs a read-only technical audit first, then hardens the existing SQLite persistence for the closed beta: no accidental database creation, an explicit init path, schema-version agreement, pre-migration backups, online backup, offline restore, integrity check, manual pruning and a bounded shutdown. It ends with re-verification, `THIRD_PARTY_NOTICES.md` and operations docs.

SQLite, Drizzle and better-sqlite3 stay. No new runtime dependency, no background job, no admin framework. All new code lives in `apps/api/src/infrastructure/` plus thin CLI entry files.

Work order (Requirement 9.1, 10.5):

1. Technical audit with `.kiro/skills/technical-audit/SKILL.md`, report at `docs/m4-1-technical-audit.md`, then an approval gate: no audit remediation without explicit user approval.
2. Persistence changes (Requirements 1 to 8) and approved fixes.
3. Re-verification of affected audit checks.
4. Third-party notices (Requirement 12).
5. Operations documentation (Requirement 11).

### Verified facts the design relies on

| Fact | Evidence |
|---|---|
| better-sqlite3 13.2.0 `timeout` option defaults to 5000 ms | `node_modules/.pnpm/better-sqlite3@13.2.0/node_modules/better-sqlite3/lib/database.js:40` (`'timeout' in options ? options.timeout : 5000`) |
| That value is passed to SQLite's busy handler | same package, `src/objects/database.cpp:191` (`sqlite3_busy_timeout(db_handle, timeout)`) |
| better-sqlite3 supports `readonly` and `fileMustExist` | `lib/database.js:38-39` |
| Drizzle applies all pending migrations in one transaction | `drizzle-orm` `sqlite-core/dialect.js:657-673` (`BEGIN`, `COMMIT`, `ROLLBACK` on error) |
| The pending check mirrors Drizzle's rule (newest `created_at` vs journal `when`) | `apps/api/src/infrastructure/database/pendingMigrations.ts` |
| MediaPipe WASM and `.task` files are not committed; `pnpm setup:models` downloads pinned, SHA-256-verified files | `.gitignore`, `apps/web/scripts/setup-models.mjs` |
| `.env` has no `NODE_ENV`; `loadConfig` treats unset as production; only the `dev` script sets `NODE_ENV=development` | `apps/api/src/infrastructure/config.ts:102-103`, `apps/api/package.json` |
| `VACUUM INTO ?` from a read-only connection to a WAL source writes into a pre-created empty file, keeps its mode 0600, and refuses an existing SQLite database ("output file already exists"); it also accepted and overwrote a 1-byte non-SQLite file | Local check with better-sqlite3 13.2.0 on temp files during design review; repeated as an automated test in group 4 |

So the missing explicit `busy_timeout` is not a bug. The client sets `timeout: 5000` explicitly for clarity only. `VACUUM INTO` alone does not guarantee no-overwrite; the exclusive `wx` creation of the target does (see Backup file).

## Architecture

```mermaid
flowchart LR
  subgraph CLI["Thin CLI entries (apps/api/src/infrastructure/database/)"]
    M[migrateCli.ts<br/>db:migrate / --init]
    B[backupCli.ts<br/>db:backup]
    R[restoreCli.ts<br/>db:restore]
    C[checkCli.ts<br/>db:check]
    P[pruneCli.ts<br/>db:prune]
  end
  T[scripts/testers.ts]
  API[index.ts + shutdown.ts]
  subgraph Core["Shared modules"]
    TL[tools.ts<br/>env, paths, backup, integrity, restore, prune]
    SS[pendingMigrations.ts<br/>getSchemaState]
    CL[client.ts<br/>openDatabase modes]
    LK[lockFile.ts<br/>Database_Lock]
  end
  M & B & R & C & P --> TL
  TL --> SS & CL & LK
  T --> CL & SS & LK
  API --> CL & SS & LK
```

Rules kept from the existing code: CLI entries read only the environment variables they need (like `migrateCli.ts`), print variable names and file names but never other configuration values, and return exit codes 0 (success), 1 (failure), 2 (usage), matching `operatorCli.ts:62-63`.

## Components and Interfaces

### Files

| File | Change |
|---|---|
| `apps/api/src/infrastructure/database/client.ts` | `openDatabase(file, { mode })`, explicit `timeout: 5000` |
| `apps/api/src/infrastructure/database/pendingMigrations.ts` | add `getSchemaState`, `newerSchemaMessage` |
| `apps/api/src/infrastructure/database/migrate.ts` | add `INIT_COMMAND` constant |
| `apps/api/src/infrastructure/database/migrateCli.ts` | `--init`, exclusive Database_Lock, pre-migration backup, schema-state handling |
| `apps/api/src/infrastructure/database/tools.ts` (new) | shared helpers below |
| `apps/api/src/infrastructure/database/{backupCli,restoreCli,checkCli,pruneCli}.ts` (new) | thin entries |
| `apps/api/src/infrastructure/lockFile.ts` (new) | Database_Lock: shared and exclusive acquire, release, stale takeover |
| `apps/api/src/infrastructure/shutdown.ts` (new) | `createShutdown` with deadline |
| `apps/api/src/infrastructure/config.ts` | export `parseRuntimeMode`; absolute `JOSSCHAT_DATABASE_FILE` in production |
| `apps/api/src/index.ts` | existence and writability checks, schema state, lock file, use `createShutdown` on every exit path |
| `apps/api/scripts/testers.ts` | `mode: 'existing'`, schema state (newer refused), shared Database_Lock (role `operator`) |
| `apps/api/package.json` | scripts `db:backup`, `db:restore`, `db:check`, `db:prune` (same `tsx --env-file-if-exists=../../.env` form as `db:migrate`) |
| `.gitignore` | add `apps/api/backups/`, `*.lock` and `*.locks/` next to `*.db`, `*.sqlite`, `*.sqlite3` files, `*.stale-*`, `*.restore.tmp` |
| `.env.example` | `NODE_ENV=development` line with comment, `JOSSCHAT_BACKUP_DIR`, `--init` |
| `.env` (local, untracked) | append the single line `NODE_ENV=development` only if no `NODE_ENV=` line exists; checked with `grep -q '^NODE_ENV='` so no other value is read into output or printed |
| Tests that call `openDatabase(join(dir, 'test.db'))` on a new file | pass `{ mode: 'create' }` (`database.test.ts`, `pendingMigrations.test.ts`, `modules/users/testSupport.ts` and others found by grep) |

The `package.json` edit triggers the Dependency Guard hook; it changes scripts only. Nothing touches `schema.ts`, so no migration is generated; if the Migration Guard hook fires, the answer is "no migration needed".

### `client.ts`

```ts
export type OpenMode = 'existing' | 'create' | 'readonly';
export const BUSY_TIMEOUT_MS = 5000;
export function openDatabase(file: string, options?: { mode?: OpenMode }): DatabaseHandle;
```

- `existing` (default): `fileMustExist: true`. Used by the API, the Operator_Script, `db:migrate` without `--init`, `db:prune`.
- `create`: no `fileMustExist`. Used only by `db:migrate --init` and tests.
- `readonly`: `{ readonly: true, fileMustExist: true }`; skips `journal_mode = WAL` (a write) and sets `foreign_keys` and `query_only`. Used for backup sources, `db:check`, and Integrity_Checks.
- All modes pass `timeout: BUSY_TIMEOUT_MS`.

### `pendingMigrations.ts`

```ts
export type SchemaState =
  | { kind: 'empty' }                                   // no migrations table and no user tables
  | { kind: 'current' }
  | { kind: 'pending'; pending: JournalEntry[] }
  | { kind: 'newer' };                                  // newest created_at > newest journal `when`
export function getSchemaState(db: AppDatabase, migrationsFolder: string): SchemaState;
export function newerSchemaMessage(): string;          // "Database is newer than the code. ..."
```

`findPendingMigrations` stays and is used by `getSchemaState`. `empty` lets `db:migrate` skip the pre-migration backup for a fresh file (Requirement 3.1).

### `config.ts`

- Export `parseRuntimeMode(raw)` (current private `parseMode` plus the fail-closed default) so the CLI tools apply the same mode rule.
- Add `validateDatabaseFilePath(mode, path)`: in production, a relative path is a config issue naming `JOSSCHAT_DATABASE_FILE` (Requirement 1.3). `loadConfig` calls it, so the API and the Operator_Script get the rule; `tools.ts` calls it for the CLI tools.

Consequence to note: the Operator_Script and the CLI tools run in production mode when `NODE_ENV` is unset, so a relative development path is refused there. Local development therefore sets `NODE_ENV=development` in `.env` (Node's `--env-file` does not override an inline value, so the `dev` script is unaffected). `.env.example`, the README and the Operations_Guide document this line; production hosts never set `NODE_ENV=development`.

### `tools.ts` (shared CLI helpers)

```ts
export interface ToolEnv { mode: RuntimeMode; databaseFile: string; backupDir: string }
export function loadToolEnv(env: EnvSource, opts: { needsBackupDir: boolean }): ToolEnv;   // throws ToolError naming a variable
export function backupFileName(label: 'backup' | 'pre-migrate' | 'pre-restore', now: Date): string;
export function createBackupFile(source: string, dir: string, label: ..., now: Date): BackupResult; // { name, bytes }
export function runIntegrityCheck(file: string): IntegrityResult;  // { ok, integrityProblems, foreignKeyProblems: Map<table, count> }
export function checkLiveDatabase(file: string): IntegrityResult;  // Snapshot in mkdtemp dir, always removed
export function restoreDatabase(input: RestoreInput, deps: RestoreDeps): RestoreOutcome;
export function pruneExpired(db: AppDatabase, now: Date): PruneCounts;  // { session, verification }
export class ToolError extends Error {}  // fixed, path-free messages
export function isBusyError(error: unknown): boolean;  // SqliteError code SQLITE_BUSY
```

**Backup directory** (Requirement 4.6, 4.7): `JOSSCHAT_BACKUP_DIR` if set. In production it must be set, absolute, exist and be writable (`fs.accessSync(dir, W_OK)`). Outside production the default is `apps/api/backups/`, resolved from the module location like `MIGRATIONS_FOLDER` (not from the working directory). If the tool creates the directory, it uses `mkdirSync(dir, { mode: 0o700 })` followed by `chmodSync(dir, 0o700)`; an existing directory's mode is left alone.

**Backup file** (Requirement 4.1 to 4.5, 4.8). One approach for every label (`backup`, `pre-migrate`, `pre-restore`); no `db.backup()` fallback. Name `josschat-<label>-<YYYYMMDDTHHmmssSSSZ>.db`. Steps:

1. Reserve the final name with `openSync(path, 'wx', 0o600)` and close it. `wx` (`O_CREAT|O_EXCL`) fails with `EEXIST` on any existing file, so no backup, including Pre_Migration_Backups and Restore_Safety_Backups, ever overwrites a file, and two concurrent runs cannot share a name. On `EEXIST` the tool exits 1 without retrying under another name.
2. `chmodSync(path, 0o600)` right away. The process umask can only remove bits from the `0o600` creation mode, so the explicit `chmod` only makes the result independent of umask.
3. Open the source in `readonly` mode and run `VACUUM INTO ?` with the bound path. `VACUUM INTO` reads one transaction snapshot, includes committed WAL content, writes nothing to the source and runs synchronously. It writes into the reserved empty file and keeps its mode (verified, see Verified facts; a group 4 test asserts content, mode 0600 and the refusal of an existing database).
4. `runIntegrityCheck`. On any failure after step 1, delete only the file this run reserved and throw.

**Integrity_Check** (Requirement 6): open read-only, `PRAGMA integrity_check` (count of rows other than `ok`) and `PRAGMA foreign_key_check` (grouped by table name). Output never includes row contents or rowids.

**Prune** (Requirement 8): one `db.transaction`:
`DELETE FROM session WHERE expires_at < now − 7 days` and `DELETE FROM verification WHERE expires_at < now`, through Drizzle `lt`. Returns per-table `changes`. Reports, Blocks and attestations are not referenced. `now` is injected for boundary tests.

### `lockFile.ts` (Database_Lock)

One small module coordinates every process that opens the Database_File. It is a shared/exclusive lock built from plain files next to the Database_File:

- Exclusive gate: `<db>.lock`.
- Shared holders: directory `<db>.locks/` (created `0o700`), one file per holder. The API uses the fixed name `api.json`; other holders use `<role>-<pid>-<random hex>.json`.

Every lock file is created with `openSync(path, 'wx', 0o600)` (`O_CREAT|O_EXCL`), so creation is atomic, and contains `{"pid":<n>,"command":"<role>","hostname":"<os.hostname()>","startedAt":"<ISO>"}`.

| Command | Lock | Runs alongside the API |
|---|---|---|
| API_Server | shared, plus the `api.json` slot (a second API on the same file is refused) | n/a |
| Operator_Script (`testers`) | shared | yes |
| `db:backup`, `db:check` (read-only) | shared | yes |
| `db:prune` | shared (short write transaction, busy timeout) | yes |
| `db:migrate`, including `--init` | exclusive | no |
| `db:restore` (confirmed run only; the dry run takes no lock) | exclusive | no |

```ts
export type LockCommand = 'api' | 'operator' | 'backup' | 'check' | 'prune' | 'migrate' | 'restore';
export function acquireShared(dbFile: string, command: Exclude<LockCommand, 'migrate' | 'restore'>): LockHandle;
export function acquireExclusive(dbFile: string, command: 'migrate' | 'restore'): LockHandle;
export interface LockHandle { release(): void }  // idempotent; removes only its own file, after checking pid and startedAt
export class LockRefusedError extends Error { readonly lockFileName: string; readonly holder?: LockRecord }
```

**Acquire protocol** (each side writes its own marker, then checks the other's; at worst both refuse, never both proceed):

- Shared: create the holder file, then look at `<db>.lock`. If it exists (after the stale rule below), remove the own holder file and refuse.
- Exclusive: create `<db>.lock`, then list `<db>.locks/`. If any holder file remains after the stale rule, remove `<db>.lock` and refuse.

Result: restore and migrate refuse while the API, the Operator_Script or any maintenance command holds the lock, and every other command refuses while restore or migrate holds it.

**Stale rule.** A lock file counts as stale only when all of these hold: it parses as a valid record, `hostname` equals `os.hostname()`, and `process.kill(pid, 0)` throws `ESRCH`. Any other outcome refuses: the process is alive, `EPERM`, an unreadable, empty or corrupt file, a different hostname, or any other error from the PID check (for example a platform without signal-0 support). The refusal message names the lock file by its file name (not the full path), the recorded PID, command and hostname when known, and tells the Operator to confirm on that host that the process is gone (`ps -p <pid>`) and then delete the named file by hand.

**Race-safe takeover.** For a stale file:

1. `renameSync(lockPath, lockPath + '.stale-<own pid>-<random hex>')`. `ENOENT` means another process removed it first: restart the acquire once.
2. Read the renamed file and compare `pid` and `startedAt` with what was inspected. If they differ, another process replaced the stale file between the read and the rename; put it back with `linkSync(renamed, lockPath)` (fails instead of overwriting), unlink the renamed copy and refuse.
3. Unlink the renamed file, then create the lock with `wx` again. `EEXIST` here means another process won the race: refuse. There is at most one retry.

The API acquires its shared lock after config load and before opening the database. All commands release the lock on every exit path (`finally` in CLIs, `createShutdown` in the API). The lock covers processes on the same host that use these commands; see the restore limits.

### `restoreCli.ts` / `restoreDatabase` (Requirement 5)

Usage: `pnpm --filter @josschat/api db:restore <backup-file> [--yes]`.

```mermaid
flowchart TD
  A[Validate source: exists, Integrity_Check, schema not newer] -->|fail| X[exit 1, no change]
  A --> B{--yes?}
  B -->|no| D[Print source name, size, schema state, target variable; exit 0]
  B -->|yes| L[acquireExclusive restore]
  L -->|any holder, or owner undetermined| X
  L --> S[Restore_Safety_Backup of current file, if it exists]
  S -->|fail| X2[release lock, exit 1]
  S --> E["Open target, timeout 0: PRAGMA journal_mode=DELETE"]
  E -->|SQLITE_BUSY or result not 'delete'| X2
  E --> T["wx-create target.restore.tmp (EEXIST refuses), VACUUM INTO it from source, Integrity_Check tmp"]
  T --> RN[fsync, rename tmp over target, remove leftover -wal/-shm, fsync dir]
  RN --> P{getSchemaState}
  P -->|pending| PM[Print db:migrate command]
  P --> W[Print restored-state warning]
  PM --> W
  W --> Z[release lock, exit 0]
```

Source validation runs before any lock or file change, so a failing source leaves the Database_File, its companions and the lock files untouched.

Additional safeguard, not a guarantee: switching a WAL database to `journal_mode=DELETE` needs an exclusive SQLite lock and fails with `SQLITE_BUSY` while another connection holds a lock on the database. It runs with busy timeout 0 and after the safety backup, because it rewrites the header of the file that is about to be replaced. It also checkpoints and removes the old `-wal` and `-shm`. It cannot see a connection that holds no lock at that moment or a process that opens the file after the check, so the Database_Lock is the primary guard and this check only catches processes that bypass it. The test suite records whether an idle second connection and an open read transaction are detected; the Operations_Guide states the result and calls the check a safeguard, not a guarantee.

**Restored state.** A restore returns the whole database to the backup's point in time. Sessions revoked after the backup become valid again until they expire, removed or disabled Tester accounts come back, password changes are undone, and Reports, Blocks and attestations created after the backup are lost (they remain only in the Restore_Safety_Backup). The restore output and the Operations_Guide tell the Operator to review Tester accounts and Sessions with the Operator_Script right after a restore and, when unsure, to revoke all Sessions of affected Testers (or of all Testers) before starting the API.

Documented limits (Requirement 11.3): PID reuse can make a stale lock look alive (the Operator verifies and removes it by hand); a process that ignores the Database_Lock and opens the file between the exclusive check and the rename is not detected; other hosts and network file systems with unreliable locking are not covered. The Operator must stop the API first in all cases.

### `migrateCli.ts` (Requirement 1.4 to 1.6, 3)

- Both forms take the exclusive Database_Lock (`migrate`) before touching the file and release it in `finally`, so a migration never runs under a live API, Operator_Script or maintenance command.
- `--init`: refuse if the file exists; require the parent directory to exist; open in `create` mode, migrate, print "Initialized new database". No backup (nothing to back up).
- Without `--init`: a missing file prints the init command and takes no lock. Otherwise open in `existing` mode, then `getSchemaState`:
  - `newer` → exit 1.
  - `current` → "Database is up to date", no backup.
  - `pending` → `createBackupFile(..., 'pre-migrate')` (closing the migration connection first is unnecessary; the backup uses a separate read-only connection), then `runMigrations`. On failure, Drizzle's transaction rolls back; print the backup file name and exit 1.
  - `empty` on an existing file (for example an empty file created by hand) → migrate without backup.

### `index.ts` and `shutdown.ts` (Requirement 1, 2, 7)

Startup order: `loadConfigOrExit` → existence check (`fs.existsSync`; message names `JOSSCHAT_DATABASE_FILE` and `db:migrate --init`) → directory writability (`accessSync(dirname, W_OK)`, needed for WAL files and the lock) → `acquireShared(file, 'api')` → `openDatabase(existing)` → `getSchemaState` (pending or newer exits) → services → `serve`.

```ts
export function createShutdown(deps: {
  closeServer(cb: () => void): void; stopRuntime(): void; closeDatabase(): void; releaseLock(): void;
  logger: Logger; exit(code: number): void; deadlineMs?: number; // default 10_000
  setTimer?: typeof setTimeout;
}): { shutdown(reason: 'signal' | 'error'): void };
```

- First call: log `server.stopping`, stop the runtime, start an unref'd deadline timer, call `closeServer`.
- Server closed in time: close database, release lock, `exit(0)` (or `exit(1)` for `error`).
- Deadline first: log `server.shutdown-timeout`, close database, release lock, `exit(1)`.
- Later calls are ignored; database close and lock release run once (`DatabaseHandle.close` is already idempotent).
- `server.on('error')` calls `shutdown('error')` instead of `process.exit(1)`. Startup failures after the database is open (ICE config, auth) close the database and release the lock before exiting.

## Data Models

No schema change and no migration.

| Item | Format |
|---|---|
| Backup_File | `josschat-<label>-<UTC stamp>.db`, mode 0600, in Backup_Directory; plain SQLite file (rollback journal mode until opened by `openDatabase`) |
| Database_Lock | exclusive gate `<db>.lock` and shared holders in `<db>.locks/` (`api.json`, `<command>-<pid>-<hex>.json`); JSON `{pid, command, hostname, startedAt}`, files 0600, directory 0700; stale copies `*.stale-<pid>-<hex>` exist only during a takeover |
| Restore temp | `<db>.restore.tmp`, created with `wx` in the same directory as the Database_File so `rename` is atomic; a leftover file refuses the restore until the Operator removes it |
| Snapshot | `mkdtemp(os.tmpdir()/josschat-check-)/snapshot.db`, directory removed in `finally` |
| Retention | `session.expires_at < now − 7 d`; `verification.expires_at < now`; nothing else |

Existing tables already meet Requirement 8.1: `session.ip_address` exists only because Better Auth declares it and is always NULL (`schema.ts:9-13`); the audit re-confirms this.

## Error Handling

| Situation | Behavior |
|---|---|
| Database_File missing (API, testers, tools, `db:migrate`) | Exit 1, names `JOSSCHAT_DATABASE_FILE` and `db:migrate --init`; nothing created |
| Directory not writable | Exit 1, names `JOSSCHAT_DATABASE_FILE` |
| Relative path in production | Config issue naming the variable; exit 1 |
| Backup dir missing / relative / unwritable in production | Exit 1, names `JOSSCHAT_BACKUP_DIR` |
| Schema newer than code | Exit 1, `newerSchemaMessage()` |
| `SQLITE_BUSY` after 5000 ms | Fixed message "Database is busy; try again" (no SQL or rows); exit 1 |
| Backup or Integrity_Check failure | Delete only the current run's file; exit 1 |
| Database_Lock held by a live process | Exit 1, names the lock file name and the holder's command and PID; restore and migrate add "Stop the API server and any process using the database"; no file changed |
| Database_Lock owner undetermined (`EPERM`, corrupt or unreadable file, other hostname, PID check error) | Exit 1, refuse; message explains how to verify the PID on the recorded host and delete the named lock file by hand |
| Restore guard trips (SQLite exclusive check) | Exit 1, "Stop the API server and any process using the database"; Database_File unchanged, Restore_Safety_Backup kept |
| Restore fails after the safety backup | Target left as it was or as the complete source (rename is atomic); message names the Restore_Safety_Backup |
| Integrity problems | Exit 1, per-table counts only |
| Prune failure | Transaction rolled back; exit 1 |
| Shutdown deadline | `server.shutdown-timeout` log, exit 1 |

Messages name variables, commands, migration tags and Backup_File names, never full paths of the Database_File, row data or other configuration values (Requirement 1.7).

## Testing Strategy

No Correctness Properties section and no property-based tests in this milestone: the feature is file I/O, process lifecycle and fixed retention rules with a small input space, so fast-check adds little over example tests (Requirement 11.5).

Focused, example-based Vitest integration tests only, each on files under `mkdtemp(os.tmpdir())`, never the developer's database. Tests sit next to the code (`tools.test.ts`, `lockFile.test.ts`, `shutdown.test.ts`, `client.test.ts`, extended `pendingMigrations.test.ts`, `config.test.ts`). Lock holders that must be "live" use the test process's own PID; "dead" holders use the PID of a child process that has already exited.

| Area | Tests |
|---|---|
| Persistence across reopen | Write a Tester, attestation, Report and Block, close, reopen in `existing` mode: rows present, `journal_mode` is `wal`, `foreign_keys` on |
| Startup refusal | `openDatabase(existing)` on a missing path throws and creates no file; API startup helper exits 1 with the init command; unwritable directory refused |
| Initialization | `db:migrate --init` creates and migrates; refuses an existing file without applying migrations; refuses a missing parent directory; plain `db:migrate` on a missing file creates nothing and names `--init` |
| Production paths | Relative `JOSSCHAT_DATABASE_FILE` and relative or unset `JOSSCHAT_BACKUP_DIR` rejected in production, accepted (with default dir) in development |
| Busy timeout | `pragma('busy_timeout')` returns 5000 on every mode; `isBusyError` maps a held write lock to the fixed message |
| Migration compatibility | Schema states `empty`, `current`, `pending`, `newer` (row with `created_at` above the newest journal `when`); API and Operator_Script startup helpers refuse pending and newer; `db:migrate` refuses newer without applying; Pre_Migration_Backup created only when pending and not empty; failing temp migration leaves schema unchanged and reports the backup name |
| Backup | A second connection inserts rows in a loop inside committed transactions while `createBackupFile` runs; the backup passes Integrity_Check and its row count equals a committed count; source unchanged; file mode 0600 under a permissive umask (`process.umask(0o022)` set and restored in the test); created default directory mode 0700; an existing name (also for `pre-migrate` and `pre-restore`) refused and left byte-identical; `VACUUM INTO` writes the reserved empty file |
| Integrity check | Snapshot removed on success and on thrown error; foreign-key violation reported as table plus count |
| Restore | Dry run changes nothing and takes no lock; refused while a shared lock is held by `api`, `operator`, `backup`, `check` or `prune`, and while `migrate` holds the exclusive lock; refused for a corrupt or newer source with the Database_File byte-identical and no lock left behind; confirmed restore creates a Restore_Safety_Backup, leaves content equal to the source, no stale `-wal`/`-shm`, and prints the pending-migration command and the restored-state warning; SQLite exclusive check outcome recorded for an idle connection and an open read transaction |
| Lock file | Shared holders coexist; second `api` refused; exclusive refused while any shared holder exists and vice versa; stale (`ESRCH`, same host) gate and holder taken over; refused for corrupt file, other hostname and `EPERM` (simulated by an injected `kill`); takeover race: a replaced file between inspect and rename is put back and the acquire refused; release idempotent and removes only its own file |
| Prune | Session expired exactly 7 days ago kept, 7 days plus 1 ms deleted, unexpired kept; verification at `now` kept, `now − 1 ms` deleted; Reports, Blocks, attestations untouched; forced failure rolls back both deletes |
| Shutdown | Fake timers: normal close exits 0 after closing the database and releasing the lock; hung `closeServer` triggers `server.shutdown-timeout` and exit 1 at 10 s with database closed and lock released; second signal ignored; database closed once; error path closes database and releases the lock |

Targeted tests and `pnpm --filter @josschat/api typecheck` run after each task. Full verification (`pnpm test`, `pnpm typecheck`) runs once at the final checkpoint. Manual checks (backup while the API runs, restore, pre-migration backup, Ctrl+C shutdown) go into `docs/m4-1-manual-verification.md`, separate from automated results.

### Audit, notices and docs

- Audit: follow the skill exactly; commands run once (`pnpm audit --prod`, `pnpm audit`, `pnpm licenses list --prod --json`); optional integrity check only with approval and on a Snapshot. Report sections per skill area with the Finding table plus a disposition column and an "awaiting approval" state. Confirmed, applicable critical and high security Findings are listed first.
- Re-verification: after group 5, re-run the database checks of skill section 1 and every check that produced a Finding; append results with dates.
- `THIRD_PARTY_NOTICES.md` at the repo root: MediaPipe Tasks Vision WASM and the two `.task` models (source URL and version from `setup-models.mjs`, license from the package and model card as recorded by the audit) and production dependencies whose license requires attribution, with the required license or NOTICE text. No LICENSE file is added.
- Docs: README "Database migration" becomes "Database setup and operations" (init, migrate, backup, restore, check, prune, exit codes, `NODE_ENV=development` in the local `.env`, which commands may run alongside the API, manual removal of a stale lock, restore limits including that the SQLite exclusive check is a safeguard and not a guarantee, the restored-state warning and post-restore review of Testers and Sessions, persistent storage and personal-data warnings); `.env.example` adds `NODE_ENV=development` and `JOSSCHAT_BACKUP_DIR`.

## Implementation Task Grouping

1. **Technical audit (read-only)**: run the skill, write `docs/m4-1-technical-audit.md` with dispositions, every Finding marked awaiting approval.
2. **Approval gate**: stop and ask the user which Findings to fix in M4.1. No remediation starts without explicit approval; unapproved Findings stay awaiting approval, follow-up or accepted risk.
3. **Database open, init and schema state**: `client.ts` modes and explicit timeout, `getSchemaState`, production path rule in `config.ts`, `migrateCli.ts --init`, API and Operator_Script startup checks, test updates for `mode: 'create'`, `.gitignore`, `NODE_ENV=development` line in `.env` if absent.
4. **Backup, check, migration backup and prune**: `tools.ts`, `backupCli.ts`, `checkCli.ts`, `pruneCli.ts`, pre-migration backup, package scripts, tests.
5. **Database_Lock, restore and shutdown**: `lockFile.ts`, wiring into every command in the lock table, `restoreCli.ts`, `shutdown.ts`, `index.ts` wiring, tests; plus the audit fixes approved in group 2.
6. **Re-verification, notices and docs**: re-run audit checks, `THIRD_PARTY_NOTICES.md`, README, `.env.example`, manual verification doc, final full test and type check.
