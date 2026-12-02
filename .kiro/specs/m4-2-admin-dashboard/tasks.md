# Implementation Plan: M4.2 Admin Dashboard

## Overview

Build bottom-up: role and account foundations, the matchmaking/WS role restriction, the Admin_API, then the `/admin` Web_App view, then docs. No new dependency and no database migration. During implementation tasks, run only the targeted tests for the files touched (for example `pnpm --filter @josschat/api exec vitest run <file>`). The full verification suite runs only in the final checkpoint. The three M4.1 follow-ups are out of scope.

Testing approach: only three lightweight property-based tests exist (statistics derivation, search escaping, polling logic). They use in-memory fakes or directly inserted database rows and never hash a password or use HTTP. Everything that involves password hashing, account creation through Better Auth or HTTP integration uses table-driven or integration tests.

## Tasks

- [ ] 1. API role and account foundations
  - [ ] 1.1 Add `create-admin` (Better Auth hashing, atomic transaction)
    - In `apps/api/src/modules/auth/testerAccounts.ts`, add `ADMIN_ROLE` and `createAdmin(email, password)`. Reuse the existing normalization and validation. Hash with `(await auth.$context).password.hash`. Write the `user` and credential `account` rows in one synchronous Drizzle `db.transaction`. Do not call `auth.api.createUser`.
    - Change `createTesterAccounts(auth)` to `createTesterAccounts(auth, db)` and update its callers.
    - In `apps/api/src/modules/auth/operatorCli.ts`, add the `create-admin <email>` command. It reads the password like `create` and prints no password.
    - Leave `auth.ts` unchanged: `adminRoles` must not contain `admin`.
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.8, 1.9, 1.10, 1.11_

  - [ ] 1.2 Write integration and table-driven tests for `create-admin`
    - Integration, one real Better Auth hash: an Administrator created by `create-admin` signs in through `POST /api/auth/sign-in/email`, and `GET /api/me` reports role `admin`.
    - Integration, rollback: a simulated failure of the second insert leaves no `user` row and no `account` row, and the error is `create-failed`.
    - Table-driven: the same email and password cases give the same accepted or rejected result and error code for `create` and `create-admin`. `create` still creates role `user`.
    - Integration: a duplicate email exits with code 1 and the `already-exists` message and leaves the existing account unchanged. Captured output contains no password.
    - Integration: `disable`, `enable` and `revoke-sessions` still work on an `admin` account.
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.8, 1.9, 1.11, 10.5_

  - [ ] 1.3 Return `role` from `GET /api/me`
    - In `apps/api/src/modules/users/routes.ts`, add `role` to the `user` object, read from the database.
    - _Requirements: 8.2_

  - [ ] 1.4 Write integration tests for `/api/me` role and the unchanged `/api/auth/admin/*` 404
    - Assert `/api/me` returns the role for `user` and `admin` accounts.
    - Table-driven: every spelling of `/api/auth/admin/*` (case, encoding, trailing slash, every method) returns 404 for no session, a Tester session and an Administrator session.
    - _Requirements: 1.7, 8.2, 10.5_

- [ ] 2. Restrict signaling and matchmaking to Testers
  - [ ] 2.1 Enforce role `user` at `/ws` upgrade and `join`, and add registry accessors
    - Read the role from the database on every `/ws` upgrade and every `join`. Refuse the upgrade with 403 when the role is not exactly `user`. Answer `join` with `not-eligible` and do not enqueue. Also read the role in the matchmaking eligibility check as defense in depth.
    - Add read-only `testerIds()` and `isOnline(testerId)` to `ConnectionRegistry` with no new state.
    - Leave matchmaking, WebRTC and AR behavior unchanged for role `user`.
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 10.3_

  - [ ] 2.2 Write table-driven tests for the role restriction
    - Table-driven over roles `user`, `admin`, null and an unknown string, at the upgrade and at `join`. Assert that no socket and no queue entry exist after a refusal, and that role `user` behaves as before.
    - Add a registry test for `testerIds` and `isOnline`.
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 10.3, 10.5_

- [ ] 3. Checkpoint - Targeted API tests for tasks 1 and 2
  - Run only the targeted tests for the changed API files. Ensure all tests pass, ask the user if questions arise.

- [ ] 4. Admin_API
  - [ ] 4.1 Implement the Admin_Guard
    - Create `apps/api/src/modules/admin/adminGuard.ts`. Read the role and the disabled state fresh from the database on every request, reusing `isAccountEnabled`.
    - Answer 401 `unauthorized` without a session. Answer 403 `forbidden` for a non-`admin` role or a disabled account. Set `adminId`. Send `Cache-Control: no-store` on every response, including the rejections.
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7_

  - [ ] 4.2 Extend `listReports` additively and implement the read queries and the log field
    - In `apps/api/src/modules/moderation/repository.ts`, extend `listReports` and `ReportListing` additively with `id`, `reporterId`, `reportedId`, `reportedRole`, `reportedBanned` and `reportedBanExpires`, from the same joins, ordering and limit bounds. Do not add a second report query. The Operator_Script `list-reports` output stays unchanged, and the existing CLI and repository tests must pass unchanged.
    - Create `apps/api/src/modules/admin/queries.ts` with `computeStats`, `listTesters` and `listReportRows`. `listReportRows` maps the extended `listReports` result and derives `status` with the `isAccountEnabled` rule. Escape `%`, `_` and `\` in `q`. Include only Testers. Return only the specified fields.
    - Add an optional allowlisted `targetId` field to `LogFields` in `infrastructure/logger.ts`, with the same kind as `testerId`.
    - _Requirements: 3.5, 4.1, 4.2, 4.3, 5.1, 5.2, 5.3, 5.5, 5.6, 7.1, 7.3, 9.3, 9.5, 10.1_

  - [ ] 4.3 Implement and mount the Admin_API routes
    - Create `apps/api/src/modules/admin/routes.ts`:
      - `GET /api/admin/stats`, `GET /api/admin/users` and `GET /api/admin/reports`, with Zod validation of `q` (at most 100 characters), `limit` (users 1–200, reports 1–1000, default 50) and the create body (at most 1 024 bytes).
      - `POST /api/admin/users`, plus `POST /api/admin/users/:userId/{disable,enable,revoke-sessions}`.
    - Resolve `userId` to the email on the server. Return 404 `not-found` for an unknown id and 403 `forbidden-target` when the role is not `user`. Reuse `testerAccounts`. Ignore any `role` field in a body.
    - Apply a 30/min per-admin limiter with `createFixedWindowLimiter` to `POST` requests only, and answer 429 `rate-limited`.
    - Write one `admin.action` log line per successful mutation with the admin id and `targetId`. Log no email, password, reason or body.
    - Add the fallback 404 after the guard. Mount the module in `app.ts` after the `/api` origin guard, and compose the limiter in `runtime.ts`.
    - _Requirements: 1.6, 2.1, 2.8, 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 6.10, 6.11, 6.12, 6.13, 7.2, 9.1, 9.2, 9.3, 9.4, 9.5, 10.1, 10.2_

  - [ ] 4.4 Write guard and route tests (table-driven and integration)
    - Table-driven guard test: session none, Tester, enabled admin, disabled admin, revoked session of a disabled admin gives 401, 403, allow, 403, 401, with `Cache-Control: no-store` and no handler run on rejection.
    - Integration, for every Admin_API route: 401 (no session), 403 (non-admin), 403 (disabled admin) and one success case.
    - Integration, `POST /api/admin/users`: 201 with role `user`, an extra `role` field in the body still gives `user`, invalid email or password gives the fixed error code, oversize body gives 400, duplicate gives 409.
    - Integration, actions: disable, enable and revoke-sessions give the same state and revoked count as calling `testerAccounts` directly. A repeated `disable` and a repeated `revoke-sessions` still delete a session created after the first call.
    - Table-driven, every action route: unknown id gives 404 `not-found`; roles `admin`, null and unknown give 403 `forbidden-target` with no change to the account or its sessions.
    - Integration: the 31st mutating request in a minute gives 429. An unknown path under `/api/admin/*` gives 401 without a session and 404 with an Administrator session.
    - Integration with a fake `Logger` sink: one successful mutation per action logs the action code and the two ids, and no email, password, report reason or body.
    - _Requirements: 1.6, 2.2, 2.3, 2.4, 2.7, 2.8, 6.1, 6.2, 6.3, 6.4, 6.5, 6.9, 6.10, 6.12, 9.1, 9.2, 9.3, 10.4, 10.5_

  - [ ] 4.5 Write query tests, including the lightweight property tests
    - **Property 1: Dashboard statistics equal their defined derivation**
    - **Validates: Requirements 3.5, 4.1, 4.2, 4.3**
    - **Property 2: User search returns exactly the matching Testers**
    - **Validates: Requirements 5.1, 5.2, 5.3, 5.6**
    - Both properties use fast-check with at least 100 iterations, an in-memory registry and Matchmaker fake or a test SQLite database with rows inserted directly, and no password hashing or HTTP. Tag each `Feature: m4-2-admin-dashboard, Property N`. Property 2 includes `%`, `_` and `\` in `q`.
    - Example tests: Administrators are excluded from the user list and the statistics. `GET /api/admin/reports` returns the shape of Requirement 7.1 with `limit` bounds (integration).
    - Confirm the existing `list-reports` CLI and repository tests pass unchanged after the `listReports` extension.
    - _Requirements: 3.5, 4.1, 4.2, 4.3, 5.1, 5.2, 5.3, 5.6, 7.1, 7.2, 10.1, 10.5_

- [ ] 5. Checkpoint - Targeted API tests for the Admin_API
  - Run only the targeted tests for `modules/admin`, `modules/moderation`, `logger`, `app` and `runtime`. Ensure all tests pass, ask the user if questions arise.

- [ ] 6. Web_App `/admin` view
  - [ ] 6.1 Add the admin view, routing and client
    - Add `'admin'` to `view.ts` at `/admin`. Extend `entry.ts` to follow the decision table:
      - Administrator at `/` or `/login`: replace the address with `/admin`.
      - No session at `/admin`: Login.
      - Tester at `/admin`: "Not authorized" with no Admin_API call.
    - Make the login flow navigate an Administrator to `/admin`. Add `role` to the `getMe` result type.
    - Create `features/admin/adminClient.ts` with result kinds `ok`, `unauthorized`, `forbidden`, `forbidden-target`, network error and unexpected response. Every call accepts an `AbortSignal`.
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.13_

  - [ ] 6.2 Implement statistics polling and the Statistics_Panel
    - Create `statsPolling.ts` as a DOM-free module: fetch immediately, then every 10 s. Each request gets its own `AbortController`. Start no new request while one is in flight (interval tick, visibility resume and manual refresh included). On a hidden tab, clear the timer and abort the in-flight request. On a visible tab, fetch immediately and restart the interval. `stop()` clears the timer and aborts in-flight work. An aborted request calls neither `onUpdate` nor `onError`, and a late response of an aborted request is ignored. Expose a non-overlapping manual refresh for `refreshAll`.
    - Create `StatisticsPanel.svelte` with the six values, the last-refresh time, a stale marker and error message on failure (last values kept, retry at the next interval), and the note that live values reset when the API_Server restarts. Call `stop()` on destroy.
    - _Requirements: 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.10_

  - [ ] 6.3 Implement `ConfirmDialog` and the Users_Panel
    - Create `ConfirmDialog.svelte`: a focus trap, Escape to close, focus returned to the trigger, and no request on cancel.
    - Create `UsersPanel.svelte`:
      - search field and list, with loading, empty and error states
      - create form that clears the password after the request finishes
      - disable and revoke-sessions behind the dialog, enable direct
      - actions for an account disabled while its request is in flight
      - inline `forbidden-target` error
      - after a successful create, enable, disable or revoke-sessions, call the `refreshAll` callback supplied by `AdminDashboard`. A failed action calls no refresh.
    - _Requirements: 5.7, 5.8, 6.14, 6.15, 6.16, 6.17, 8.10, 8.13_

  - [ ] 6.4 Implement the Reports_Panel and `AdminDashboard`
    - Create `ReportsPanel.svelte`: reporter, reported user, reason, match id and timestamp for each report. Provide a "Disable reported tester" action behind the dialog, only for Tester targets that are not yet disabled. Show the status. Include loading, empty and error states, and no other report workflow. After a confirmed and successful disable, call `refreshAll`.
    - Create `AdminDashboard.svelte`: `BrandHeader`, the three panels, sign-out through `signOut`, and the stop-and-show behavior on `unauthorized` or `forbidden`. It owns one `refreshAll()` that reloads the Users list (with the current `q`), the Reports list and the statistics (through the non-overlapping manual refresh). Use no camera, microphone, tracking or socket. Make it mobile-usable, with reduced-motion support, semantic markup and labeled controls. Write nothing sensitive to the console. Mount it at `/admin` in `App.svelte`.
    - _Requirements: 6.17, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 8.7, 8.8, 8.9, 8.10, 8.11, 8.12, 8.13_

  - [ ] 6.5 Write Web_App tests, including the polling property test
    - **Property 3: Statistics polling never overlaps and never applies aborted results**
    - **Validates: Requirements 4.4, 4.5, 4.6, 4.7, 4.10**
    - Property 3 uses fast-check with fake timers and a fake fetcher over generated event sequences (tick, hide, show, manual refresh, response, failure, stop). Tag it `Feature: m4-2-admin-dashboard, Property 3`.
    - Table-driven `view` and `entry` tests for the redirect of an Administrator to `/admin` and for the "Not authorized" state with no Admin_API call.
    - `statsPolling` example tests with fake timers: the 10 s interval, stop on hidden, immediate fetch on visible, stale marking on failure, `AbortSignal` abort on hide and on `stop()`, no overlapping request, and a late response ignored.
    - Panel render tests: loading, empty and error states, the dialog cancel and confirm paths with focus assertions, the inline `forbidden-target` error without session end or timer stop, reduced motion.
    - `refreshAll` tests: after each successful create, enable, disable, revoke-sessions and disable-from-report, the Users, Reports and statistics requests are repeated once. A failed action repeats none.
    - _Requirements: 4.4, 4.5, 4.6, 4.7, 4.10, 6.14, 6.17, 7.7, 8.4, 8.6, 8.11, 8.13, 10.6_

- [ ] 7. Documentation and manual verification
  - Create `docs/m4-2-manual-verification.md`, following `docs/m4-1-manual-verification.md`. It covers one Administrator and two Testers on two browsers: sign-in and redirect, live statistics, search, disable and enable, and disabling from a report. It also covers a disabled Tester's socket closing and `/api/auth/admin/*` returning 404 for the Administrator. Results are recorded as manual and separate from automated results, with no invented outcomes.
  - Document the `create-admin` command in `README.md` next to the existing Operator_Script commands.
  - _Requirements: 1.2, 10.8_

- [ ] 8. Final checkpoint - Full verification suite
  - Run these sequentially, one after another and never in parallel, because they share the temporary database and ports: `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm test:e2e`. The repo has no lint script, so no lint step runs.
  - Fix any failure at its cause. Report each result honestly. If `test:e2e` cannot run (for example a missing browser), record it as not run with the reason. Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 10.7_

## Notes

- Tasks marked with `*` are optional. In this plan the test sub-tasks are not marked optional, because the requirements (10.4–10.6) require test coverage.
- Only Properties 1 to 3 are property-based (fast-check, at least 100 iterations, tagged `Feature: m4-2-admin-dashboard, Property N`). Tests involving password hashing, account creation or HTTP are table-driven or integration tests.
- No dependency, migration, Operator_Script change beyond `create-admin`, or signaling, WebRTC or AR change is part of this plan.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.3", "2.1"] },
    { "id": 1, "tasks": ["1.2", "1.4", "2.2"] },
    { "id": 2, "tasks": ["3"] },
    { "id": 3, "tasks": ["4.1", "4.2"] },
    { "id": 4, "tasks": ["4.3"] },
    { "id": 5, "tasks": ["4.4", "4.5"] },
    { "id": 6, "tasks": ["5"] },
    { "id": 7, "tasks": ["6.1"] },
    { "id": 8, "tasks": ["6.2", "6.3"] },
    { "id": 9, "tasks": ["6.4"] },
    { "id": 10, "tasks": ["6.5", "7"] },
    { "id": 11, "tasks": ["8"] }
  ]
}
```
