# M4.2 manual verification: Admin dashboard procedure and results record

This document holds the manual procedure for the M4.2 Admin dashboard and its results record. It uses one Administrator and two Testers on two browsers. The `create-admin` command is described in the README section "Tester accounts and moderation (operator script)".

## Status

**Not run.** No step below has been run by a person yet. Every row in the results record is "not verified". This document contains no measurements and claims no behavior beyond what the automated tests cover.

Rules for this record:

- Automated results (Vitest in `apps/api` and `apps/web`, Playwright) are recorded in the spec and are never entered in the results table below.
- A row changes from "not verified" to "pass" or "fail" only after a person ran the step on the stated host.
- Record host (operating system), browsers and versions, Node.js version, date, step, result and notes. Never paste `.env` values, passwords, tester emails, session cookies or database contents.
- When a step cannot be run, leave it "not verified" and say why in the notes.

## Setup

Use a throwaway database and throwaway addresses, never real tester data.

1. `pnpm install`, then create a local `.env` from `.env.example` (`NODE_ENV=development`). Set `JOSSCHAT_DATABASE_FILE` to a new file name such as `m4-2-check.db`.
2. `pnpm --filter @josschat/api db:migrate --init`.
3. Create the accounts (each command asks for the password):
   - `pnpm --filter @josschat/api testers create-admin <admin-email>`
   - `pnpm --filter @josschat/api testers create <tester-a-email>`
   - `pnpm --filter @josschat/api testers create <tester-b-email>`
4. `pnpm dev`. Open <http://localhost:5173/>.
5. Browser 1: the Administrator. Browser 2: a different browser (or profile) that holds Tester A and, in a private window, Tester B. Two Testers need two separate sessions. Use fake or mocked camera input if no camera is available, and note that in the results.
6. Tester A and Tester B each confirm the adult self-attestation on first use.

## Steps

### 1. Sign-in and redirect

1. Browser 1: open `/`. Expected: the sign-in view is shown, no dashboard.
2. Browser 1: open `/admin` without a session. Expected: the sign-in view.
3. Sign in as the Administrator. Expected: the address becomes `/admin` and the dashboard shows the Statistics, Users and Reports panels.
4. Open `/` and `/login`. Expected: the address is replaced with `/admin` and the Home view does not appear.
5. Browser 2: sign in as Tester A and open `/admin`. Expected: a "Not authorized" state with a link to `/`. In the browser's network panel, confirm no `/api/admin/*` request was sent after `/api/me`.
6. Sign out of the Administrator with the sign-out control. Expected: the session ends and `/admin` shows the sign-in view.
7. Sign in as the Administrator again for the next steps.

### 2. Live statistics

1. Note the six values and the "last refresh" time. Expected: total Testers 2, Online 0, Searching 0, Active matches 0, Disabled 0, Reports 0 (if the database is fresh). The note that live values reset when the API restarts is visible.
2. Browser 2: Tester A and Tester B each open `/chat`. Wait up to 10 seconds. Expected: Online becomes 2.
3. Both Testers start a search and are matched. Expected within about 10 seconds: Searching goes up and back down, and Active matches becomes 1.
4. Switch the Administrator tab to another tab for more than 20 seconds, then return. Expected: the statistics refresh immediately on return. In the network panel, confirm no `/api/admin/stats` requests occurred while the tab was hidden.
5. Stop the API (Ctrl+C) while the dashboard is open. Expected: the values are kept, marked stale, and an error message shows. Start the API again. Expected: the next refresh clears the stale marker.
6. Confirm the Administrator is not counted as a Tester in total or online.

### 3. Search

1. In the Users panel, confirm both Testers are listed with status, online state and attestation, and the Administrator is not listed.
2. Search for part of Tester A's email. Expected: only Tester A.
3. Search for `%` and for `_`. Expected: no rows (treated as literal characters), not all rows.
4. Search for a string that matches nothing. Expected: the empty state.
5. Clear the search. Expected: both Testers again.

### 4. Create, disable and enable

1. Create a third Tester in the create form. Expected: it appears in the list and total Testers rises by 1. The password field is cleared afterwards.
2. Create the same email again. Expected: an inline "already exists" error.
3. Click Disable for Tester B. Expected: a confirmation dialog names the action and the account. Press Escape. Expected: the dialog closes, focus returns to the Disable button, nothing changed.
4. Click Disable again and confirm. Expected: Tester B is shown as disabled, the Disabled count rises by 1, and the lists refresh.
5. Browser 2: with Tester B's page still open, reload it. Expected: Tester B is signed out and cannot sign in again.
6. Click Enable for Tester B. Expected: status returns to enabled with no confirmation dialog. Tester B can sign in again.
7. Click Revoke sessions for Tester A (confirm). Expected: Tester A is signed out on the next request, and Tester A's status stays enabled.

### 5. Disabling from a report

1. Browser 2: Tester A and Tester B are in a match. Tester A reports Tester B with a short reason.
2. Browser 1: the Reports panel shows the report with reporter, reported user, reason, match ID and time. Expected: the reported Tester's status is shown and a "Disable reported user" action exists. If the list does not show it yet, reload the dashboard.
3. Click the action and confirm. Expected: the reported Tester shows "Disabled", the action is gone for that row, and the Users panel and statistics refresh.
4. Confirm there are no status, note, dismissal or assignment controls on reports.

### 6. A disabled Tester's socket closes

1. Browser 2: Tester B is signed in and connected on `/chat` (Online counted in the statistics). Open the browser developer tools network panel, WS filter, on the `/ws` connection.
2. Browser 1: disable Tester B (Users panel).
3. Expected in Browser 2: the `/ws` connection closes. Note the close code and reason shown by the browser if visible (the code expects 4001 `unauthorized`), and how long it took. Tester B's chat shows the signed-out or disconnected state.
4. Expected in Browser 1: after the next refresh Online drops by 1.
5. If Tester B was in an active match, note what the partner sees. This behavior is unchanged from before M4.2 (existing disconnect grace).

### 7. `/api/auth/admin/*` returns 404 for the Administrator

With the Administrator signed in in Browser 1, open the developer tools console on the same origin (<http://localhost:5173/>) and run each request. The requests send the session cookie. Do not paste response bodies into this record.

```js
for (const [method, path] of [
  ['GET', '/api/auth/admin/list-users'],
  ['GET', '/api/auth/admin/list-users/'],
  ['GET', '/api/auth/Admin/list-users'],
  ['POST', '/api/auth/admin/create-user'],
  ['POST', '/api/auth/admin/set-role'],
  ['POST', '/api/auth/admin/impersonate-user'],
]) {
  const r = await fetch(path, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
  console.log(method, path, r.status);
}
```

Expected: every line prints 404. Repeat once with no session (signed out) and once as Tester A. Expected: 404 as well.

Also confirm that an Administrator cannot use the chat: signed in as the Administrator, open `/chat`. Expected: the Administrator is not matched and the app shows a not-eligible or connection-refused state. Note what it shows.

## Results record

Separate from automated results. All rows are "not verified" until a person fills them in.

| Step | Host (OS), browsers, Node.js | Date | Result | Notes |
|---|---|---|---|---|
| 1. Sign-in and redirect to `/admin` | | | not verified | |
| 1. `/` and `/login` redirect for the Administrator | | | not verified | |
| 1. Tester sees "Not authorized" with no Admin API request | | | not verified | |
| 1. Sign-out | | | not verified | |
| 2. Statistics initial values | | | not verified | |
| 2. Online and active matches update within the interval | | | not verified | |
| 2. Hidden tab stops requests, visible tab refreshes at once | | | not verified | |
| 2. API stopped: values kept, stale marker, recovery | | | not verified | |
| 2. Administrator not counted as a Tester | | | not verified | |
| 3. Search matches by email substring | | | not verified | |
| 3. `%` and `_` treated literally | | | not verified | |
| 3. Empty state | | | not verified | |
| 4. Create Tester and duplicate error | | | not verified | |
| 4. Disable dialog cancel (Escape, focus returns) | | | not verified | |
| 4. Disable confirmed, Tester signed out | | | not verified | |
| 4. Enable without dialog, Tester can sign in | | | not verified | |
| 4. Revoke sessions keeps account enabled | | | not verified | |
| 5. Report appears with reporter, reported, reason, match ID, time | | | not verified | |
| 5. Disable from a report | | | not verified | |
| 6. Disabled Tester's `/ws` closes (code and delay noted) | | | not verified | |
| 7. `/api/auth/admin/*` is 404 for the Administrator | | | not verified | |
| 7. `/api/auth/admin/*` is 404 with no session and as a Tester | | | not verified | |
| 7. Administrator cannot use `/chat` | | | not verified | |

## Automated verification

Not recorded here. The final verification run (`pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm test:e2e`, sequentially) is reported separately in the spec task "Final checkpoint". This section stays empty until that run is recorded, and its results are never copied into the manual table above.
