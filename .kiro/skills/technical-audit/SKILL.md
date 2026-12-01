---
name: technical-audit
description: Run a read-only technical audit of JossChat covering SQLite persistence and database integrity (Drizzle schema, migrations, better-sqlite3 pragmas), dependency security (pnpm audit, lockfile review), and license compliance and attribution (third-party and MediaPipe model licenses). Use when asked for a technical, security, dependency, database or license audit, or before a closed beta or release.
compatibility: pnpm 11 workspace, Node 24, git. Network access is needed only for pnpm audit.
metadata:
  project: josschat
  version: "1"
---

# Technical audit

A read-only audit. It reports findings; it never fixes them without approval.

## Ground rules

- Do not upgrade, add or remove dependencies, and do not edit `package.json` or `pnpm-lock.yaml`.
- Do not run `db:generate`, `db:migrate`, `drizzle-kit push` or any SQL that writes. Never open the real database file (`JOSSCHAT_DATABASE_FILE`, `apps/api/*.db`) in write mode. If a database check needs real data, take a consistent snapshot first (see section 1, check 8). Never copy the live `.db` file directly: in WAL mode recent commits live in the `-wal` file, so a plain file copy can be inconsistent.
- Never print secrets from `.env`, credentials, tokens, session data or personal data. Refer to settings by name only.
- Run each expensive command (for example `pnpm audit`) at most once per audit and reuse its output.
- Label every finding as confirmed (checked in code or command output) or suspected. Do not invent versions, CVEs or license names.

## 1. SQLite persistence and database integrity

Relevant code: `apps/api/src/infrastructure/database/` (`schema.ts`, `client.ts`, `migrate.ts`, `migrateCli.ts`, `pendingMigrations.ts`), `apps/api/drizzle/` and `apps/api/drizzle.config.ts`.

Check:
1. Schema and migrations agree: the latest `apps/api/drizzle/meta/*_snapshot.json` matches `schema.ts`, and `_journal.json` lists every SQL file in order. Report drift; do not generate migrations.
2. Each connection sets `journal_mode = WAL` and `foreign_keys = ON` (`client.ts`), and `busy_timeout` if concurrent writers exist.
3. Foreign keys, `ON DELETE` behavior, `NOT NULL`, unique constraints and indexes for lookups used by auth, matchmaking and moderation.
4. Migrations run in a transaction, refuse to start the API with pending migrations, and avoid destructive steps without a backup path (steering: back up before migrations).
5. Queries are parameterized (Drizzle or bound parameters). Flag any string-built SQL.
6. Data minimization: reports and blocks store metadata only; no raw media, landmarks, SDP or credentials are persisted.
7. Database files stay out of git (`.gitignore` covers `*.db`, `*.db-wal`, `*.db-shm`) and production needs persistent storage (deployment provider undecided).
8. Optional integrity check, only with user approval and only on a snapshot:
   - Create the snapshot with the SQLite Online Backup API, for example a one-off script using better-sqlite3's `db.backup('/tmp/josschat-audit.db')` on a connection opened with `{ readonly: true, fileMustExist: true }`, or `sqlite3 "$DB" ".backup '/tmp/josschat-audit.db'"`. `VACUUM INTO '/tmp/josschat-audit.db'` is also consistent. All three read a single transaction snapshot and include committed WAL content.
   - Never `cp` the `.db`, `-wal` or `-shm` files of an active database, and never run `PRAGMA wal_checkpoint` or any write on the live database.
   - Run `PRAGMA integrity_check;` and `PRAGMA foreign_key_check;` on the snapshot, opened read-only.
   - Delete the snapshot afterwards; it contains personal data.

## 2. Dependency security

1. List direct dependencies per workspace package (`package.json`, `apps/*/package.json`, `packages/*/package.json`). Flag any not used by code (steering: no dependency before a task needs it).
2. Run `pnpm audit --prod` once, then `pnpm audit` once if dev tooling is in scope. Summarize by severity and say which package depends on the affected one. Separate runtime (web bundle, API) from dev-only risk.
3. Check the lockfile is committed and consistent (`pnpm install --frozen-lockfile --lockfile-only` only if the user approves running it).
4. Flag install scripts, deprecated or unmaintained packages, and anything that loads code from a CDN at runtime (MediaPipe WASM and models must be self-hosted under `apps/web/public/models/`).
5. Recommend fixes with the target version and the risk of the change; never apply them.

## 3. License compliance and attribution

JossChat is a commercial, closed-source product. All workspace packages are `"private": true` and the repository has no LICENSE or NOTICE file yet.

1. Collect licenses of production dependencies, for example `pnpm licenses list --prod --json` (run once). Group by license.
2. Flag copyleft or restrictive licenses (GPL, AGPL, LGPL in bundled code, SSPL, CC-BY-NC, unknown or missing) and explain the obligation they create.
3. Check bundled assets that are not npm packages: MediaPipe WASM and `.task` model files in `apps/web/public/models/` (record source, version and license), fonts, images and any shaders copied from elsewhere.
4. List the attribution the product must show or ship (for example Apache-2.0 NOTICE text, MIT copyright lines) and propose where to put it (a third-party notices file or an About page). Do not create it without approval.

## Report format

Write the report in chat, not in a file, unless the user asks for one. For each area give: a status line (OK, issues found, or not checked), then findings as `severity | area | finding | evidence (file:line or command) | recommended action`. End with the commands that were run and anything that could not be checked.
