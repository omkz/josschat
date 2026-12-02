# Requirements Document

## Introduction

M4.1 is the first slice of M4 (closed beta readiness, `docs/PRD.md`). It records a technical audit of persistence, dependencies and licenses, then makes the existing SQLite persistence safe to run for a closed beta.

The API already persists Better Auth data (`user`, `session`, `account`, `verification`), adult self-attestations (`attestation`), Blocks (`block`) and Reports (`report`) in one SQLite file set by `JOSSCHAT_DATABASE_FILE` (`apps/api/src/infrastructure/database/schema.ts`). Each connection enables WAL and foreign keys (`client.ts`). The API and the Operator_Script refuse to start with pending migrations (`pendingMigrations.ts`, `index.ts`, `scripts/testers.ts`). Drizzle applies all pending migrations in one transaction (`drizzle-orm` `sqlite-core/dialect.js`, `BEGIN`/`COMMIT`/`ROLLBACK`). SQLite stays the database. Matchmaking state stays in memory by design and is not part of this milestone.

Gaps found in the current code, which these requirements address:

- `busy_timeout` is not set explicitly (`client.ts`). This is not a defect: better-sqlite3 13.2.0 defaults its `timeout` option to 5000 ms (`node_modules/.pnpm/better-sqlite3@13.2.0/node_modules/better-sqlite3/lib/database.js:40`) and passes it to `sqlite3_busy_timeout` (`src/objects/database.cpp:191`). M4.1 only makes the value explicit.
- `openDatabase` creates a new, empty file when the path does not exist, so a mistyped `JOSSCHAT_DATABASE_FILE` produces a "pending migrations" message instead of a clear "database not found" error, and `db:migrate` then initializes a database in the wrong place.
- The pending-migration check does not detect a database whose applied migrations are newer than the code (for example after a code rollback or a restore of a newer backup). The API then starts against an unknown schema.
- `db:migrate` applies migrations without taking a backup first (`migrateCli.ts`), contrary to the steering rule "back up before migrations".
- No backup, restore or integrity-check procedure exists.
- On SIGINT/SIGTERM the database is closed only after `server.close()` finishes, with no deadline. The `server.on('error')` path exits without closing the database (`index.ts`).
- Expired `session` and `verification` rows are kept indefinitely. No retention command exists.
- No technical audit has been recorded. The repository has no LICENSE, NOTICE or third-party notices file.

The audit procedure is the workspace skill `.kiro/skills/technical-audit/SKILL.md`. The audit runs before the persistence changes, is read-only, and records Findings first. Fixes happen only after the user approves them.

## Glossary

- **API_Server**: The Hono on Node.js process started from `apps/api/src/index.ts`.
- **Database_Client**: The module that opens SQLite connections for the API_Server and all operator tools (`apps/api/src/infrastructure/database/client.ts`).
- **Database_File**: The SQLite file named by `JOSSCHAT_DATABASE_FILE`, together with its `-wal` and `-shm` companion files.
- **Live_Database**: The Database_File while the API_Server or an operator tool holds an open connection to it.
- **Operator**: A person with shell access to the host who runs operator commands locally. No network endpoint exposes operator commands.
- **Operator_Script**: The existing `pnpm --filter @josschat/api testers` command for Tester accounts, Sessions, Reports and Blocks.
- **Migration_Runner**: The `pnpm --filter @josschat/api db:migrate` command.
- **Init_Flag**: The `--init` argument of the Migration_Runner. It is the only path allowed to create a new Database_File.
- **Database_Tool**: The local operator commands added in this milestone: `db:backup`, `db:restore`, `db:check` and `db:prune` in `apps/api/package.json`.
- **Schema_Version**: The newest migration recorded in the Database_File, compared with the entries of `apps/api/drizzle/meta/_journal.json`.
- **Backup_Directory**: The local directory where the Database_Tool and the Migration_Runner write Backup_Files. Set by `JOSSCHAT_BACKUP_DIR`; outside production it defaults to the gitignored `apps/api/backups/` directory.
- **Backup_File**: A single, self-contained SQLite file produced with the SQLite Online Backup API (or `VACUUM INTO`) from one transaction snapshot of the Live_Database, including committed WAL content.
- **Pre_Migration_Backup**: A Backup_File the Migration_Runner creates before applying pending migrations.
- **Restore_Safety_Backup**: A Backup_File of the current Database_File that the Database_Tool creates before a restore replaces the Database_File.
- **Snapshot**: A temporary Backup_File used only for an Integrity_Check and deleted afterwards.
- **Integrity_Check**: `PRAGMA integrity_check` and `PRAGMA foreign_key_check` run on a read-only connection to a Snapshot or Backup_File.
- **Database_Lock**: Lock files next to the Database_File, created atomically and recording owner process ID, command, hostname and start time. The API_Server, the Operator_Script, `db:backup`, `db:check` and `db:prune` hold it shared; the Migration_Runner and a confirmed `db:restore` hold it exclusively.
- **Shutdown_Deadline**: The maximum time between a shutdown signal and process exit.
- **Technical_Audit_Skill**: The read-only audit procedure in `.kiro/skills/technical-audit/SKILL.md`.
- **Auditor**: The agent or person who executes the Technical_Audit_Skill and implements approved fixes.
- **Test_Suite**: The Vitest tests of `apps/api`, run with `pnpm --filter @josschat/api test`.
- **Audit_Report**: The recorded result of the Technical_Audit_Skill at `docs/m4-1-technical-audit.md`.
- **Finding**: One Audit_Report entry with severity (critical, high, medium, low, info), area, evidence, confirmed or suspected label, recommended action and disposition.
- **Third_Party_Notices**: The committed `THIRD_PARTY_NOTICES.md` file at the repository root with the attribution that bundled assets and production dependencies require.
- **Operations_Guide**: The setup and operations documentation for persistence (README section or a file under `docs/`).

## Requirements

### Requirement 1: Database location and startup validation

**User Story:** As an Operator, I want the API_Server to refuse a wrong or unusable database location, so that testers never run against an empty or misplaced database.

#### Acceptance Criteria

1. WHEN the API_Server, the Operator_Script or the Database_Tool starts and the Database_File does not exist, THE API_Server, THE Operator_Script and THE Database_Tool SHALL exit with code 1 and a message that names `JOSSCHAT_DATABASE_FILE` and the Migration_Runner initialization command, without creating a file.
2. WHEN the API_Server starts and the directory containing the Database_File is not writable by the process, THE API_Server SHALL exit with code 1 and a message that names `JOSSCHAT_DATABASE_FILE`.
3. WHERE the runtime mode is production, THE API_Server, THE Operator_Script, THE Migration_Runner and THE Database_Tool SHALL require `JOSSCHAT_DATABASE_FILE` to be an absolute path and SHALL exit with code 1 and a message naming the variable when the path is relative.
4. WHEN the Migration_Runner runs without the Init_Flag and the Database_File does not exist, THE Migration_Runner SHALL exit with code 1 without creating a file and SHALL name the Init_Flag in its message.
5. WHEN the Migration_Runner runs with the Init_Flag and the Database_File does not exist, THE Migration_Runner SHALL create the Database_File only if the containing directory already exists, apply all migrations, and report that a new database was initialized.
6. IF the Migration_Runner runs with the Init_Flag and the Database_File already exists, THEN THE Migration_Runner SHALL exit with code 1 without applying any migration.
7. THE API_Server SHALL print startup database errors that name only variables, commands and migration tags, without file paths, file contents or other configuration values.

### Requirement 2: Connection settings and schema version agreement

**User Story:** As an Operator, I want every connection to wait briefly for locks and the API_Server to refuse an unknown schema, so that concurrent operator commands do not fail at random and a rollback cannot corrupt data.

#### Acceptance Criteria

1. THE Database_Client SHALL set `journal_mode = WAL`, `foreign_keys = ON` and an explicit busy timeout of 5000 ms on every connection it opens.
2. IF a write waits longer than the busy timeout, THEN THE calling command SHALL report a fixed database-busy message, without SQL text or row data.
3. WHEN the API_Server, the Operator_Script or the Database_Tool opens the Database_File and the Schema_Version is newer than the newest journal entry, THE API_Server, THE Operator_Script and THE Database_Tool SHALL exit with code 1 and a message stating that the database is newer than the code.
4. THE API_Server and the Operator_Script SHALL keep refusing to start while migrations are pending.

### Requirement 3: Migration safety

**User Story:** As an Operator, I want a backup taken before every migration and migrations applied all-or-nothing, so that a failed migration can be undone.

#### Acceptance Criteria

1. WHEN the Migration_Runner finds pending migrations and the Database_File already contains applied migrations or tables, THE Migration_Runner SHALL create a Pre_Migration_Backup in the Backup_Directory before applying any migration.
2. IF the Pre_Migration_Backup cannot be created or fails its Integrity_Check, THEN THE Migration_Runner SHALL apply no migration and SHALL exit with code 1.
3. WHEN a pending migration fails, THE Migration_Runner SHALL leave the Database_File at the Schema_Version it had before the run and SHALL report the Pre_Migration_Backup file name.
4. WHEN the Migration_Runner finds no pending migrations, THE Migration_Runner SHALL report that the database is up to date and SHALL create no Backup_File.
5. IF the Schema_Version is newer than the newest journal entry, THEN THE Migration_Runner SHALL apply no migration and SHALL exit with code 1.

### Requirement 4: Consistent online backup

**User Story:** As an Operator, I want to back up the database while the API_Server runs, so that tester accounts, attestations, Reports and Blocks survive host loss.

#### Acceptance Criteria

1. WHEN the Operator runs `db:backup`, THE Database_Tool SHALL write one Backup_File from a single transaction snapshot of the Live_Database using the SQLite Online Backup API or `VACUUM INTO`, without copying the Database_File, `-wal` or `-shm` files directly.
2. WHILE the API_Server is running, THE Database_Tool SHALL complete `db:backup` without stopping the API_Server and without writing to the Live_Database.
3. THE Database_Tool SHALL name each Backup_File with a UTC timestamp, SHALL refuse to overwrite an existing file, and SHALL create the Backup_File with permissions readable and writable by the owner only.
4. WHEN a Backup_File is written, THE Database_Tool SHALL run an Integrity_Check on the Backup_File and SHALL report the file name, size and check result.
5. IF the backup or its Integrity_Check fails, THEN THE Database_Tool SHALL delete the partial or failed Backup_File and SHALL exit with code 1.
6. WHERE the runtime mode is production, THE Database_Tool and the Migration_Runner SHALL require `JOSSCHAT_BACKUP_DIR` to be set to an absolute path of an existing, writable directory, and SHALL exit with code 1 and a message naming `JOSSCHAT_BACKUP_DIR` otherwise.
7. WHERE the runtime mode is not production and `JOSSCHAT_BACKUP_DIR` is unset, THE Database_Tool and the Migration_Runner SHALL use `apps/api/backups/`, creating it with owner-only permissions if it does not exist.
8. THE Database_Tool and the Migration_Runner SHALL never delete Backup_Files except a partial or failed Backup_File of the current run.

### Requirement 5: Restore from backup

**User Story:** As an Operator, I want a guarded offline restore command, so that I can recover from data loss or a failed migration without losing the current data by mistake.

#### Acceptance Criteria

1. WHEN the Operator runs `db:restore` without an explicit confirmation flag, THE Database_Tool SHALL print what would be replaced and SHALL exit without changing any file.
2. IF the Database_Lock is held by the API_Server, the Operator_Script, the Migration_Runner or another Database_Tool command, or its owner cannot be positively determined to be a dead process on the same host, THEN THE Database_Tool SHALL refuse the restore and SHALL exit with code 1 and a message asking the Operator to stop that process or to verify and remove the stale lock by hand.
3. IF an exclusive lock on the Database_File cannot be acquired, THEN THE Database_Tool SHALL refuse the restore and SHALL exit with code 1 and a message asking the Operator to stop every process that uses the database.
4. IF the source Backup_File fails its Integrity_Check or has a Schema_Version newer than the newest journal entry, THEN THE Database_Tool SHALL refuse the restore and SHALL exit with code 1 before changing any file.
5. WHEN a confirmed restore starts and a Database_File exists, THE Database_Tool SHALL create a Restore_Safety_Backup before replacing the Database_File.
6. WHEN a confirmed restore completes, THE Database_Tool SHALL leave a Database_File equal in content to the source Backup_File, with no stale `-wal` or `-shm` file from the replaced database.
7. WHEN a restored Database_File has pending migrations, THE Database_Tool SHALL report the Migration_Runner command to run before starting the API_Server.

### Requirement 6: Integrity verification

**User Story:** As an Operator, I want to verify database integrity without touching the live file, so that I can detect corruption before testers are affected.

#### Acceptance Criteria

1. WHEN the Operator runs `db:check`, THE Database_Tool SHALL create a Snapshot, run the Integrity_Check on the Snapshot and report OK or the number of problems found.
2. THE Database_Tool SHALL open the Live_Database read-only for `db:check` and SHALL run no checkpoint or write on the Live_Database.
3. WHEN `db:check` ends, on success or failure, THE Database_Tool SHALL delete the Snapshot.
4. THE Database_Tool SHALL report Integrity_Check problems by table name and problem count only, without row contents.
5. IF the Integrity_Check reports problems, THEN THE Database_Tool SHALL exit with code 1.

### Requirement 7: Graceful shutdown

**User Story:** As an Operator, I want the API_Server to close the database on every exit path within a bounded time, so that the WAL is checkpointed and no write is cut off.

#### Acceptance Criteria

1. WHEN the API_Server receives SIGINT or SIGTERM, THE API_Server SHALL stop accepting new requests, close the Database_File connection, release the Database_Lock and exit within a Shutdown_Deadline of 10 seconds.
2. IF the HTTP server has not closed when the Shutdown_Deadline expires, THEN THE API_Server SHALL close the Database_File connection, release the Database_Lock, log a `server.shutdown-timeout` event and exit with code 1.
3. IF the API_Server exits because of a server error or a startup failure after the Database_File was opened, THEN THE API_Server SHALL close the Database_File connection and release the Database_Lock before exiting.
4. WHEN a second shutdown signal arrives during shutdown, THE API_Server SHALL keep the running shutdown and close the Database_File connection once.

### Requirement 8: Data minimization and retention

**User Story:** As the product owner, I want persisted data limited to what the closed beta needs and expired login data removed on request, so that the database holds as little personal data as possible.

#### Acceptance Criteria

1. THE API_Server SHALL persist only the tables listed in `schema.ts`, with no raw media, landmarks, SDP, ICE candidates, passwords in plain text, TURN credentials or IP addresses.
2. WHEN the Operator runs `db:prune`, THE Database_Tool SHALL delete `session` rows whose expiry is more than 7 days in the past and `verification` rows whose expiry is in the past.
3. THE Database_Tool SHALL never delete Reports, Blocks or attestations in `db:prune`.
4. THE API_Server SHALL run no scheduled or background retention; retention runs only when the Operator runs `db:prune`.
5. WHEN `db:prune` completes, THE Database_Tool SHALL report the number of deleted rows per table, without row contents.
6. THE Database_Tool SHALL run `db:prune` as one transaction, so that a failure leaves every table unchanged.

### Requirement 9: Technical audit

**User Story:** As the product owner, I want a recorded technical audit before the closed beta, so that persistence, dependency and license risks are known and tracked.

#### Acceptance Criteria

1. THE Auditor SHALL run the Technical_Audit_Skill before any change for Requirements 1 to 8 is made.
2. THE Audit_Report SHALL record the result of every check in sections 1 to 3 of the Technical_Audit_Skill, with each check marked OK, issues found or not checked with a reason.
3. THE Audit_Report SHALL list each Finding with severity, area, confirmed or suspected label, evidence as a file and line or a command, and a recommended action.
4. WHILE the Technical_Audit_Skill runs, THE Auditor SHALL change no dependency, lockfile, source file, migration or database, and SHALL open the Database_File only to create a Snapshot.
5. WHERE the Operator approves the optional database integrity check, THE Auditor SHALL run the Integrity_Check on a Snapshot and delete the Snapshot afterwards.
6. THE Audit_Report SHALL list the commands that were run, and SHALL contain no secrets, credentials, tokens, session data or personal data.
7. THE Audit_Report SHALL record the license and source of every MediaPipe WASM and model file that `pnpm setup:models` places in `apps/web/public/models/`, and the attribution the product must ship.

### Requirement 10: Finding triage and approved fixes

**User Story:** As the product owner, I want to approve each audit fix before it is made, so that the audit does not cause unreviewed changes.

#### Acceptance Criteria

1. THE Audit_Report SHALL give every Finding one disposition: fix in M4.1, follow-up, or accepted risk with a reason.
2. THE Audit_Report SHALL list confirmed, applicable critical and high security Findings first, as the proposed fixes for M4.1.
3. WHILE a Finding has no user approval, THE Auditor SHALL leave the Finding unfixed and mark the Finding as awaiting approval in the Audit_Report.
4. WHEN the user approves a fix, THE Auditor SHALL implement the fix with an example-based Vitest test or a recorded manual check and SHALL link the Finding to the change in the Audit_Report.
5. WHEN Requirements 1 to 8 and the approved fixes are implemented, THE Auditor SHALL re-run each audit check that produced a Finding or covers changed persistence code, and SHALL record the new result in the Audit_Report.

### Requirement 11: Operations documentation and verification

**User Story:** As an Operator, I want documented and tested persistence procedures, so that I can run them correctly on any host.

#### Acceptance Criteria

1. THE Operations_Guide SHALL document `JOSSCHAT_DATABASE_FILE`, `JOSSCHAT_BACKUP_DIR` with its development default, the fresh-install procedure with the Init_Flag, and the `db:migrate`, `db:backup`, `db:restore`, `db:check` and `db:prune` commands with their exit codes.
2. THE Operations_Guide SHALL state that production requires persistent storage for the Database_File and the Backup_Directory, that Backup_Files contain personal data, that Backup_Files are never deleted automatically, and that Backup_Files stay out of git and out of any publicly served directory.
3. THE Operations_Guide SHALL state the limits of the restore guard: the Database_Lock detects the API_Server, the Operator_Script and the Database_Tool commands on the same host; the SQLite exclusive lock check is an additional safeguard and not a guarantee; and neither detects processes on other hosts, processes that bypass the Database_Lock, or processes on network file systems with unreliable locking.
4. THE Operations_Guide SHALL contain manual verification steps for backup while the API_Server runs, restore, pre-migration backup and shutdown, recorded separately from automated test results.
5. THE Test_Suite SHALL cover Requirements 1 to 8 with example-based tests that use temporary database files instead of the developer's Database_File.

### Requirement 12: Third-party notices

**User Story:** As the product owner, I want the attribution that bundled assets and dependencies require shipped with the product, so that the commercial closed beta meets license obligations.

#### Acceptance Criteria

1. THE Third_Party_Notices SHALL list each bundled MediaPipe WASM and model file and each production dependency whose license requires attribution, with name, version, license and source.
2. THE Third_Party_Notices SHALL include the license or NOTICE text that those licenses require to be reproduced.
3. THE Auditor SHALL not add a repository LICENSE file or select a license for JossChat without explicit user approval.

## Out of scope

- Admin dashboard or any web UI for operator tasks, or a database admin framework.
- UI polish and frontend changes, except a link to the Third_Party_Notices if the user approves one.
- Deployment and hosting configuration, provider selection, Docker or volume setup.
- TURN integration and ICE configuration changes.
- Connection handling, signaling, WebRTC and DataChannel changes.
- Public matchmaking, payments and other PRD P2 items.
- Moving matchmaking, queue or cooldown state into the database.
- Multi-instance deployment, replication, or a database server other than SQLite.
- Off-host or cloud backups, scheduled backup or retention jobs, background jobs, automatic Backup_File deletion, and backup encryption.
- Automatic deletion of Reports, Blocks or attestations.
- New runtime dependencies. better-sqlite3 already provides the Online Backup API (`db.backup()`).
- Selecting a repository license.
- Automatic fixes of audit Findings without user approval.

## Decisions

Recorded from the user's review of the first draft:

1. SQLite stays; no architectural change beyond these requirements.
2. Retention is manual only (`db:prune`): sessions expired more than 7 days ago and expired verification rows. Reports, Blocks and attestations are never deleted automatically.
3. Backup_Directory: `JOSSCHAT_BACKUP_DIR`, required and absolute in production; outside production it defaults to the gitignored `apps/api/backups/`. No automatic Backup_File deletion.
4. Separate scripts `db:backup`, `db:restore`, `db:check`, `db:prune` next to `db:generate` and `db:migrate`.
5. `JOSSCHAT_DATABASE_FILE` must be absolute in production.
6. Normal startup never creates a database file; `db:migrate --init` is the only creation path.
7. Busy timeout 5000 ms (already the better-sqlite3 default, made explicit) and a 10-second Shutdown_Deadline.
8. Restore is offline only, needs explicit confirmation, validates the Backup_File first, takes a Restore_Safety_Backup, and checks the Database_Lock plus an exclusive SQLite lock as an additional safeguard. Limits are documented.
9. The audit runs before the persistence changes; relevant Findings are re-verified afterwards.
10. Confirmed, applicable critical and high security Findings come first; every remediation needs user approval.
11. The Audit_Report is committed at `docs/m4-1-technical-audit.md` without secrets or personal data.
12. `THIRD_PARTY_NOTICES.md` is part of M4.1; no repository license is selected without approval.
