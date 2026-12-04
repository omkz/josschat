# Database operations

### Database setup and operations

The database is one SQLite file (`JOSSCHAT_DATABASE_FILE`) in WAL mode. All commands below run from the repository root as `pnpm --filter @josschat/api <script>`. They read the root `.env`. Their output names variables, commands, migration tags and Backup_File names, never the database path or row data. Exit codes for all `db:*` commands: 0 success, 1 failure (including a refused lock), 2 usage error.

**Settings**

- `JOSSCHAT_DATABASE_FILE`: the database file. In production it must be an absolute path on persistent storage.
- `JOSSCHAT_BACKUP_DIR`: where `db:backup`, the pre-migration backup and the restore safety backup write. In production it is required, absolute, existing and writable. Outside production the default is `apps/api/backups/` (created with mode 0700, gitignored).
- `NODE_ENV=development` in the local `.env`. `pnpm dev` sets it itself, but the `db:*` and `testers` scripts do not, and an unset `NODE_ENV` is treated as production (which rejects relative paths and requires `JOSSCHAT_BACKUP_DIR`). Production hosts never set `NODE_ENV=development`.
- A variable exported in your shell overrides `.env`. If a tool refuses an unexpected path ("Database file not found" for a file you know exists), check whether the variable is set in the shell with `[ -n "${JOSSCHAT_DATABASE_FILE+x}" ] && echo set` (this prints only whether the variable is set, not its value), then `unset JOSSCHAT_DATABASE_FILE` or correct it.

**Fresh install**

```sh
pnpm --filter @josschat/api db:migrate --init
```

Creates and migrates a new database. It refuses an existing file or a missing parent directory. Every other command and the API refuse a missing database file and name this command, so a mistyped path never creates an empty database.

**Commands**

| Command | What it does |
|---|---|
| `db:migrate` | Applies pending migrations. For a database with pending migrations it first writes a verified `pre-migrate` backup; if the backup fails, nothing is migrated. A database that is up to date is left alone. A database whose schema is newer than the code is refused. |
| `db:migrate --init` | See above. No backup (there is no data). |
| `db:backup` | Writes a verified backup (`VACUUM INTO` from a read-only connection plus an integrity check) named `josschat-backup-<UTC timestamp>.db`. It is safe while the API runs. A failed check deletes that file. |
| `db:check` | Runs `integrity_check` and `foreign_key_check` on a temporary snapshot, deletes the snapshot and prints `OK` or counts per table. Exits 1 on problems. |
| `db:prune` | Deletes `session` rows expired more than 7 days ago and `verification` rows already expired. Reports, blocks and attestations are never deleted automatically. Manual only, there is no scheduler. Prints the counts. |
| `db:restore <backup-file> [--yes]` | Without `--yes`: dry run that validates the file and prints size, schema state and target, taking no lock and changing nothing. With `--yes`: see "Restore" below. |

The API refuses to start while migrations are pending or when the schema is newer than the code.

**Which commands may run while the API runs (Database_Lock)**

Locks are plain files next to the database file: an exclusive gate `<db>.lock` and shared holder files in `<db>.locks/`. Both are gitignored.

| Command | Lock | Alongside the API |
|---|---|---|
| API server (holder `api.json`) | shared | at most one API per database file |
| `testers` operator script | shared | yes |
| `db:backup`, `db:check`, `db:prune` | shared | yes |
| `db:migrate` (also `--init`) | exclusive | no, stop the API first |
| `db:restore --yes` | exclusive | no, stop the API first |

An exclusive command is refused while any shared holder exists, and a shared command is refused while an exclusive one runs. The refusal message names the lock file, the holder's PID, command and host.

**Removing a stale lock by hand**

A lock left by a crashed process is taken over automatically only when its record is valid, names this host and the PID no longer exists. In every other case (process alive, unreadable record, another host, permission error) the command refuses and you decide:

1. Read the PID and host from the refusal message.
2. On that host run `ps -p <pid>`. If the process is gone, delete the lock file named in the message. If it is running, stop it first.
3. Run the command again.

PID reuse can make a stale lock look alive; the manual check above covers that.

**Restore**

```sh
pnpm --filter @josschat/api db:restore <backup-file>          # dry run
pnpm --filter @josschat/api db:restore <backup-file> --yes    # replaces the database
```

Stop the API and every other process that uses the database first. A confirmed restore takes the exclusive lock, writes a `pre-restore` safety backup (Restore_Safety_Backup) of the current database, checks that no other connection holds the file open, copies the backup to `<db>.restore.tmp`, checks its integrity, renames it over the database, removes leftover `-wal` and `-shm` files and prints a restored-state warning. If the backup is older than the code, it prints the `db:migrate` command to run before starting the API.

Limits:

- The SQLite exclusive check (switching the journal mode to `DELETE` without waiting) is a safeguard, not a guarantee. In `restore.test.ts` it detects an idle second connection and a second connection with an open read transaction, both on the same host. It does not see other hosts, network file systems, processes that have not opened the file, or processes that bypass the Database_Lock. A process that opens the file in the short gap before the replacement is not detected.
- The safety backup is written before the exclusive check, so a refused restore can leave a `pre-restore` file behind. The refusal message names it.
- A refusal after the check can leave the database file in journal mode `DELETE`. The data is unchanged, and the next time the API opens it the file returns to WAL.
- A leftover `<db>.restore.tmp` makes the next restore refuse. Remove it by hand after checking no restore runs.

**After a restore**

The database has the state of the backup. Revoked sessions can be valid again, removed testers are back, and password changes are undone. Reports, blocks and attestations created after the backup exist only in the safety backup. Before starting the API, review testers and sessions with the operator script and, if unsure, revoke sessions:

```sh
pnpm --filter @josschat/api testers revoke-sessions <email>
```

**Backups and persistent storage**

- Backup files contain personal data (tester emails, password hashes, sessions, reports). They are created with mode 0600, are never deleted automatically (you decide the retention), stay out of git (`apps/api/backups/` is ignored) and must never sit in a directory a web server serves.
- Production needs persistent storage for the database file and a backup directory, ideally on a different volume. For the Render deployment, see [the deployment guide](render-deployment.md). Network file systems with unreliable locking are not supported.
- Manual verification steps for backup, restore, the pre-migration backup, Ctrl+C shutdown and lock refusal are in [`docs/m4-1-manual-verification.md`](m4-1-manual-verification.md). The technical audit is in [`docs/m4-1-technical-audit.md`](m4-1-technical-audit.md).
- The Render Blueprint deployment guide, including pending results, is [`docs/render-deployment.md`](render-deployment.md).
