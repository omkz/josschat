# M4.1 manual verification: persistent storage procedure and results record

This document holds the manual host procedure for the M4.1 database operations (backup, restore, pre-migration backup, graceful shutdown, lock refusal) and its results record. The commands and limits are described in the README section "Database setup and operations".

## Status

**Not run.** No step below has been run by a person yet. Every row in the results record is "not verified". This document contains no measurements and claims no behavior beyond what the automated tests cover.

Rules for this record:

- Automated results (Vitest in `apps/api`, for example `tools.test.ts`, `restore.test.ts`, `lockFile.test.ts`, `shutdown.test.ts`, `migrateCli.test.ts`) are recorded in the spec and the audit report. They are never entered in the results table below.
- A row changes from "not verified" to "pass" or "fail" only after a person ran the step on the stated host.
- Record host (operating system), Node.js version, date, step, result and notes. Never paste `.env` values, secrets, tester emails, password hashes, session data, database paths or file contents.
- When a step cannot be run, leave it "not verified" and say why in the notes.

## Setup

Use a throwaway database, never real tester data.

1. `pnpm install`, then create a local `.env` from `.env.example` (`NODE_ENV=development`). Set `JOSSCHAT_DATABASE_FILE` to a new file name such as `m4-1-check.db` and fill in the other required variables.
2. Make sure no `JOSSCHAT_DATABASE_FILE` or `JOSSCHAT_BACKUP_DIR` is exported in the shell (it overrides `.env`). Check with `[ -n "${JOSSCHAT_DATABASE_FILE+x}" ] && echo set`, which prints only whether the variable is set.
3. `pnpm --filter @josschat/api db:migrate --init`. Expected: "Initialized new database", exit 0.
4. Create two tester accounts with `pnpm --filter @josschat/api testers create <email>` (use throwaway addresses).
5. Backup files go to `apps/api/backups/` unless `JOSSCHAT_BACKUP_DIR` is set.

## Steps

### 1. Backup while the API runs

1. Start the API with `pnpm --filter @josschat/api dev`. Wait for `server.listening`.
2. In a second terminal run `pnpm --filter @josschat/api db:backup`. Expected: exit 0 and the lines "Backup created: josschat-backup-<timestamp>.db", "Size: <n> bytes" and "Integrity check: OK".
3. Optionally sign in through the web app while a second `db:backup` runs, to exercise a write during the backup.
4. Check the file: `ls -l apps/api/backups/` shows mode `-rw-------`. If the tool created the directory (first run, default location), `ls -ld apps/api/backups` shows `drwx------`; an existing directory keeps its mode.
5. `pnpm --filter @josschat/api db:check`. Expected: exit 0 and "OK" while the API still runs.
6. Run `git status --short`. Expected: no backup file listed.

### 2. Restore

1. With the API still running, run `pnpm --filter @josschat/api db:restore apps/api/backups/<file>` (dry run). Expected: exit 0, "Dry run: nothing was changed", no lock file created.
2. Run it again with `--yes` while the API runs. Expected: exit 1 with a message that names `api.json`, and the database is unchanged.
3. Create one more tester (`testers create <email>`) so the live database differs from the backup.
4. Stop the API (step 4 below) and run `pnpm --filter @josschat/api db:restore apps/api/backups/<file> --yes`. Expected: exit 0, "Restored from: ...", a `Restore_Safety_Backup: josschat-pre-restore-<timestamp>.db` line and the restored-state warning. If the backup is older than the code, also the `db:migrate` hint.
5. `pnpm --filter @josschat/api testers list-reports` (or sign in) to confirm the database opens. Confirm the extra tester from step 3 is gone with the operator script, and that the safety backup still has it (restore that file into a second throwaway database if you want to confirm, never over the first one).
6. `pnpm --filter @josschat/api db:check`. Expected: "OK".
7. Optional, with a second throwaway process that keeps the database open (for example a second `pnpm --filter @josschat/api dev` is refused by the lock, so use `sqlite3 <db>` in an open session if the `sqlite3` command is installed), run the restore with `--yes`. Expected: exit 1, "Stop the API server and any process using the database", the content unchanged, and a `pre-restore` file left behind. Record whether the refusal happened; the check is a safeguard, not a guarantee.

### 3. Pre-migration backup

Needs a pending migration. The repository has one migration, so use a throwaway copy:

1. Create a database that is behind the code: check out an older revision that has fewer migrations, run `db:migrate --init` there, return to the current revision. If no older revision exists, mark this step "not verified: no pending migration available" and rely on `migrateCli.test.ts`.
2. Run `pnpm --filter @josschat/api db:migrate`. Expected: "Pre-migration backup created: josschat-pre-migrate-<timestamp>.db", then "Migrations applied", exit 0.
3. Run `db:migrate` again. Expected: "Database is up to date", no new backup.
4. Create another pending database. Set `JOSSCHAT_BACKUP_DIR` to an existing directory without write permission (for example `mkdir /tmp/m4-1-ro && chmod 500 /tmp/m4-1-ro`; this does not work as root) and run `db:migrate`. Expected: exit 1, no migration applied, the message names `JOSSCHAT_BACKUP_DIR`. Outside production a missing directory is created, so a missing directory is not a failure case here.

### 4. Ctrl+C shutdown

1. Start the API with `pnpm --filter @josschat/api dev` (or `pnpm dev`). Optionally open `/chat` in a browser and sign in so a WebSocket is open.
2. Press Ctrl+C in the API terminal. Expected: log line `server.stopping`, the process exits within about 10 seconds with no hang.
3. If `server.shutdown-timeout` is logged, the 10 second deadline expired and the exit code is 1; note it in the results.
4. `ls <database file>.locks/` (next to the database file). Expected: no `api.json`.
5. Start the API again. Expected: it starts normally, with no stale lock message.
6. Optional: `kill -TERM <pid>` of the API process instead of Ctrl+C, same expectations.

### 5. Lock refusal

1. Start the API. In a second terminal run `pnpm --filter @josschat/api db:migrate`. Expected: exit 1 and a message naming `api.json` with PID, command and host; nothing migrated.
2. Run `db:backup`, `db:check`, `db:prune` and `testers list-reports` beside the API. Expected: all succeed (shared locks).
3. Start a second API on the same database file. Expected: refused, naming `api.json`.
4. Stale lock: stop the API with `kill -9 <pid>` (the lock file stays). Start the API again. Expected: it takes over the stale lock because the PID no longer exists on this host. If it refuses, follow the message: `ps -p <pid>`, delete the named lock file, start again, and note that in the results.
5. Corrupt lock: write the text `x` into `<database file>.locks/api.json` while no API runs, start the API. Expected: refusal that names the file and tells you to delete it by hand. Delete the file and start again.

### 6. Persistent storage (host with a production-like setup, when one exists)

The hosting provider is undecided. When a host is chosen, run steps 1, 2 and 4 there with `NODE_ENV` unset, an absolute `JOSSCHAT_DATABASE_FILE` and an absolute `JOSSCHAT_BACKUP_DIR`, then restart the host and confirm the database and backups are still there. Until then mark "not verified: no production host".

## Results record

Separate from automated results. All rows are "not verified" until a person fills them in.

| Step | Host (OS), Node.js | Date | Result | Notes |
|---|---|---|---|---|
| 1. Backup while the API runs | | | not verified | |
| 1. File mode 0600 and directory 0700 | | | not verified | |
| 1. `db:check` beside the API | | | not verified | |
| 2. Restore dry run | | | not verified | |
| 2. Restore refused while the API runs | | | not verified | |
| 2. Confirmed restore and restored-state warning | | | not verified | |
| 2. Exclusive check refusal with an open connection | | | not verified | |
| 3. Pre-migration backup | | | not verified | |
| 3. Backup failure applies no migration | | | not verified | |
| 4. Ctrl+C shutdown (exit within 10 s, lock removed) | | | not verified | |
| 5. `db:migrate` refused beside the API | | | not verified | |
| 5. Shared commands beside the API | | | not verified | |
| 5. Stale lock takeover after `kill -9` | | | not verified | |
| 5. Corrupt lock refused | | | not verified | |
| 6. Persistent storage on a production-like host | | | not verified | |

## Automated verification

Run on 2026-12-02 from the repository root with the developer's `pnpm dev` (Vite 5173, API 8787) left running. Commands ran sequentially. This section records automated results only; the manual results above stay separate.

| Command | Result | Duration |
| --- | --- | --- |
| `pnpm test` (first run) | 2 failures, see below | 1:08 |
| `pnpm --filter @josschat/web test` (rerun) | 64 files, 987 tests passed | 0:30 |
| `pnpm --filter @josschat/api test` (rerun after fix) | 39 files, 475 tests passed | 1:01 |
| `pnpm typecheck` | `packages/shared` and `apps/api` `tsc` clean; `svelte-check` 0 errors, 0 warnings | 0:56 |
| `pnpm build` | success | 0:13 |
| `pnpm test:e2e` (first run) | 22 passed, 1 failed (timeout), see below | 2:59 |
| `pnpm exec playwright test e2e/effectsAndFallbacks.spec.ts:123` (rerun) | 1 passed | 0:28 |

### Unit tests per package (`pnpm test`, first run)

- `packages/shared`: 4 files, 106 tests, all passed.
- `apps/web`: 64 files, 987 tests; 986 passed, 1 failed. `gestureEngine.test.ts` "Shield_Pose distinctness ... never classifies a synthetic landmark set as Shield_Pose and as Open_Palm, Fist or Victory at the same time" hit the 5000 ms test timeout (6653 ms) under the parallel run. This is the known flaky gesture property timeout. The package rerun passed 987 of 987. The single file also passed 44 of 44.
- `apps/api`: 39 files, 475 tests; 474 passed, 1 failed. `src/app.test.ts` "ignores dev tunnel hosts in production" failed with `JOSSCHAT_DATABASE_FILE: must be an absolute path in production`. Cause: the production path rule added in task 3.3; the test used the shared relative base path. Fix: the test now sets `JOSSCHAT_DATABASE_FILE: '/var/lib/josschat/test.db'` (one line in `apps/api/src/app.test.ts`). The package rerun passed 475 of 475.

### Build

`pnpm build` (Vite 8.4.0, 312 modules): `index.html` 0.46 kB; `THIRD_PARTY_NOTICES.txt` 56.92 kB (gzip 8.71 kB); CSS 34.98 kB (gzip 6.19 kB); `vision_bundle` 154.07 kB (gzip 45.41 kB); main JS 920.06 kB (gzip 259.07 kB). One warning: chunks larger than 500 kB after minification (main JS). No other warnings.

### End-to-end (`pnpm test:e2e`, ports 5183 and 8797, temp database)

Ports 5183 and 8797 were free before the run. 23 tests, 4 workers.

| Project | Spec | Tests | Result |
| --- | --- | --- | --- |
| `chromium-fake-camera` | `cameraPermission.spec.ts` | 6 | passed |
| `chromium-fake-camera` | `effectsAndFallbacks.spec.ts` | 10 | 9 passed, 1 timed out (30 s) in the first run |
| `chromium-fake-camera` | `fakeCamera.harness.spec.ts` | 2 | passed |
| `chromium-fake-camera` | `pendingPermission.spec.ts` | 2 | passed |
| `chromium-fake-camera` | `qualitySelector.spec.ts` | 1 | passed |
| `chromium-fake-camera` | `renderRecovery.spec.ts` | 1 | passed |
| `m2-two-browser-mock-media` | `m2/twoBrowserChat.spec.ts` (temp database initialized with `db:migrate --init`) | 1 | passed |

The timed-out test is `effectsAndFallbacks.spec.ts:123` "keyboard switching swaps controls, gesture hint and tracking line, and resets the previous effect". It does not touch the database or the API. It passed alone in 10.7 s. The first-run timeout is most likely load from four parallel workers plus the running dev servers; this was not investigated further.
