# Requirements Document

## Introduction

M4.2 is the second slice of M4 (closed beta readiness, `docs/PRD.md`). It adds a minimal Admin_Dashboard so that an Administrator can see the state of the restricted tester cohort, manage Tester accounts and act on Reports without shell access. PRD P2 describes an admin dashboard as report queue, bans and feature flags. M4.2 delivers only the part the closed beta needs: statistics, Tester management and a Report list. Feature flags are not included.

Today these tasks are done with the Operator_Script (`pnpm --filter @josschat/api testers ...`). The dashboard reuses the same account operations. It adds no new account concepts.

What the code does today, and the gaps found:

- **Role field.** `user.role` exists (`schema.ts`, Better Auth admin plugin). Every Tester gets `user` (`TESTER_ROLE`). No account has an administrator role. The plugin is configured with `adminRoles: ['operator-cli-only']` (`UNASSIGNED_ADMIN_ROLE`), and the Operator_Script has no command that creates an administrator. The column is nullable text without a constraint, so a new role value needs no migration.
- **Better Auth admin endpoints.** All plugin endpoints are in `disabledPaths`, and `routes.ts` answers every spelling of `/api/auth/admin/*` with 404 before Better Auth runs. These stay as they are. The dashboard uses dedicated `/api/admin/*` routes.
- **Session shape.** `SessionInfo` (`session.ts`) carries `userId`, `email` and `expiresAt`, not the role. `GET /api/me` returns no role. Better Auth's `getSession` result includes `user.role` because of the admin plugin.
- **Account operations.** `createTesterAccounts` (`testerAccounts.ts`) exposes `create`, `disable`, `enable` and `revokeSessions`, all keyed by email, with fixed error messages. `disable`, `enable` and `revokeSessions` do not check the role of the target, so they would act on an administrator. `create` always assigns `user`.
- **Account state.** `isAccountEnabled(db, userId, now)` (`users/service.ts`) reads `banned` and `banExpires` from the database on every call. Moderation routes, the WebSocket session re-check and the attestation route already use it. The admin plugin blocks new sessions for a banned account.
- **Reports.** Reports are stored in the `report` table (`reporterId`, `reportedId`, `matchId`, `reason`, `createdAt`). `listReports` (`moderation/repository.ts`) returns newest first with emails, `matchId` and `reason`, limit 1 to 1000, default 50. It returns neither the report id nor the user ids. The table has no status column and no index on `created_at`.
- **Live counts.** No statistics function exists. `Matchmaker.queuedTesters()` returns the searching entries and `Matchmaker.activeMatches()` returns the active matches (including matches with a Tester in Reconnect_Grace). `ConnectionRegistry` exposes `size` and `current(testerId)` but cannot list its Tester ids. Registry, queue and matches are in memory, so the live counts reset when the API_Server restarts.
- **Matchmaking eligibility.** `getEligibility` (`users/service.ts`) checks session expiry, account enabled and current attestation. It does not check the role. The `/ws` upgrade accepts any valid session. An administrator with a valid session could therefore join the Tester_Queue today.
- **Web app.** `view.ts` maps `/`, `/playground` and `/login` to views, and anything else to Home. `Login.svelte` calls `window.location.assign('/')` after sign-in. `resolveAuthEntry` mounts Home for any signed-in account. `authClient.ts` already provides `signIn`, `signOut` and `getMe`. `BrandHeader.svelte` is the only shared component, and `shared/styles/` holds the tokens. There is no table, dialog or form component.
- **Operator_Script limit.** `create` and the account commands are CLI-only and unauthenticated by design (shell access is the credential). Nothing in the CLI sets `role`.

Decisions on the design questions raised by these gaps are recorded under "Resolved decisions". No database migration and no new dependency is expected. If the design finds one is necessary, it must be raised with the user before implementation.

## Glossary

- **API_Server**: The Hono on Node.js process started from `apps/api/src/index.ts`.
- **Web_App**: The `apps/web` Svelte 5 + Vite application.
- **Tester**: A user account whose `role` is exactly `user`. An account with a null, unknown or `admin` role is not a Tester.
- **Administrator**: A user account whose `role` is `admin`. Administrators are provisioned only through the Operator_Script.
- **Operator**: A person with shell access to the API_Server host.
- **Operator_Script**: The existing `pnpm --filter @josschat/api testers` command (`operatorCli.ts`).
- **Admin_Dashboard**: The Web_App view at `/admin` with the Statistics_Panel, the Users_Panel and the Reports_Panel.
- **Admin_API**: The dedicated HTTP routes under `/api/admin/*` that serve the Admin_Dashboard.
- **Admin_Guard**: The server-side check that runs before every Admin_API handler.
- **Disabled_Account**: An account with `banned` set and a `banExpires` that is null or in the future, as evaluated by `isAccountEnabled`.
- **Online_Tester**: A Tester that has a current Signaling_Socket in the Connection_Registry.
- **Searching_Tester**: A Tester that has an entry in the Matchmaker queue.
- **Active_Match**: An entry of `Matchmaker.activeMatches()`.
- **Statistics_Panel**: The Admin_Dashboard section that shows the Dashboard_Statistics.
- **Dashboard_Statistics**: Total Testers, Online_Testers, Searching_Testers, Active_Matches, Disabled_Account Testers and total Reports.
- **Users_Panel**: The Admin_Dashboard section that lists Tester accounts and offers account actions.
- **Reports_Panel**: The Admin_Dashboard section that lists Reports.
- **Report**: A row of the `report` table.
- **Confirmation_Dialog**: A modal step in the Web_App that names the action and the target account and requires an explicit confirm before the request is sent.
- **Connection_Registry**: The `ConnectionRegistry` of the signaling module.
- **Matchmaker**: The in-memory `Matchmaker` of the matchmaking module.
- **Operator_Account_Operations**: The functions of `testerAccounts.ts` (`create`, `disable`, `enable`, `revokeSessions`).

## Requirements

### Requirement 1: Administrator role and provisioning

**User Story:** As an Operator, I want to create Administrator accounts only through the Operator_Script, so that no network path can grant administrator rights.

#### Acceptance Criteria

1. THE API_Server SHALL provision exactly two account roles: `user` for a Tester and `admin` for an Administrator.
2. THE Operator_Script SHALL provide a `create-admin <email>` command that creates an account with role `admin` and reads the password through the same hidden prompt or standard input as the `create` command.
3. WHEN the `create-admin` command runs, THE Operator_Script SHALL apply the same email normalization and password rules as the `create` command (12 to 128 characters, no control characters).
4. IF an account with the given email already exists, THEN THE `create-admin` command SHALL exit with code 1 and the fixed message of the `already-exists` error without changing the account.
5. THE Operator_Script SHALL keep the `create` command creating accounts with role `user` only.
6. THE API_Server SHALL provide no HTTP route that creates an account with role `admin` or changes the role of an account, and SHALL ignore a `role` field in any Admin_API request body.
7. THE API_Server SHALL keep answering every spelling of `/api/auth/admin/*` with status 404 for every method, with or without a session, including a session of an Administrator.
8. THE `create-admin` command SHALL print no password, and the stored password SHALL be hashed by Better Auth.
9. THE Operator_Script `disable`, `enable` and `revoke-sessions` commands SHALL keep working for accounts of both roles, so that an Operator can disable an Administrator.
10. THE API_Server SHALL authorize the Admin_API through the Admin_Guard at application level and SHALL keep the Better Auth `adminRoles` setting free of the `admin` role, so that no Better Auth plugin administrator privilege is granted to an Administrator.
11. THE `create-admin` command SHALL hash the password with Better Auth's own password hasher and SHALL create the user row and its credential account row in one database transaction, so that a failure leaves no user row, and the created Administrator SHALL be able to sign in through the existing login flow.

### Requirement 2: Server-side authorization of the Admin_API

**User Story:** As an Operator, I want every admin endpoint to check the caller on the server, so that no client state can grant access.

#### Acceptance Criteria

1. THE Admin_Guard SHALL run before every handler under `/api/admin/*`, after the existing `/api` Origin guard.
2. IF a request to `/api/admin/*` carries no valid session, THEN THE Admin_API SHALL answer 401 with `{ "error": "unauthorized" }`.
3. IF the session belongs to an account whose role is not exactly `admin`, THEN THE Admin_API SHALL answer 403 with `{ "error": "forbidden" }` and SHALL perform no action.
4. IF the session belongs to a Disabled_Account, THEN THE Admin_API SHALL answer 403 with `{ "error": "forbidden" }` and SHALL perform no action.
5. THE Admin_Guard SHALL read the role and the disabled state from the database on every request, so that a role or ban change takes effect without a new sign-in.
6. THE Admin_API SHALL send `Cache-Control: no-store` on every response.
7. WHEN an Administrator account is disabled by the Operator_Script, THE Admin_API SHALL refuse that Administrator's next request with 401 `{ "error": "unauthorized" }` if the session has been revoked, and with 403 `{ "error": "forbidden" }` if a valid session still exists.
8. THE Admin_API SHALL answer an unknown path under `/api/admin/*` with 404 `{ "error": "not-found" }` only after the Admin_Guard has run.

### Requirement 3: Only Testers take part in signaling and matchmaking

**User Story:** As a Tester, I want to be paired only with other Testers, so that an Administrator never appears as a random partner.

#### Acceptance Criteria

1. IF the session of a `/ws` upgrade request belongs to an account whose role is not exactly `user` (including null, unknown and `admin`), THEN THE API_Server SHALL refuse the upgrade with status 403 and SHALL NOT register a Signaling_Socket.
2. THE API_Server SHALL read the role from the database on every `/ws` upgrade and every `join`, not from the session.
3. IF an account whose role is not exactly `user` sends a `join` message on a Signaling_Socket, THEN THE API_Server SHALL answer with the `not-eligible` error and SHALL NOT add the account to the Matchmaker queue.
4. THE API_Server SHALL leave the matchmaking, signaling, WebRTC and AR behavior for accounts with role `user` unchanged.
5. THE Dashboard_Statistics SHALL count Online_Testers only for accounts whose role is exactly `user`.

### Requirement 4: Dashboard statistics

**User Story:** As an Administrator, I want a current overview of the cohort, so that I can see how the closed beta is being used.

#### Acceptance Criteria

1. WHEN an Administrator requests `GET /api/admin/stats`, THE Admin_API SHALL return the total number of Testers, Online_Testers, Searching_Testers, Active_Matches, Testers that are Disabled_Accounts and Reports.
2. THE Admin_API SHALL derive total Testers, disabled Testers and total Reports from the database, and Online_Testers, Searching_Testers and Active_Matches from the Connection_Registry and the Matchmaker in the running process.
3. THE Admin_API SHALL return all six values from one request, as non-negative integers, and no other account or match data.
4. WHILE the Admin_Dashboard is visible, THE Statistics_Panel SHALL request fresh statistics every 10 seconds.
5. WHEN the browser tab becomes hidden, THE Statistics_Panel SHALL stop the periodic requests, and WHEN the tab becomes visible, THE Statistics_Panel SHALL request statistics immediately and resume the 10-second interval.
6. WHEN the Admin_Dashboard is closed or the tab becomes hidden, THE Statistics_Panel SHALL cancel the timer and abort any request in flight with an AbortController.
7. IF a statistics request fails, THEN THE Statistics_Panel SHALL keep the last values, mark them as stale and show an error message, and SHALL retry at the next interval.
8. THE Statistics_Panel SHALL show the time of the last successful refresh.
9. THE Statistics_Panel SHALL state that the live values (online, searching, active matches) reflect the running API_Server process and reset when it restarts.
10. THE Statistics_Panel SHALL NOT start a new statistics request while one is in flight.


### Requirement 5: User list and search

**User Story:** As an Administrator, I want to find Tester accounts and see their state, so that I can decide whom to manage.

#### Acceptance Criteria

1. WHEN an Administrator requests `GET /api/admin/users`, THE Admin_API SHALL return Tester accounts only, newest first, each with `id`, `email`, `createdAt`, `status` (`enabled` or `disabled`), `online` (boolean) and `attestation` (`current` boolean).
2. THE Admin_API SHALL exclude accounts whose role is not exactly `user` from every users response.
3. WHERE the query parameter `q` is present, THE Admin_API SHALL return only Testers whose email contains `q` as a case-insensitive substring, and SHALL treat `%`, `_` and `\` in `q` as literal characters.
4. THE Admin_API SHALL accept `q` of at most 100 characters and `limit` as an integer from 1 to 200 (default 50), and SHALL answer 400 `{ "error": "invalid-request" }` for any other value.
5. THE Admin_API SHALL read `status` with the semantics of `isAccountEnabled` and `attestation.current` with the semantics of `getAttestationStatus`.
6. THE Admin_API SHALL return no password hash, session token, session data or Better Auth account data.
7. THE Users_Panel SHALL show a search field, the list, and a distinct empty state, loading state and error state.
8. WHEN the Administrator submits a search, THE Users_Panel SHALL request the list with `q` and replace the displayed rows with the result.

### Requirement 6: Tester account actions

**User Story:** As an Administrator, I want to create, enable and disable Testers and revoke their sessions, so that I can run the closed beta cohort.

#### Acceptance Criteria

1. WHEN an Administrator sends `POST /api/admin/users` with an email and a password, THE Admin_API SHALL create a Tester through the Operator_Account_Operations `create` and answer 201 with the new account's `id` and `email`.
2. THE Admin_API SHALL validate the create body with a Zod schema, accept at most 1 024 bytes, and answer 400 `{ "error": "invalid-request" }` for an invalid or oversize body.
3. IF the email or the password violates the rules of `testerAccounts.ts`, THEN THE Admin_API SHALL answer 400 with the fixed error code of the violated rule.
4. IF an account with the email already exists, THEN THE Admin_API SHALL answer 409 `{ "error": "already-exists" }`.
5. THE Admin_API SHALL return and log no password, and SHALL create every account through the Admin_API with role `user`.
6. WHEN an Administrator sends `POST /api/admin/users/:userId/disable`, THE Admin_API SHALL resolve the user id to the account email on the server, ban the Tester and delete all of its sessions through the Operator_Account_Operations `disable`, and answer with the number of revoked sessions. The `enable` and `revoke-sessions` routes SHALL resolve the email the same way.
7. WHEN an Administrator sends `POST /api/admin/users/:userId/enable`, THE Admin_API SHALL clear the ban through the Operator_Account_Operations `enable`.
8. WHEN an Administrator sends `POST /api/admin/users/:userId/revoke-sessions`, THE Admin_API SHALL delete all sessions of the Tester through the Operator_Account_Operations `revokeSessions` without disabling the account, and answer with the number of revoked sessions.
9. IF `:userId` names no account, THEN THE Admin_API SHALL answer 404 `{ "error": "not-found" }`.
10. IF `:userId` names an account whose role is not exactly `user` (including null, unknown and `admin`), THEN THE Admin_API SHALL answer 403 `{ "error": "forbidden-target" }` and SHALL NOT change the account or its sessions.
11. THE Admin_API SHALL address accounts by `userId` in paths and SHALL NOT put an email address in a URL.
12. THE Admin_API SHALL treat a repeated `disable`, `enable` or `revoke-sessions` request for the same Tester as idempotent success, and WHEN `disable` or `revoke-sessions` is repeated, THE Admin_API SHALL still delete any sessions created since the previous request.
13. WHEN a Tester is disabled, THE Admin_API SHALL leave the existing signaling session re-check to close that Tester's Signaling_Socket, and SHALL NOT change signaling, Matchmaker or WebRTC code.
14. THE Users_Panel SHALL open a Confirmation_Dialog before it sends a disable or revoke-sessions request, and SHALL send no request when the Administrator cancels.
15. THE Users_Panel SHALL provide a create form with email and password fields, SHALL clear the password field after the request finishes, and SHALL show the server's error for a failed request.
16. WHILE a request for an account is in flight, THE Users_Panel SHALL disable the actions for that account, so that the same action cannot be sent twice.
17. WHEN create, enable, disable or revoke-sessions succeeds, THE Admin_Dashboard SHALL refresh the Users_Panel list, the Reports_Panel list and the Dashboard_Statistics, and a failed action SHALL trigger no refresh.

### Requirement 7: Report list and disabling from a report

**User Story:** As an Administrator, I want to read Reports and disable a reported Tester, so that I can respond to abuse during the closed beta.

#### Acceptance Criteria

1. WHEN an Administrator requests `GET /api/admin/reports`, THE Admin_API SHALL return Reports newest first, each with `id`, `createdAt`, `reporter` (`id`, `email`), `reported` (`id`, `email`, `role`, `status` as `enabled` or `disabled`), `matchId` and `reason`.
2. THE Admin_API SHALL accept `limit` as an integer from 1 to 1 000 (default 50) with the bounds of `listReports`, and SHALL answer 400 `{ "error": "invalid-request" }` for any other value.
3. THE Admin_API SHALL return Report metadata only, with no media, no IP address and no data about other matches.
4. WHEN the report list is empty, THE Reports_Panel SHALL show an empty state, and WHILE the list loads or after a failure, THE Reports_Panel SHALL show a loading state or an error state.
5. THE Reports_Panel SHALL show for each Report the reporter, the reported user, the reason, the match ID and the timestamp.
6. THE Reports_Panel SHALL offer a "Disable reported tester" action for each Report whose reported account is a Tester, and SHALL show the reported Tester's current status.
7. WHEN the Administrator confirms the Confirmation_Dialog for the action, THE Reports_Panel SHALL send `POST /api/admin/users/:userId/disable` for the reported user, which applies the rules of Requirement 6, and on success THE Admin_Dashboard SHALL refresh as in Requirement 6.17.
8. WHERE the reported account is already disabled, THE Reports_Panel SHALL show the status "Disabled" and no active disable action.
9. IF the reported account is not a Tester, THEN THE Reports_Panel SHALL offer no disable action and THE Admin_API SHALL refuse the request as described in Requirement 6.
10. THE Reports_Panel SHALL provide no status, assignment, note, dismissal or appeal workflow for Reports.

### Requirement 8: Admin_Dashboard view and sign-in flow

**User Story:** As an Administrator, I want to sign in with the existing login page and land on the dashboard, so that I need no separate tool.

#### Acceptance Criteria

1. THE Web_App SHALL serve the Admin_Dashboard at the pathname `/admin` through the existing pathname-based view switch.
2. THE `GET /api/me` response SHALL include the account `role`, and THE Web_App SHALL read the role only from that response.
3. WHEN an Administrator signs in through the existing Login_View, THE Web_App SHALL navigate to `/admin`.
4. WHEN a signed-in Administrator opens `/` or `/login`, THE Web_App SHALL replace the address with `/admin` and SHALL NOT mount the Home view.
5. IF a visitor without a session opens `/admin`, THEN THE Web_App SHALL show the Login_View.
6. IF a signed-in Tester opens `/admin`, THEN THE Web_App SHALL show a "Not authorized" state with a link to `/`, and SHALL send no other Admin_API request.
7. IF an Admin_API request answers 401 or 403 with error `unauthorized` or `forbidden` while the Admin_Dashboard is open, THEN THE Admin_Dashboard SHALL stop its refresh timer and show the sign-in or "Not authorized" state.
8. THE Admin_Dashboard SHALL provide a sign-out control that uses the existing `signOut` client function.
9. THE Admin_Dashboard SHALL reuse `BrandHeader` and the existing style tokens, SHALL NOT use the camera, the microphone, the tracking engines or the Signaling_Socket, and SHALL be usable on a mobile viewport.
10. THE Admin_Dashboard SHALL use semantic table or list markup, labeled form controls, keyboard-operable actions and a Confirmation_Dialog that traps focus, closes on Escape and returns focus to the triggering control.
11. WHILE `prefers-reduced-motion` is set, THE Admin_Dashboard SHALL show no animated transitions.
12. THE Admin_Dashboard SHALL write no email, password or Report data to the console.
13. IF an Admin_API action request answers 403 with error `forbidden-target`, THEN THE Admin_Dashboard SHALL show an inline error for that action, SHALL keep its refresh timer running and SHALL keep the Administrator session open.

### Requirement 9: Abuse limits, logging and privacy

**User Story:** As an Operator, I want admin actions limited and traceable without personal data in logs, so that the dashboard does not weaken the privacy rules.

#### Acceptance Criteria

1. THE Admin_API SHALL limit mutating requests (`POST`) to a fixed window of 30 requests per minute per Administrator and answer 429 `{ "error": "rate-limited" }` when the limit is exceeded.
2. WHEN a mutating Admin_API request succeeds, THE API_Server SHALL log one event with the action name, the Administrator's user id and the target user id.
3. THE API_Server SHALL NOT log an email address, a password, a Report reason or a request body for any Admin_API request.
4. THE Admin_API SHALL answer unexpected failures with 500 `{ "error": "internal" }` through the existing error handler and SHALL NOT return library messages or stack traces.
5. THE Admin_API SHALL return only the fields named in Requirements 4 to 7.

### Requirement 10: Reuse, scope and verification

**User Story:** As a maintainer, I want the dashboard built on the existing modules with automated and manual checks, so that it adds little new surface.

#### Acceptance Criteria

1. THE Admin_API SHALL reuse the Operator_Account_Operations, the moderation repository's `listReports` (extended additively, with unchanged Operator_Script output), `isAccountEnabled`, `getAttestationStatus`, the Connection_Registry and the Matchmaker, and SHALL add no second implementation of account disabling, session revocation or report storage.
2. THE implementation SHALL add no dependency and no database migration. IF the design finds one necessary, THEN it SHALL be raised with the user before implementation.
3. THE implementation SHALL extend the Connection_Registry only with a read-only accessor that lists the Tester ids of current connections, if the design needs it for the Online_Tester count.
4. THE Test_Suite SHALL cover, for every Admin_API route, the 401, 403 (non-admin), 403 (disabled administrator) and success cases.
5. THE Test_Suite SHALL cover refusal of `/ws` upgrades and `join` for null, unknown and `admin` roles, `forbidden-target` for non-Tester targets on every action, repeated actions and session revocation after repeat, the `create-admin` command, the unchanged 404 on `/api/auth/admin/*` for an Administrator session, `q` wildcard escaping, and the exclusion of Administrators from the user list and the statistics.
6. THE Web_App tests SHALL cover the redirect of an Administrator to `/admin`, the "Not authorized" state, the inline `forbidden-target` error without session end, the Confirmation_Dialog cancel and confirm paths, and the stop and resume of the 10-second refresh.
7. THE final verification SHALL run `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm test:e2e` sequentially.
8. THE specification's manual verification section in the design SHALL describe a run with one Administrator and two Testers on two browsers, and results SHALL be recorded as manual and separate from automated results.

## Resolved decisions

1. **Admin authorization.** Authorization is application-level through the Admin_Guard. Better Auth `adminRoles` stays unaware of `admin` (Requirement 1.10). Design-phase verification item: confirm that the installed Better Auth version lets the Operator_Script store the role `admin` without adding it to the plugin's `roles` map.
2. **Account operations by id.** The Admin_API resolves user ids to emails on the server and reuses the Operator_Account_Operations (Requirement 6.6). The Operator_Script keeps managing accounts of both roles (Requirement 1.9).
3. **Initial passwords.** The Administrator types the initial password in the create form (Requirement 6.15).
4. **Administrator on `/ws`.** The upgrade is refused for every non-`user` role, and the matchmaking eligibility check also reads the role from the database as defense in depth (Requirement 3).
5. **Disabled Testers in an Active_Match.** The existing session re-check and disconnect grace apply unchanged (Requirement 6.13).
6. **Rate limit.** 30 mutating requests per minute per Administrator (Requirement 9.1).
7. **Migration and dependencies.** None (Requirement 10.2). The Report list orders by `created_at` without an index, which is acceptable at closed-beta volume.

## Out of scope

- Public registration, account deletion, role management UI, and any endpoint that sets a role.
- Analytics charts, historical statistics, persisted metrics and export.
- Block management in the dashboard. Block removal stays an Operator_Script command (`remove-block`).
- Complex moderation workflows: Report status, assignment, notes, dismissal, appeals, bulk actions, audit-log tables and notifications.
- Feature flags (part of PRD P2 "Admin dashboard", not part of M4.2).
- Push updates by WebSocket or server-sent events. The dashboard polls.
- Payments, Free/Plus and public matchmaking.
- Changes to AR, WebRTC, signaling or matchmaking behavior beyond the role restriction in Requirement 3.
- Hosting, static file serving in production and deployment configuration.
- The three M4.1 code-review findings, which remain separate pre-deployment follow-ups: the stale-lock takeover race, restore source validation and raw migration error messages.
- The deferred M4.1 audit items (for example D-12, `session.user_agent`).
