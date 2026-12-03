# Requirements Document

## Introduction

This feature adds a Render Blueprint (`render.yaml`, repository root) that deploys JossChat for the closed-beta tester cohort as one Render web service with one persistent disk. The deployment is a single instance: matchmaking is in memory and the database is a local SQLite file guarded by the existing Database_Lock. The Blueprint contains no secrets, and the database is initialized or migrated at runtime inside the Start_Command, never during the build.

The feature also covers the minimal application changes the Blueprint needs (health route, static frontend serving, production commands that load no `.env`) and three outstanding M4.1 database fixes. This specification phase changes no code, creates no `render.yaml` and starts no deployment. Render-specific behavior that was not observed on a real deployment is marked pending.

## Glossary

- **Blueprint**: The `render.yaml` file at the repository root.
- **Web_Service**: The single Render service named `josschat` defined by the Blueprint.
- **Persistent_Disk**: The 1 GB Render disk mounted at `/var/data`.
- **Build_Command**: The command Render runs during the build phase.
- **Start_Command**: The command Render runs to start the Web_Service. It sets the origin, runs the Runtime_Database_Step and starts the API.
- **Runtime_Database_Step**: `db:migrate --init` when `/var/data/josschat.db` does not exist, otherwise `db:migrate`, run inside the Start_Command before the API listens.
- **Production_Command**: A package script that runs the API, a `db:*` command or the Admin_CLI_Command and loads no `.env` file.
- **Database_Lock**: The lock files managed by `apps/api/src/infrastructure/lockFile.ts`.
- **Stale_Lock**: A Database_Lock whose owner is verifiably gone under the existing same-host process-liveness check.
- **Static_Directory**: The directory with the built frontend, configured through the existing environment-variable mechanism of the API.
- **Navigation_Request**: A GET or HEAD request whose path has no file extension, does not begin with `/api/`, `/ws`, `/assets/` or `/models/`, and whose `Accept` header includes `text/html`.
- **Admin_CLI_Command**: The existing command `testers create-admin <email>` of `@josschat/api`.
- **Blueprint_Validator**: The Render CLI command `render blueprints validate`.
- **Operator**: The person who creates and maintains the Render deployment.
- **Deployment_Guide**: The document `docs/render-deployment.md`.

## Requirements

### Requirement 1: Blueprint service definition

**User Story:** As an Operator, I want one version-controlled Blueprint with a fixed topology and no secrets, so that the deployment is reproducible and matches the application's single-instance assumptions.

#### Acceptance Criteria

1. THE Blueprint SHALL define exactly one service of type `web` with `runtime: node`, `name: josschat`, `region: singapore`, `plan: starter` and `numInstances: 1`.
2. THE Blueprint SHALL define one disk mounted at `/var/data` with `sizeGB: 1`, and SHALL define no scaling settings, `preDeployCommand`, database, key-value, worker, cron job or additional service.
3. THE Blueprint SHALL set `healthCheckPath` to the health route path defined in Requirement 4.
4. THE Blueprint SHALL set `NODE_ENV=production`, `JOSSCHAT_DATABASE_FILE=/var/data/josschat.db`, `JOSSCHAT_BACKUP_DIR=/var/data/backups` and `NODE_VERSION` to one exact full Node.js version that satisfies `engines.node` (`>=22.12.0`).
5. THE Blueprint SHALL declare `BETTER_AUTH_SECRET` with `generateValue: true` and `JOSSCHAT_STUN_URLS` with `sync: false`.
6. THE Blueprint SHALL declare no literal secret, password or token, and SHALL declare none of `JOSSCHAT_TURN_URLS`, `JOSSCHAT_TURN_SHARED_SECRET`, `JOSSCHAT_TRUSTED_PROXIES`, `JOSSCHAT_ALLOWED_ORIGINS` and `JOSSCHAT_DEV_ALLOWED_HOSTS`.

### Requirement 2: Build

**User Story:** As an Operator, I want a deterministic build from the committed lockfile with pinned tooling, so that a deploy never touches data and never ships without the tracking models.

#### Acceptance Criteria

1. THE Build_Command SHALL make `pnpm` resolve to version `11.5.3`, the version in the `packageManager` field of the root `package.json`, and SHALL exit non-zero before installing dependencies IF `pnpm --version` reports a different version.
2. THE Build_Command SHALL run `pnpm install --frozen-lockfile --prod=false`, then `pnpm setup:models`, then the root `build` script, in that order.
3. IF `pnpm setup:models` exits non-zero (download failure, SHA-256 mismatch or missing asset), THEN THE Build_Command SHALL fail without running the frontend build.
4. THE Build_Command SHALL keep the pinned model URLs and SHA-256 checks of `apps/web/scripts/setup-models.mjs` unchanged.
5. THE Build_Command SHALL NOT read, create, migrate or write the database, the backup directory or the Persistent_Disk.

### Requirement 3: Start, origin and process behavior

**User Story:** As an Operator, I want the service to initialize its database, accept its own origin and shut down cleanly without manual dashboard steps, so that the first deploy works and a failed start never serves traffic.

#### Acceptance Criteria

1. THE Start_Command SHALL create `JOSSCHAT_BACKUP_DIR` when it does not exist, then run the Runtime_Database_Step as a Production_Command before the API listens.
2. IF the Runtime_Database_Step exits non-zero, THEN THE Start_Command SHALL exit non-zero without starting the API.
3. WHEN the Runtime_Database_Step succeeds, THE Start_Command SHALL replace its shell with the API process (`exec`) that runs with the Render-provided `PORT` and `HOST=0.0.0.0`, so that SIGTERM from Render reaches the Node.js process without a `pnpm` or `sh` wrapper.
4. WHEN SIGTERM reaches the API process, THE API SHALL run its existing bounded shutdown and release its Database_Lock.
5. WHEN `JOSSCHAT_ALLOWED_ORIGINS` is unset or blank after trimming, THE Start_Command SHALL set `JOSSCHAT_ALLOWED_ORIGINS` to the value of `RENDER_EXTERNAL_URL` before the Runtime_Database_Step.
6. WHERE `JOSSCHAT_ALLOWED_ORIGINS` is non-blank, THE Start_Command SHALL leave `JOSSCHAT_ALLOWED_ORIGINS` unchanged.
7. IF `JOSSCHAT_ALLOWED_ORIGINS` and `RENDER_EXTERNAL_URL` are both unset or blank, THEN THE API SHALL fail closed through the existing configuration check, and THE API configuration (`config.ts`) SHALL remain unchanged and contain no reference to Render.
8. THE Production_Commands SHALL load no `.env` file, and THE existing development scripts SHALL keep their current behavior.
9. THE Start_Command SHALL NOT delete, move or overwrite any Database_Lock file.

### Requirement 4: Health route and static frontend

**User Story:** As an Operator, I want Render to check health and the API to serve the built frontend from the same origin, so that cookies, `/api` and `/ws` work as designed and a missing file never looks like a successful page.

#### Acceptance Criteria

1. WHEN a GET request for `/healthz` is received, THE API SHALL respond with HTTP status 200 and an empty body, without authentication and without an Origin header.
2. THE `/healthz` route SHALL be registered outside the `/api/*` Origin guard and outside the Better Auth routes.
3. WHERE the Static_Directory is configured, THE API SHALL serve a GET or HEAD request that maps to an existing regular file inside the Static_Directory with that file.
4. WHERE the Static_Directory is configured, WHEN a Navigation_Request matches no file, THE API SHALL respond with `index.html` and HTTP status 200.
5. IF a request path has a file extension or begins with `/assets/` or `/models/` and matches no file, THEN THE API SHALL respond with HTTP status 404 and SHALL NOT respond with `index.html`.
6. IF a request path begins with `/api/` or is `/ws` or begins with `/ws/` and no existing route handles it, or the method is not GET or HEAD, THEN THE API SHALL NOT respond with `index.html`, and unmatched `/api/*` requests SHALL keep the existing 404 JSON body.
7. IF a request path contains a `..` segment, a percent-encoded `..` or separator, a backslash, a NUL byte, a segment beginning with a dot, or resolves through a symbolic link outside the Static_Directory, THEN THE API SHALL respond with HTTP status 404 and SHALL NOT read a file outside the Static_Directory.
8. WHERE the Static_Directory is not configured, THE API SHALL behave as it does today, and `/api/*` and `/ws` SHALL stay handled by the existing routes ahead of static delivery.

### Requirement 5: Conservative database lock handling

**User Story:** As an Operator, I want the Database_Lock to never remove a lock it cannot prove stale, so that two processes never write the database at once.

#### Acceptance Criteria

1. THE Database_Lock SHALL treat a lock as a Stale_Lock only under the existing same-host process-liveness check, and SHALL NOT use leases, heartbeats or timestamps to decide staleness.
2. IF a lock cannot be verified as a Stale_Lock (other host, unreadable record or live owner), THEN THE Database_Lock SHALL NOT delete, move or overwrite it, and the API and the `db:*` commands SHALL exit non-zero with a message that names the lock file by base name and the recorded owner command, PID and host, and contains no file system path.
3. THE API and the `db:*` commands SHALL NOT retry a refused Database_Lock acquisition.
4. WHEN a Stale_Lock is taken over, THE Database_Lock SHALL never remove the record of a live holder, and a test that forces the interleaving between inspection and takeover SHALL prove it; THE implementation SHALL change `lockFile.ts` only IF that test shows a defect.

### Requirement 6: Outstanding M4.1 fixes

**User Story:** As a maintainer, I want the two remaining M4.1 database findings fixed before the first deployment, so that a production database cannot be replaced by an invalid source or leak error text.

#### Acceptance Criteria

1. WHEN `db:restore` receives a source that is a symbolic link, is not a regular file, is the live database or one of its `-wal` or `-shm` files, is an empty SQLite file, or has no applied Drizzle migration, THE Database_Tool SHALL exit with code 1 and change no file, and SHALL keep the existing integrity, foreign key and newer-schema checks.
2. IF `db:migrate` fails to open the database or apply a migration, THEN THE Migration_Runner command SHALL print a fixed message without driver or migration error text, file path, SQL or data, and MAY append a SQLite result code name from a fixed allowlist.
3. THE tests for criteria 1 and 2 SHALL cover a symbolic link, a directory, the live database, an empty file, a database of unrelated tables, a valid backup, and an injected error whose message contains a path and an SQL fragment that must not appear in output.

### Requirement 7: Documentation

**User Story:** As an Operator, I want one honest guide for deploying and operating the service, so that I know the constraints and which results are still unverified.

#### Acceptance Criteria

1. THE Deployment_Guide SHALL state that the service must stay at one instance, that each deploy or restart interrupts the service because Render stops the old instance before starting the new one for a service with a disk, and that Render sends SIGKILL after its fixed shutdown delay.
2. THE Deployment_Guide SHALL state that the Persistent_Disk snapshots and the `db:backup` files are the only backups, and that the build needs network access to the npm registry and `storage.googleapis.com`.
3. THE Deployment_Guide SHALL list `JOSSCHAT_STUN_URLS` as the only dashboard variable with its format rule, SHALL state that TURN is deferred to milestone M4.5 so connections that need a relay are not covered, and SHALL document `JOSSCHAT_TRUSTED_PROXIES` as optional and set only to verified proxy IP addresses.
4. THE Deployment_Guide SHALL state that `RENDER_EXTERNAL_URL` is the `onrender.com` URL only and that the Operator sets `JOSSCHAT_ALLOWED_ORIGINS` in the dashboard to the exact `https://` origin for a custom domain.
5. THE Deployment_Guide SHALL document manual recovery from a refused Database_Lock: confirm that no other instance is running, then remove the named lock file by hand.
6. THE Deployment_Guide SHALL document `db:backup`, `db:check`, `db:prune`, `db:restore` and the Admin_CLI_Command as Production_Commands run in the Render Shell, SHALL document creating the first Administrator and tester accounts with them, and SHALL state that passwords are entered through the hidden prompt or standard input and never as an argument, environment variable, Blueprint value or log entry.
7. THE Deployment_Guide SHALL record as pending until a real deployment: the pnpm activation mechanism, Render's acceptance of the exact Node.js version, the Blueprint_Validator result, the effect of an empty `JOSSCHAT_TRUSTED_PROXIES` on the sign-in rate limiter behind Render's proxy, and every other Render-hosted result.
8. THE Deployment_Guide SHALL state that the deployment serves the restricted tester cohort only, that public random chat remains unapproved, and that the implementation work performed no deployment, spending or Render account action.

### Requirement 8: Verification

**User Story:** As an Operator, I want local checks that cover the Blueprint and start logic without a Render account, so that regressions are caught before a real deployment.

#### Acceptance Criteria

1. THE repository SHALL include an automated check that reads `render.yaml` as text without a YAML parser and asserts the values and absences of Requirement 1, the exact pnpm and `NODE_VERSION` values, and the strings `pnpm install --frozen-lockfile --prod=false` and `pnpm setup:models`.
2. THE repository SHALL include a local verification of the Start_Command logic against a temporary directory covering a missing database (initialize), an existing database (migrate), a failing migration (no API start), the origin mapping of Requirement 3 (unset, blank, explicit, both missing), and no lock file deleted.
3. THE repository SHALL include a local verification that a `.env` file with a sentinel value is not read by the production start logic, and that SIGTERM sent to the started API process yields exit code 0 and removal of its lock holder file.
4. THE Operator or CI SHALL run the Blueprint_Validator, with the Render CLI installed first, and THE Deployment_Guide SHALL record its real exit code and date after the run.
5. THE repository SHALL add no YAML parsing dependency, and no mocked result SHALL be labeled as a Render result.
