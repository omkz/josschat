# Render deployment guide

This guide covers the Render Blueprint in [`render.yaml`](../render.yaml), which deploys JossChat for the closed-beta tester cohort. It describes what the repository contains and what is still unverified. Nothing here was run on Render.

## Scope

- The deployment serves the restricted tester cohort only. Public random chat remains unapproved and needs a separate trust and safety review.
- The implementation work performed no deployment, no spending and no Render account action.
- Live payments and public matchmaking stay off.

## Topology and deploy interruption

- One web service named `josschat` (region `singapore`, plan `starter`, `numInstances: 1`) with one 1 GB persistent disk mounted at `/var/data`.
- The service must stay at one instance. Matchmaking is in memory and the SQLite database is a local file guarded by a database lock. Do not add scaling settings or a second instance.
- Each deploy or restart interrupts the service. For a service with a disk, Render stops the old instance before it starts the new one. Render sends SIGKILL after its fixed shutdown delay if the process has not exited. The API has its own bounded shutdown (10 seconds by default, `DEFAULT_SHUTDOWN_DEADLINE_MS` in `apps/api/src/infrastructure/shutdown.ts`). Whether this fits inside Render's delay is pending (see the table below).
- The build runs `scripts/render-build.sh`. It reads and writes no database, backup directory or disk path.
- The start command runs `scripts/render-start.sh`. It creates `JOSSCHAT_BACKUP_DIR`, runs `db:migrate:prod` (with `--init` only when the database file is missing), then `exec`s `node --import tsx src/index.ts` from `apps/api`. If the migration fails, the API does not start. The script never deletes a lock file.
- Render checks `GET /healthz`, which returns 200 with an empty body.

## Backups and build network needs

- The only backups are the persistent disk snapshots and the files written by `db:backup` into `/var/data/backups`. There is no other backup.
- The build needs network access to the npm registry (dependency install) and to `storage.googleapis.com` (the pinned MediaPipe model downloads of `pnpm setup:models`, checked by SHA-256). If either is unreachable or a hash differs, the build fails and the frontend build does not run.

## Variables

The Blueprint sets `NODE_ENV`, `NODE_VERSION`, `JOSSCHAT_DATABASE_FILE`, `JOSSCHAT_BACKUP_DIR` and a generated `BETTER_AUTH_SECRET`. It contains no secret value.

Dashboard variable (declared with `sync: false`, so Render asks for it):

| Variable | Rule |
|---|---|
| `JOSSCHAT_STUN_URLS` | Required. Comma-separated `stun:` or `stuns:` URLs, each with a host and an optional port, for example `stun:stun.example.org:3478`. |

Optional dashboard variables, not declared in the Blueprint:

- `JOSSCHAT_TRUSTED_PROXIES`: comma-separated exact IPv4 or IPv6 addresses of proxies whose forwarded client IP is trusted. Set it only to proxy addresses you have verified. Leave it empty otherwise.
- `JOSSCHAT_ALLOWED_ORIGINS`: see the next section.

## TURN relay (Cloudflare, milestone M4.5)

Connections across restrictive networks, and Privacy Mode (relay only), need a TURN relay. The API supports Cloudflare Realtime TURN through two optional dashboard variables, declared in the Blueprint with `sync: false` and no value (enter them as Render dashboard secrets):

| Variable | Rule |
|---|---|
| `CLOUDFLARE_TURN_KEY_ID` | The `uid` of a Cloudflare TURN key. Letters, digits, hyphen, underscore. |
| `CLOUDFLARE_TURN_KEY_API_TOKEN` | The `secret` of that TURN key. Server-only. |

- Set both or neither. A partial setting fails startup and the error names only the missing variable, never a value.
- Cloudflare TURN cannot be combined with the coturn variables (`JOSSCHAT_TURN_URLS`, `JOSSCHAT_TURN_SHARED_SECRET`). Setting both providers is ambiguous and fails startup. Without any TURN variable the API issues STUN only, and `hello.relayAvailable` is `false`.
- For each match, reconnect and ICE restart recipient the API requests short-lived credentials (`POST https://rtc.live.cloudflare.com/v1/turn/keys/<key id>/credentials/generate-ice-servers`, bearer token, body `{"ttl": 3600}` seconds). The lifetime is `TURN_CREDENTIAL_TTL_MS` and is clamped to at most 48 hours, the documented limit. The request has a 5 second timeout, a 16 KiB response cap, and does not follow redirects. Source: [Cloudflare: Generate credentials](https://developers.cloudflare.com/realtime/turn/generate-credentials/) and [TURN FAQ](https://developers.cloudflare.com/realtime/turn/faq/).
- Cloudflare's STUN entries are ignored. The configured `JOSSCHAT_STUN_URLS` stay first, and only valid `turn:` and `turns:` entries with credentials are kept (at most 4 servers in total).
- `relayAvailable` is `true` whenever both variables are set. The credentials are not checked at startup; a wrong key shows up at the first issue as `ice.cloudflare-failed`.
- On failure (timeout, network error, non-2xx, non-JSON, oversize or malformed response, or no TURN entry) the API logs the event `ice.cloudflare-failed` with one reason code (`timeout`, `network-error`, `http-error`, `invalid-response`, `oversize-response`, `no-relay`). It never logs the key ID, token, URL or response.
  - Normal matches continue with the STUN-only configuration. They may fail to connect behind strict NATs, and the existing connect-failed handling applies.
  - Privacy Mode matches never downgrade to a direct or STUN connection. The match ends with the existing `relay-unavailable` error and both peers return to idle.
- Credentials are issued asynchronously. Messages to one tester keep their order, and nothing is sent to a socket that closed or was replaced while issuance was pending.

Not covered: coturn is not part of this deployment (the coturn variables remain undeclared in the Blueprint).

## Origin and custom domain

- If `JOSSCHAT_ALLOWED_ORIGINS` is unset or blank, `render-start.sh` sets it to `RENDER_EXTERNAL_URL`. A non-blank value is left unchanged.
- `RENDER_EXTERNAL_URL` is the `onrender.com` URL only. For a custom domain, set `JOSSCHAT_ALLOWED_ORIGINS` in the dashboard to the exact `https://` origin (scheme and host, no path).
- If both are blank, the API configuration check fails closed and the service does not start.

## Manual recovery from a refused database lock

The API and the `db:*` commands exit non-zero when they cannot prove an existing lock stale. They do not retry and delete nothing. The message names the lock file by base name and the recorded owner command, PID and host. The lock files are `josschat.db.lock` (exclusive gate) and `josschat.db.locks/<holder>.json` (shared holders, `api.json` for the API), next to the database in `/var/data`.

### Lock left by a previous Render instance

Cause: a new Render instance has a different hostname. The lock code only probes the PID of records written on the same host, so it refused a record left in `/var/data` by the previous instance (for example `josschat.db.locks/api.json`) and `db:migrate:prod` failed with "Database lock refused". A record survives only when the old process died without running its shutdown (SIGKILL after Render's shutdown delay, out of memory, crash). A normal SIGTERM shutdown closes the database and removes the lock, also on the 10 second deadline path.

Guarantee relied on: [Render's persistent disk documentation](https://render.com/docs/disks) says a disk is accessible by only a single service instance, a service with a disk cannot be scaled to several instances, and on redeploy Render stops the existing instance before it brings up the new one. At start time, a lock record from another host is therefore from a dead instance.

Mechanism: `scripts/render-start.sh` (and only that script) exports `JOSSCHAT_LOCK_FOREIGN_HOST_STALE=1` before the migrate step. The variable is not in `render.yaml`. With it, the API, `db:migrate` and the other `db:*` and `testers` commands treat a valid record from a different host as stale and remove it with the existing race-safe takeover (rename aside, re-inspect, put back if the file was replaced). Without it, behaviour is unchanged. Database contents are not touched.

Still refused, still needing the manual recovery below: a record from the same host whose PID is alive, and a record that is unreadable or invalid. Commands run by hand in the Render Shell do not have the variable set, so a foreign-host record is still refused there.

### Manual recovery

A lock that is not covered above (same-host live PID, unreadable record, or any lock outside `render-start.sh`) needs manual removal:

1. Confirm that no other instance of the service is running (Render dashboard, one instance only, no other deploy in progress).
2. Remove the named lock file by hand in the Render Shell, for example `rm /var/data/josschat.db.locks/api.json`.
3. Restart the service.

Do not remove a lock while any instance may still be running.

## Render Shell operations

Open the Render Shell of the running service. The commands below are the `:prod` variants, which load no `.env` file. Run them from the repository directory. Whether the Render Shell exposes the service environment variables (`JOSSCHAT_DATABASE_FILE` and others) to these commands is pending.

| Command | Purpose |
|---|---|
| `pnpm --filter @josschat/api db:backup:prod` | Write a verified backup into `JOSSCHAT_BACKUP_DIR`. |
| `pnpm --filter @josschat/api db:check:prod` | Integrity check. Prints `OK` or problem counts. |
| `pnpm --filter @josschat/api db:prune:prod` | Delete expired sessions and verifications. |
| `pnpm --filter @josschat/api db:restore:prod <backup-file>` | Validate a backup and show what would happen. Add `--yes` to replace the database. |
| `pnpm --filter @josschat/api testers:prod <command>` | Tester and Administrator accounts (below). |

`db:restore:prod --yes` takes the exclusive database lock, so it is refused while the API holds its shared lock. It also writes a safety backup first. How to run it on Render with the API stopped is not verified; do not attempt a restore on live data without a fresh `db:backup:prod` and a disk snapshot.

### First Administrator and tester accounts

The account commands need an existing, fully migrated database (the service creates it on first start). Public email signup is disabled, so every account is created this way.

First Administrator:

```sh
pnpm --filter @josschat/api testers:prod create-admin <email>
```

Tester:

```sh
pnpm --filter @josschat/api testers:prod create <email>
```

Other commands: `disable <email>`, `enable <email>`, `revoke-sessions <email>`, `list-reports [--limit <n>]`, `remove-block <emailA> <emailB>`. Running `testers:prod` without a valid command prints the usage text.

On a terminal the password is read from a hidden prompt and must be repeated. In a pipe it is read from standard input. Passwords are never passed as an argument, environment variable, Blueprint value or log entry. Whether the Render Shell provides a terminal that supports the hidden prompt is pending; if it does not, pipe the password on standard input from a source that does not store it.

## Verified and pending

| Item | Status |
|---|---|
| `render.yaml` values and absences, build and start script logic, `/healthz`, static serving, `:prod` commands without `.env`, SIGTERM exit 0 with lock holder file removed | Verified locally by the automated tests of this repository. These are local results, not Render results. |
| Foreign-host lock takeover with `JOSSCHAT_LOCK_FOREIGN_HOST_STALE=1` (lock unit tests, `db:migrate` CLI test, `render-start.sh` export) | Verified locally by tests only. Not observed on Render. Pending: that a redeploy on Render really leaves such a record and that this recovers it. |
| pnpm `11.5.3` activation in `scripts/render-build.sh` (`corepack enable` and `corepack prepare`, then a version check) | Pending. Not run on Render's build image. Fallback if it fails: `npm install -g pnpm@11.5.3`. |
| `NODE_VERSION` `24.14.1` | Pending. The value comes from Render's Node version documentation and satisfies `engines.node` (`>=22.12.0`). It has not been accepted by a real Render build. |
| Blueprint_Validator (`render blueprints validate`) | Pending. Not run, so no exit code or date is recorded. Run it after installing the Render CLI, then record the real exit code and date here. |
| Effect of an empty `JOSSCHAT_TRUSTED_PROXIES` on the sign-in rate limiter behind Render's proxy | Pending. Not observed. The limiter may see Render's proxy address instead of the client address. |
| Render's shutdown delay against the API's 10 second shutdown deadline | Pending. |
| `PORT` and `apps/web/dist` as used on Render | Pending on Render. |
| Render Shell environment variables, hidden password prompt and restore procedure | Pending. |
| Cloudflare TURN issuance (request shape, TTL clamp, normalization, failure handling, Privacy Mode fail-closed) | Verified locally by automated tests with an injected `fetch` only. Pending: a real TURN key, a live `generate-ice-servers` response, a relay candidate in a browser, and the Render dashboard variable entry. The minimum accepted `ttl` is not documented by Cloudflare. |
| Every other Render-hosted result (build, deploy, health check, disk persistence, snapshots, WebSocket and WebRTC behavior through Render) | Pending. No deployment has been made. |
