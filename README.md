# JossChat

**Meet. Interact. Play.**

JossChat is an interactive random video chat web app for adults. Shared AR turns the webcam into a playful interaction surface: transform into a ghost or discover a secret hand-gesture combination to throw a Fireball across the screen to a chat partner.

- [Live closed beta](https://josschat.onrender.com/) — random video and audio chat with pre-created tester accounts, shared AR, relay-only Privacy Mode, blocking, reporting and admin moderation.
- [AR playground](https://josschat.onrender.com/playground) — explore the effects without an account.
- [Product requirements](docs/PRD.md) and [Kiro specs and steering](.kiro/).

## Product roadmap

The long-term vision is a social entertainment platform where people can meet, interact, play, and build lasting connections. Future work includes more shared AR and face filters, optional multiplayer mini-games, profiles, following, friends, direct messaging, and matchmaking preferences. Premium subscriptions and exclusive AR effects are monetization hypotheses. These are roadmap items, not current features. Public launch and payments require separate safety and provider reviews.

The repository is a pnpm workspace with three packages:

- `apps/web` (Svelte 5 + Vite + strict TypeScript): the M1 local AR playground and the M2 lobby and chat view.
- `apps/api` (Hono on Node.js, SQLite + Drizzle, Better Auth): tester sign-in, adult attestation, in-memory matchmaking, WebSocket signaling, blocks and reports. Added in M2.
- `packages/shared`: Zod schemas and types for the signaling protocol and API payloads, used by both apps. Added in M2.

The M1 playground runs entirely in the browser and needs no backend. Random chat (M2) needs the API server, a migrated database and the settings in [`.env.example`](.env.example). Random chat is limited to pre-created tester accounts; public sign-up is disabled.

## Setup and commands

### Prerequisites

- Node.js `>=22.12.0` (see `engines` in `package.json`)
- pnpm `11.5.3` (pinned in the `packageManager` field). With Corepack: `corepack enable`

### Install

```sh
pnpm install
```

For a clean checkout that must match the lockfile exactly, use `pnpm install --frozen-lockfile`.

### Configuration

```sh
cp .env.example .env
```

Fill in the root `.env`. The API server and the operator script load it (`--env-file-if-exists=../../.env`), and the Vite dev server reads it for the allowed hosts and the Dev_Proxy target. Each variable is described in [`.env.example`](.env.example). A minimal local setup:

- `NODE_ENV`: `development` for local work (an unset value is treated as production). See [Database setup and operations](#database-setup-and-operations).
- `JOSSCHAT_DATABASE_FILE`: a local file path such as `josschat.db`. Relative paths resolve from `apps/api`, where the API scripts run, and are rejected in production. The parent directory must exist. `*.db` and `*.sqlite` files are gitignored. Create the file once with `db:migrate --init`.
- `BETTER_AUTH_SECRET`: at least 32 random characters, for example from `openssl rand -base64 32`.
- `JOSSCHAT_ALLOWED_ORIGINS`: `http://localhost:5173`.
- `JOSSCHAT_STUN_URLS`: one or more `stun:` URLs of a STUN server you choose.
- TURN is optional for local development; see [TURN relay and Privacy mode](#turn-relay-and-privacy-mode).

When a required variable is missing or invalid, the API exits at startup and names the variable without printing its value. Never commit `.env`.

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
- Production needs persistent storage for the database file and a backup directory, ideally on a different volume. The hosting provider is undecided, so no provider setup is documented. Network file systems with unreliable locking are not supported.
- Manual verification steps for backup, restore, the pre-migration backup, Ctrl+C shutdown and lock refusal are in [`docs/m4-1-manual-verification.md`](docs/m4-1-manual-verification.md). The technical audit is in [`docs/m4-1-technical-audit.md`](docs/m4-1-technical-audit.md).
- The Render Blueprint deployment guide, including pending results, is [`docs/render-deployment.md`](docs/render-deployment.md).

**Third-party notices**

[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) at the repository root lists the third-party licenses. The web build serves the same file at `/THIRD_PARTY_NOTICES.txt`. JossChat itself is licensed under the [MIT License](LICENSE); third-party components remain subject to their own licenses. Upstream has not published third-party notices for the MediaPipe WebAssembly; see the audit report.

### Tester accounts and moderation (operator script)

```sh
pnpm --filter @josschat/api testers create <email>
pnpm --filter @josschat/api testers create-admin <email>
pnpm --filter @josschat/api testers disable <email>
pnpm --filter @josschat/api testers enable <email>
pnpm --filter @josschat/api testers revoke-sessions <email>
pnpm --filter @josschat/api testers list-reports [--limit <n>]
pnpm --filter @josschat/api testers remove-block <emailA> <emailB>
```

- `create` makes a tester account with role `user`. The password is read from a hidden prompt (asked twice) or, when standard input is not a terminal, from standard input. It is never a command-line argument and is never printed. Share it with the tester privately.
- `create-admin` makes an Administrator account with role `admin`, using the same email rules and the same password prompt or standard input as `create`. It is the only way to create an Administrator: no HTTP route creates one or changes a role. An Administrator signs in through `/login` and is sent to the dashboard at `/admin`. Administrators cannot connect to the chat or join matchmaking. The dashboard manages Testers only. `disable`, `enable` and `revoke-sessions` also work on an Administrator account.
- `disable` bans the account and revokes all of its sessions, which also closes its open chat connection. `enable` lifts the ban.
- `revoke-sessions` signs the account out everywhere without disabling it.
- `list-reports` prints reports newest first as tab-separated metadata (time, reporter, reported, match ID, reason). There are no screenshots or recordings. The output names testers, so keep it private.
- `remove-block` removes the block between two accounts, whichever of them blocked the other.

Running without a valid command prints the usage. Exit codes: 0 success, 1 failure, 2 usage error, 130 prompt cancelled. Testers confirm the adult self-attestation in the app on first use. The attestation is self-declared and is not age verification.

### Tracking model assets

```sh
pnpm setup:models
```

Places the MediaPipe files the app loads at runtime from same-origin `/models/` into `apps/web/public/models/`. The app makes no runtime request to a CDN for them.

- `wasm/vision_wasm_internal.{js,wasm}` are copied from the installed `@mediapipe/tasks-vision` package (pinned to an exact version), so they always match the JS bundle.
- `hand_landmarker.task` and `face_landmarker.task` are downloaded once from Google's official model storage (`float16/1`) and verified by SHA-256. Existing valid files are skipped.

These files (about 26 MB) are gitignored and not committed. Run the command after a fresh clone and again after upgrading `@mediapipe/tasks-vision`. `pnpm setup:models --check` verifies the files without copying or downloading and exits non-zero if any are missing or outdated. Without the files, typecheck, unit tests and build still pass, but tracking fails to load in the browser.

### Development server

```sh
pnpm dev
```

Starts, in parallel, the Vite dev server for `apps/web` at <http://localhost:5173/> and the API server (`tsx watch`) on `127.0.0.1:8787` (`HOST`/`PORT`). The Vite Dev_Proxy forwards same-origin `/api` and `/ws` to the API, so the browser only talks to port 5173. Camera access works on `localhost` without HTTPS.

The playground is at `/playground`, sign-in at `/login`, and the lobby and chat at `/chat`. The API exits at startup if `.env` is incomplete or migrations are pending; the playground still works, while `/login` and `/chat` report that the server cannot be reached. To run only the web app, use `pnpm --filter @josschat/web dev`.

### Type check

```sh
pnpm typecheck
```

Runs the `typecheck` script of every package: `svelte-check --fail-on-warnings` in `apps/web` (sources, e2e specs and configs) and `tsc` in `apps/api` and `packages/shared`, all with TypeScript `strict` mode from `tsconfig.base.json`. It fails if any package fails.

### Production build

```sh
pnpm build
```

Builds `apps/web` into `apps/web/dist/`. The API has no build step; it runs from TypeScript through `tsx`. There is no hosting setup; the hosting provider is undecided. Files in `apps/web/public/` are copied as-is, so the model files are included if `pnpm setup:models` has run. The build currently prints Vite's chunk-size warning for the main bundle (about 700 kB minified); the build still succeeds. Preview the build with `pnpm --filter @josschat/web preview`.

### Unit and property tests

```sh
pnpm test
```

Runs Vitest once (`vitest run`) in `apps/web`, `apps/api` and `packages/shared`, including the fast-check property tests. API integration tests start an in-process server on a temporary database and need no `.env`. Test files are colocated with their sources as `*.test.ts`. Every package runs even if one fails (`--no-bail`), and the command exits non-zero if any test fails.

### End-to-end tests (fake camera)

```sh
pnpm --filter @josschat/web exec playwright install chromium   # once, downloads the browser
pnpm test:e2e
```

Runs Playwright (`playwright test`) in `apps/web` with two projects. Specs live in `apps/web/e2e/` as `*.spec.ts`. Vitest only runs `src/**/*.test.ts`, so neither runner loads the other's files.

- `chromium-fake-camera`: M1 specs in `apps/web/e2e/` against the Vite dev server on port 5173. Outside CI it reuses a server that is already running on that port; with `CI` set it always starts its own.
- `m2-two-browser-mock-media`: M2 specs in `apps/web/e2e/m2/`. Playwright starts its own API server on loopback against a fresh migrated temporary database with a random auth secret, plus a dedicated Vite dev server whose Dev_Proxy targets it. Two browser contexts sign in with tester accounts created at test time with random passwords, attest, match, connect, and exercise Next, Stop and block. It needs no `.env` and never touches your development database.

Run only the M2 project with:

```sh
pnpm --filter @josschat/web exec playwright test --project=m2-two-browser-mock-media
```

The browser is full Chromium (`channel: 'chromium'`, new headless mode) with `--use-fake-device-for-media-stream`, so the camera is a synthetic FAKE test pattern. Camera grant or denial is set per test through Playwright context permissions (fixture `fakeCameraPermission` in `apps/web/e2e/fixtures/fakeCamera.ts`). These tests check the app's permission flow, track lifecycle, effect switching and fallback controls. The M2 project also uses Chromium's fake microphone. These tests do not verify real cameras, real microphones, real devices, real networks or real tracking quality. Real-device checks follow the manual procedures, which also hold the results records: [`docs/manual-verification.md`](docs/manual-verification.md) for the M1 playground and [`docs/m2-manual-verification.md`](docs/m2-manual-verification.md) for M2 random chat.

### Root scripts

- `pnpm dev`, `pnpm test` and `pnpm typecheck` run the script of that name in every workspace package that defines it (`pnpm --recursive`).
- `pnpm build`, `pnpm test:e2e` and `pnpm setup:models` forward to the web package (`pnpm --filter @josschat/web <script>`).
- `db:migrate`, `db:backup`, `db:restore`, `db:check`, `db:prune` and `testers` exist only in `apps/api`; run them with `pnpm --filter @josschat/api <script>`.

## Worker compatibility spike

A dev-only harness at <http://localhost:5173/spikes/worker-compat.html> (served by `pnpm dev`, not included in `pnpm build`) checks whether MediaPipe inference can run in a Web Worker and measures it against the main thread. Usage is described in [`apps/web/src/spikes/worker-compat/README.md`](apps/web/src/spikes/worker-compat/README.md). The decision record is [`docs/spikes/worker-compat.md`](docs/spikes/worker-compat.md); it has not been run on a real device yet, and the Playground keeps inference on the main thread.

## Mobile testing over HTTPS

Browsers only allow camera access in a secure context. `localhost` counts as one, but a phone opening `http://<your-computer-ip>:5173` does not, and the playground then shows "Camera access requires HTTPS. Open this page over an https:// address or on localhost." To test on a phone, put an HTTPS tunnel in front of the web dev server.

Rules:

- Tunnel only the Vite web dev server on port 5173. Never tunnel the API port (8787) or any other local port or dev endpoint. The phone reaches the API only through the Dev_Proxy paths `/api` and `/ws` on the tunnel hostname.
- The dev server keeps listening on `localhost` only. The tunnel client runs on the same machine and connects to `localhost:5173`, so no LAN exposure is needed.
- The dev server rejects requests whose `Host` is not localhost or an IP address. Allow the tunnel hostname explicitly, and only that hostname.
- Stop the tunnel when you are done. Anyone who knows the address can open the page while it runs.

Steps:

1. Start your HTTPS tunnel tool so it forwards to `http://localhost:5173` and note the public hostname it assigns, for example `abc123.example-tunnel.dev`. Any tunnel that terminates HTTPS and forwards WebSocket traffic (needed for Vite hot reload) works. Examples only, not requirements: `cloudflared tunnel --url http://localhost:5173` or `ngrok http 5173`. Neither is a project dependency.
2. Start the dev server with that hostname allowed, either inline:
   ```sh
   JOSSCHAT_DEV_ALLOWED_HOSTS=abc123.example-tunnel.dev pnpm dev
   ```
   or by setting `JOSSCHAT_DEV_ALLOWED_HOSTS` in a root `.env` copied from [`.env.example`](.env.example). The value is a comma-separated list of exact hostnames; wildcards, schemes and ports are rejected at startup. When unset or empty, only localhost and IP addresses are accepted. Do not commit `.env`. In development the API also accepts the matching `https://<tunnel-hostname>` origin for sign-in and `/ws`, so `JOSSCHAT_ALLOWED_ORIGINS` needs no change. Restart `pnpm dev` after changing the variable.
3. Open `https://<tunnel-hostname>/` in Android Chrome and follow the Android Chrome setup in [`docs/manual-verification.md`](docs/manual-verification.md) (playground) or [`docs/m2-manual-verification.md`](docs/m2-manual-verification.md) (random chat).
4. Stop the tunnel, then unset the variable or clear it in `.env`, so the dev server goes back to localhost only.

iOS Safari is best-effort until verified on a real device.

## TURN relay and Privacy mode

Local development on one machine or one network works with STUN only (`JOSSCHAT_STUN_URLS`). Connections between different networks often need a TURN relay, and Privacy mode (relay only, so the partner does not see your IP address) always needs one.

The API issues time-limited TURN REST credentials. With coturn, configure:

```text
use-auth-secret
static-auth-secret=<the same value as JOSSCHAT_TURN_SHARED_SECRET>
```

Then set `JOSSCHAT_TURN_URLS` (comma-separated `turn:` or `turns:` URLs, optional `?transport=udp|tcp`) and `JOSSCHAT_TURN_SHARED_SECRET` (at least 16 characters) in `.env`. The shared secret stays on the server. The browser receives only short-lived usernames and credentials derived from it.

Without TURN configured, Privacy mode refuses to start a search with "Privacy mode needs a relay server, which is unavailable". It never falls back to a direct connection. Running and hosting a TURN server is outside this repository, and no provider is chosen.

### Honesty rule for device results

No feature counts as working on a device or network setup until a row in [`docs/manual-verification.md`](docs/manual-verification.md) (M1) or [`docs/m2-manual-verification.md`](docs/m2-manual-verification.md) (M2) records a real-run result for it (device, browser version, date, check, pass or fail). Fake-camera and mock-media e2e results (`pnpm test:e2e`) and unit tests do not count as device results. Rows without a real run stay "not verified", and documentation must not describe those features as working on that device.
