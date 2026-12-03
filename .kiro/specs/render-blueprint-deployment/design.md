# Design Document

## Overview

The design adds a Render Blueprint and the smallest set of application changes it needs. The deployment is one Render web service with one persistent disk. The API stays a Hono app on Node.js with SQLite behind the existing Database_Lock, and matchmaking stays in memory. No new runtime architecture, lock protocol or configuration variable is introduced, and `config.ts` is not changed.

Changes by area:

| Area | Change |
|---|---|
| Repository root | `render.yaml`, `scripts/render-build.sh`, `scripts/render-start.sh` |
| `apps/api` scripts | `:prod` script variants that load no `.env` |
| `apps/api` app | `GET /healthz`, optional static serving with SPA fallback |
| `apps/api` database | Restore source validation, sanitized migration errors, lock takeover test |
| Docs | `docs/render-deployment.md` |

Everything Render-specific (`RENDER_EXTERNAL_URL`, `PORT`, paths under `/var/data`) lives in `render.yaml` and the two committed scripts. API code stays provider-neutral.

## Architecture

```mermaid
flowchart TD
    subgraph Render["Render web service (1 instance)"]
        Build["Build: render-build.sh\n(no disk access)"]
        Start["Start: render-start.sh"]
        Start --> Mig["db:migrate:prod [--init]\n(exclusive Database_Lock)"]
        Mig --> Exec["exec node ... src/index.ts\n(shared Database_Lock)"]
        Exec --> App["Hono: /healthz, /api/*, /ws, static + SPA fallback"]
    end
    Disk[("Disk /var/data, 1 GB")]
    Mig --- Disk
    App --- Disk
    Browser --> App
```

Request routing order inside the Hono app:

```mermaid
flowchart LR
    R[Request] --> H["/healthz"] --> A["/api/* (existing Origin guard)"] --> W["/ws"] --> S["static middleware"]
    S -->|file| F[200 file]
    S -->|navigation, no file| I[200 index.html]
    S -->|asset path, no file / unsafe path / other| N[404]
```

## Components and Interfaces

### 1. `render.yaml` (Requirement 1)

One `web` service. Values are fixed by the requirements, so the table lists structure only.

| Key | Value |
|---|---|
| `name`, `runtime`, `region`, `plan`, `numInstances` | `josschat`, `node`, `singapore`, `starter`, `1` |
| `healthCheckPath` | `/healthz` |
| `buildCommand` / `startCommand` | `./scripts/render-build.sh` / `./scripts/render-start.sh` |
| `disk` | `mountPath: /var/data`, `sizeGB: 1` |
| env `NODE_VERSION` | One exact full 24.x version, chosen at implementation time from the Render-supported list and recorded in the guide |
| env `NODE_ENV`, `JOSSCHAT_DATABASE_FILE`, `JOSSCHAT_BACKUP_DIR` | `production`, `/var/data/josschat.db`, `/var/data/backups` |
| env `BETTER_AUTH_SECRET` | `generateValue: true` |
| env `JOSSCHAT_STUN_URLS` | `sync: false` |

Absent by design: `preDeployCommand`, scaling, extra services, TURN, trusted-proxy, allowed-origin and dev-host variables, and any literal secret.

**Decision: committed scripts instead of inline YAML commands.** Scripts can be run locally and checked by tests, and they hold the version guard and `exec`. The cost is that script paths must stay in sync with `render.yaml`, which the text check (Component 8) asserts.

### 2. Build script (Requirement 2)

`scripts/render-build.sh`, `set -euo pipefail`, in this order:

1. Activate pnpm `11.5.3` (proposed: `corepack use pnpm@11.5.3`; unverified, see Risks), then compare `pnpm --version` to `11.5.3` and exit 1 on mismatch.
2. `pnpm install --frozen-lockfile --prod=false` (`tsx` is a dev dependency and is needed at runtime).
3. `pnpm setup:models` (existing pinned URLs and SHA-256 checks, unchanged).
4. `pnpm build`.

Because of `set -e`, a failing `setup:models` stops the script before the frontend build. The script reads no database variable and never touches `/var/data`.

### 3. Start script and production commands (Requirement 3)

`scripts/render-start.sh`, `set -euo pipefail`, steps in order:

1. If `JOSSCHAT_ALLOWED_ORIGINS` is unset or blank after trimming, export it as `RENDER_EXTERNAL_URL`. A non-blank value is left unchanged. If both are blank, nothing is exported and the existing config check fails closed.
2. Export `HOST=0.0.0.0` and `JOSSCHAT_STATIC_DIR=<repo>/apps/web/dist` (read by `index.ts` from `process.env`, not by `config.ts`; the exact build output path is confirmed at implementation time).
3. `mkdir -p "$JOSSCHAT_BACKUP_DIR"` with mode `0700`.
4. If `$JOSSCHAT_DATABASE_FILE` does not exist, run `pnpm --filter @josschat/api db:migrate:prod -- --init`, otherwise `db:migrate:prod`. A non-zero exit ends the script (`set -e`) before the API starts.
5. `exec node --import tsx src/index.ts` with the working directory `apps/api`, so the Node.js process is the one Render signals. No `pnpm` or `sh` wrapper remains, and the existing `index.ts` SIGTERM shutdown releases the lock.

The script never deletes, moves or overwrites a lock file. Whether `PORT` is read by the existing config is checked at implementation time (Risks).

New `apps/api/package.json` scripts, each identical to its existing counterpart minus `--env-file-if-exists=../../.env`: `db:migrate:prod`, `db:backup:prod`, `db:restore:prod`, `db:check:prod`, `db:prune:prod`, `testers:prod`. Existing scripts are unchanged. The CLI modules already read only `process.env`, so no CLI code changes.

### 4. Health route (Requirement 4.1, 4.2)

In `createApp` (`apps/api/src/app.ts`), register `app.get('/healthz', (c) => c.body(null, 200))` before the `/api/*` Origin guard. It reads no dependency, needs no Origin header and returns an empty body. It stops being served when the existing shutdown closes the server.

### 5. Static serving (Requirement 4.3 to 4.8)

New `apps/api/src/infrastructure/staticFiles.ts`, mounted last in `createApp` only when `AppDependencies` carries an optional `staticDir`. `index.ts` passes `process.env.JOSSCHAT_STATIC_DIR`. Without it, behavior is unchanged.

Exports:

| Function | Purpose |
|---|---|
| `resolveStaticPath(root: string, urlPath: string): string \| null` | Pure resolver. Returns an absolute real path of a regular file inside the real root, or `null` |
| `isAssetPath(urlPath: string): boolean` | Final segment has an extension, or the path starts with `/assets/` or `/models/` |
| `serveStatic(root: string): MiddlewareHandler` | Thin Hono adapter |

Rules, in order:

| Condition | Result |
|---|---|
| Method not GET/HEAD | `next()` (existing routes and 404 apply) |
| Path is `/api/*`, `/ws` or `/ws/*` | `next()`, never `index.html` |
| Contains `..`, percent-encoded `..`/`/`/`\`, backslash, NUL, or a segment starting with `.` | 404 |
| Resolves (via `realpath`) outside the real root | 404 |
| Regular file exists | 200 file |
| No file and `isAssetPath` | 404 |
| No file, not an asset path, `Accept` includes `text/html` | 200 `index.html` |
| Otherwise | 404 |

Containment is checked on the `realpath` result with a `root + sep` prefix test. The string checks run first and avoid touching the filesystem for obviously unsafe input.

### 6. Database lock (Requirement 5)

No change to the lock protocol: staleness stays same-host process liveness (`isStale` in `lockFile.ts`), and nothing retries a refused lock. The existing refusal message must satisfy 5.2 (base name, owner command, PID, host, no path). The task phase adds a test that checks this and fixes only if it fails.

Takeover test (test-first): a test in `lockFile.test.ts` forces the interleaving where a live holder replaces the stale file between `inspect` and `takeOver`'s rename, using the existing injectable context. It asserts that the live holder's record is untouched and that the acquirer is refused. Code in `takeOver` changes only if the test fails.

Manual recovery goes in the guide (Component 9).

### 7. M4.1 fixes (Requirement 6)

| Fix | Location | Change |
|---|---|---|
| Restore source validation | `validateRestoreSource` in `tools.ts` | `lstatSync` first and reject symbolic links. Keep the `isFile` check. Reject a source whose real path equals the database file or its `-wal`/`-shm` companions. Reject an `empty` schema state and a database with no applied Drizzle migration. Keep integrity, foreign key and `newer` checks. Failure exits 1 and changes no file |
| Sanitized migration errors | three `error.message` sites in `migrateCli.ts` | Print a fixed message, optionally suffixed with an allowlisted SQLite code name (for example `SQLITE_BUSY`, `SQLITE_CORRUPT`, `SQLITE_READONLY`, `SQLITE_IOERR`, `SQLITE_FULL`, `SQLITE_CANTOPEN`). Never print the driver message, path, SQL or data |

The "no applied Drizzle migration" check reads the Drizzle migrations table through the existing schema-state helper. Tests cover every case listed in Requirement 6.3.

### 8. Verification plan (Requirement 8)

| Check | Kind | Notes |
|---|---|---|
| `render.yaml` text assertions | Vitest at repo root, reads file as text | No YAML dependency. Asserts Requirement 1 values and absences, pnpm and `NODE_VERSION` values, and the two exact `pnpm` command strings in the build script |
| Start script logic | Vitest, runs `render-start.sh` with a stub `pnpm` and `node` on `PATH`, temp directory | Cases: missing database (`--init`), existing database (plain migrate), failing migration (API stub never runs), origin mapping (unset, blank, explicit, both missing), no lock file deleted |
| No `.env` loading, SIGTERM | Vitest, real API child process in a temp directory | Sentinel `.env` value never appears; SIGTERM yields exit 0 and removes the `api.json` holder file |
| Blueprint validator | Operator or CI step `render blueprints validate` | Not in the automated suite. The guide records exit code and date after a real run |
| Render-hosted behavior | Manual, after a real deployment | Recorded as pending until observed. Mocked results are never labeled as Render results |

### 9. Documentation plan (Requirement 7)

New `docs/render-deployment.md` with these sections:

1. Topology: one instance, deploy interruption, SIGKILL after Render's shutdown delay.
2. Backups: disk snapshots and `db:backup` files only. Build needs npm registry and `storage.googleapis.com`.
3. Variables: `JOSSCHAT_STUN_URLS` as the only dashboard variable with its format rule. TURN deferred to M4.5. `JOSSCHAT_TRUSTED_PROXIES` optional, verified proxy IPs only.
4. Origin: `RENDER_EXTERNAL_URL` is the `onrender.com` URL only. A custom domain needs `JOSSCHAT_ALLOWED_ORIGINS` set in the dashboard to the exact `https://` origin.
5. Lock recovery: confirm no other instance runs, then remove the named lock file by hand.
6. Operations in the Render Shell: the `:prod` commands, creating the first Administrator and tester accounts, passwords only via hidden prompt or standard input.
7. Verified vs pending table (see Risks).
8. Scope statement: restricted tester cohort only, public random chat unapproved, no deployment, spending or Render account action performed.

## Data Models

No new persisted data and no lock format change. `render.yaml` is static configuration.

## Correctness Properties

Generated-input testing applies to two pure, input-heavy units: static path resolution and restore source validation. The Blueprint text, shell scripts, health route, error sanitizing and lock takeover are covered by example and integration tests, because their behavior does not vary meaningfully with generated input.

*A property is a characteristic or behavior that should hold true across all valid executions of a system, essentially a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Resolved static paths stay inside the root

For any request path (including `..`, percent-encoded separators, backslashes, NUL bytes, dot-prefixed segments and paths through a symbolic link that points outside the root), `resolveStaticPath` returns either `null` or a regular file whose real path is inside the real root, and returns `null` for every path containing a traversal form, NUL byte or dot-prefixed segment.

**Validates: Requirements 4.7**

### Property 2: Fallback applies only to navigation requests

For any GET or HEAD request path that matches no file, the middleware returns `index.html` with status 200 if and only if the path is not an asset path, does not start with `/api/` or `/ws`, and the `Accept` header includes `text/html`. Otherwise it returns 404 or passes to the next handler, and never returns `index.html`.

**Validates: Requirements 4.4, 4.5, 4.6**

### Property 3: Restore source validation accepts only valid regular backups

For any candidate source, `validateRestoreSource` accepts it if and only if it is a regular, non-symbolic-link SQLite file that is not the live database or its `-wal`/`-shm` file, has at least one applied Drizzle migration, and passes the integrity, foreign key and newer-schema checks. Every rejected candidate leaves all files unchanged.

**Validates: Requirements 6.1**

## Error Handling

| Failure | Behavior |
|---|---|
| `pnpm` version mismatch | Build exits 1 before install |
| `setup:models` fails | Build exits non-zero before the frontend build |
| `db:migrate:prod` fails | Start script exits non-zero, API never starts |
| Origin variables both blank | Existing config check fails closed before listening |
| Lock refused or unverifiable | API and `db:*` commands exit non-zero with the base-name message, no retry, nothing deleted |
| Unsafe or missing static path | 404, no read outside the root |
| Disqualified restore source | `db:restore` exits 1, no file changed, fixed path-free message |
| Migration or open failure | Fixed message with optional allowlisted code, no driver text |

## Testing Strategy

Unit and integration tests carry most of the feature (see Component 8). Property tests use fast-check, which `apps/api` already has as a dev dependency, with at least 100 runs per property and one test per property. Each test carries the tag `Feature: render-blueprint-deployment, Property N: <title>`.

- Properties 1 and 2 call the pure resolver and the middleware through `app.request` on a generated file tree in a temp directory, including a symlink that points outside the root.
- Property 3 builds SQLite files in a temp directory with generated combinations of symlink, directory, empty, unrelated tables, live database path and valid backup.
- Example tests cover `/healthz` (200, empty body, no Origin, works without auth or database), migration error sanitizing with an injected error that contains a path and an SQL fragment, the lock takeover interleaving, and the lock refusal message.

## Risks and Unverified Render Behaviors

| Item | Status |
|---|---|
| pnpm activation (`corepack use`) works on Render's Node image | Unverified. Fallback is `npm install -g pnpm@11.5.3` |
| Render accepts the chosen exact `NODE_VERSION` | Unverified until a real build |
| `PORT` is honored by the existing API config, and `apps/web/dist` is the build output path used at runtime | Check in code at implementation time, then confirm on Render |
| Empty `JOSSCHAT_TRUSTED_PROXIES` effect on the sign-in rate limiter behind Render's proxy | Unverified, documented as pending |
| `node --import tsx` starts cleanly from `apps/api` after `--prod=false` install | Checked locally, then on Render |
| SIGTERM and Render's shutdown delay against the existing shutdown deadline | Unverified on Render |
| A lock left by a killed instance on a different hostname is refused and needs manual removal | Accepted by design (Requirement 5), documented |
| Blueprint validator network or login needs | Unverified until first run |

Nothing in this phase is deployed or run on Render.
