# Implementation Plan: Render Blueprint Deployment

## Overview

Implementation is in TypeScript and shell, following the approved design. Each task includes the tests for the code it creates. Nothing is deployed and no Render account action is taken. Render-hosted results stay marked pending.

## Tasks

- [x] 1. Fix M4.1 database findings and verify lock handling
  - [x] 1.1 Harden `validateRestoreSource` in `apps/api/src/infrastructure/database/tools.ts`
    - Use `lstatSync` and reject symbolic links and non-regular files
    - Reject the live database and its `-wal` and `-shm` files by real path
    - Reject empty SQLite files and databases with no applied Drizzle migration
    - Keep the existing integrity, foreign key and newer-schema checks; failures exit 1 and change no file
    - Extend `restore.test.ts` with: symbolic link, directory, live database, empty file, unrelated tables, valid backup
    - _Requirements: 6.1, 6.3_
  - [x] 1.2 Sanitize `db:migrate` failure output in `migrateCli.ts`
    - Replace the three `error.message` sites with a fixed message plus an optional code name from a fixed SQLite allowlist
    - Extend `migrateCli.test.ts` with an injected error whose message contains a path and an SQL fragment that must not appear in output
    - _Requirements: 6.2, 6.3_
  - [x] 1.3 Test Database_Lock refusal and takeover in `lockFile.test.ts`
    - Assert the refusal message names the lock base name, owner command, PID and host and contains no path, and that refusal is not retried and deletes nothing
    - Add a test that forces a live holder to replace the stale file between inspect and takeover and asserts the live record survives
    - Change `lockFile.ts` only if a test fails
    - _Requirements: 5.1, 5.2, 5.3, 5.4_
  - [ ]* 1.4 Write property test for restore source validation
    - **Property 3: Restore source validation accepts only valid regular backups**
    - **Validates: Requirements 6.1**

- [x] 2. Add health route and static frontend serving
  - [x] 2.1 Add `GET /healthz` in `apps/api/src/app.ts`
    - Register before the `/api/*` Origin guard and outside Better Auth routes; return 200 with an empty body
    - Test: 200, empty body, no Origin header, no authentication
    - _Requirements: 4.1, 4.2_
  - [x] 2.2 Implement `apps/api/src/infrastructure/staticFiles.ts` and wire it
    - Implement `resolveStaticPath`, `isAssetPath` and `serveStatic` per the design rule table
    - Add optional `staticDir` to `AppDependencies`, mount last in `createApp`, and pass `process.env.JOSSCHAT_STATIC_DIR` from `index.ts`
    - Tests with a temp directory: file served, navigation fallback, missing asset 404, `/api/*` and `/ws` never get `index.html`, non-GET passes through, traversal, encoded forms, backslash, NUL, dot segments and an outside symlink return 404, behavior unchanged without `staticDir`
    - _Requirements: 4.3, 4.4, 4.5, 4.6, 4.7, 4.8_
  - [ ]* 2.3 Write property test for static path containment
    - **Property 1: Resolved static paths stay inside the root**
    - **Validates: Requirements 4.7**
  - [ ]* 2.4 Write property test for navigation fallback
    - **Property 2: Fallback applies only to navigation requests**
    - **Validates: Requirements 4.4, 4.5, 4.6**

- [x] 3. Add production commands that load no `.env`
  - Add `db:migrate:prod`, `db:backup:prod`, `db:restore:prod`, `db:check:prod`, `db:prune:prod` and `testers:prod` to `apps/api/package.json`, each identical to its counterpart without `--env-file-if-exists=../../.env`; leave existing scripts unchanged
  - Confirm `config.ts` stays unchanged and reads `PORT` and `HOST` as expected
  - Test with a real API child process in a temp directory: a sentinel value in a `.env` file is never read, and SIGTERM yields exit code 0 and removes the lock holder file
  - _Requirements: 3.4, 3.7, 3.8, 8.3_

- [x] 4. Add build and start scripts
  - Create `scripts/render-build.sh` (`set -euo pipefail`): activate and verify pnpm `11.5.3`, then `pnpm install --frozen-lockfile --prod=false`, `pnpm setup:models`, `pnpm build`; no database or disk access
  - Create `scripts/render-start.sh` (`set -euo pipefail`): map `RENDER_EXTERNAL_URL` to `JOSSCHAT_ALLOWED_ORIGINS` only when blank, set `HOST=0.0.0.0` and `JOSSCHAT_STATIC_DIR` (confirm the web build output path), create the backup directory, run `db:migrate:prod` with `--init` only when the database file is missing, then `exec node --import tsx src/index.ts` from `apps/api`; never touch lock files
  - Vitest with stub `pnpm` and `node` on `PATH` in a temp directory: missing database, existing database, failing migration (API never starts), origin mapping (unset, blank, explicit, both missing), no lock file deleted, build stops when `setup:models` fails or pnpm version differs
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 3.1, 3.2, 3.3, 3.5, 3.6, 3.7, 3.9, 8.2_

- [x] 5. Add `render.yaml` and its text check
  - Create root `render.yaml` with the single `josschat` web service, `/var/data` 1 GB disk, `healthCheckPath: /healthz`, the build and start scripts, and the environment variables from the design; pick one exact full Node.js version `>=22.12.0` from Render's supported list
  - No secrets, no `preDeployCommand`, no extra services, none of the excluded variables
  - Add a Vitest check that reads the file as text without a YAML parser and asserts the Requirement 1 values and absences, the pnpm and `NODE_VERSION` values, and that the build script contains `pnpm install --frozen-lockfile --prod=false` and `pnpm setup:models`
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 2.2, 8.1, 8.5_

- [x] 6. Write `docs/render-deployment.md`
  - Cover the sections in design Component 9: topology and deploy interruption, backups and build network needs, variables and TURN deferral, origin and custom domain, manual lock recovery, Render Shell operations including first Administrator and tester accounts with hidden-prompt passwords, scope statement
  - Include a verified vs pending table (pnpm activation, `NODE_VERSION` acceptance, Blueprint_Validator result, trusted-proxy rate limiter effect, other Render-hosted results); record no validator result that was not run
  - Update `README.md` with a link only if it already lists docs
  - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 8.4_

- [x] 7. Final checkpoint
  - Run the API and root tests and type checks; ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional property-based tests (fast-check, at least 100 runs, tagged `Feature: render-blueprint-deployment, Property N`)
- Running `render blueprints validate` and any deployment are Operator actions outside this plan (Requirement 8.4)

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3", "2.1", "3"] },
    { "id": 1, "tasks": ["1.4", "2.2", "4"] },
    { "id": 2, "tasks": ["2.3", "5"] },
    { "id": 3, "tasks": ["2.4", "6"] },
    { "id": 4, "tasks": ["7"] }
  ]
}
```
