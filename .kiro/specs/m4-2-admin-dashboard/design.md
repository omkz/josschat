# Design Document

## Overview

M4.2 adds a minimal Admin_Dashboard on top of the existing Tester-authentication stack. It reuses, without duplicating: `testerAccounts.ts` (`create`, `disable`, `enable`, `revokeSessions`), `moderation/repository.ts` (`listReports`, `findUserIdByEmail`), `users/service.ts` (`isAccountEnabled`, `getAttestationStatus`), the running `ConnectionRegistry` and `Matchmaker`, and the Operator_Script's command table pattern (`operatorCli.ts`).

New server surface: one module `apps/api/src/modules/admin/` (guard, routes, a small stats/list query layer) plus one new Operator_Script command (`create-admin`) and one read-only accessor on `ConnectionRegistry`. New client surface: one Web_App feature `apps/web/src/features/admin/` with three panels mounted at `/admin`.

No database migration and no new dependency. `user.role` is already nullable text; `admin` is simply a second value nobody writes except the CLI.

## Research: Better Auth admin-privilege verification (design-phase item from Resolved Decision 1)

Installed version: **better-auth 1.7.29** (`apps/api/node_modules/better-auth/package.json`).

**Question:** can the Admin_API authorize `admin`-role accounts at the application level, while (a) the Operator_Script keeps creating `admin` accounts through the internal adapter / `auth.api.createUser`, and (b) Better Auth's own admin plugin stays unaware that `admin` is a privileged role, so that `/api/auth/admin/*` (already 404'd by `routes.ts`) grants nothing extra and no Better Auth endpoint treats `admin` specially?

Findings, read directly from `node_modules/better-auth/dist/plugins/admin/`:

- `admin.mjs`: the plugin's own default is `adminRoles: options?.adminRoles ?? ["admin"]`. **If JossChat did not override `adminRoles`, assigning the role string `"admin"` would make Better Auth's admin plugin treat that user as privileged** (relevant everywhere `hasPermission` is checked, e.g. `impersonateUser`'s "is this user an admin" test at `routes.mjs:598-602`, which checks `targetUser.role` against `opts.adminRoles` directly — not through the endpoint's caller permission check).
- JossChat's `auth.ts` sets `adminRoles: [UNASSIGNED_ADMIN_ROLE]` where `UNASSIGNED_ADMIN_ROLE = 'operator-cli-only'`, and `roles: { [TESTER_ROLE]: userAc, [UNASSIGNED_ADMIN_ROLE]: adminAc }`. So today the string `'admin'` is **not** in `adminRoles` and **not** a key of `roles`.
- `has-permission.mjs`: `hasPermission` only returns true if `input.role` (split on `,`) has a key in `input.options.roles` (or the library's own `defaultRoles`) whose statement authorizes the requested permission, or if the user id is in `adminUserIds`. A role string that is not a key of `roles` resolves to `acRoles[role]` being `undefined`, so `authorize(...)` is never called and the check falls through to `return false`. A session whose `user.role === 'admin'` therefore **fails every `hasPermission` check** in the admin plugin, because `'admin'` is not a key of JossChat's `roles` map.
- `createUser` (`routes.mjs:140-210`): when called the way `testerAccounts.ts` calls it today — `auth.api.createUser({ body: {...} })` with **no request/headers**, so `session` is `null` — the endpoint's `getAuthoritativeSessionFromCtx` returns null, the `if (!session && (ctx.request || ctx.headers)) throw UNAUTHORIZED` guard is skipped (no request/headers were passed), and every `hasPermission` check is skipped too because they are all gated on `if (session) { ... }`. The role is taken from `ctx.body.role` and only checked against `opts.roles` for existence (`if (opts.roles && !opts.roles[role]) throw ... NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE`). **This means `role: 'admin'` would be rejected by `createUser` today** because `'admin'` is not a key of `opts.roles`. The Operator_Script must not go through `auth.api.createUser` for `create-admin`; it must use the same internal-adapter path `testerAccounts.ts` already uses for `disable`/`enable` (`ctx.$context.internalAdapter.updateUser` / the equivalent create path), which performs no role-existence check.
- `internal-adapter.mjs` `createUser`: calls `createWithHooks(data, "user", ...)`, which runs the **admin plugin's own `databaseHooks.user.create.before`** (seen in `admin.mjs`): `return { data: { role: options?.defaultRole ?? "user", ...user } }`. Because object spread puts `user` (the caller's data) **after** the default, an explicitly supplied `role: 'admin'` in the input overrides the default and is kept. So creating a user through the internal adapter with `role: 'admin'` in the input data works and is not stripped by this hook, confirming `create-admin` can set the role directly without going through `createUser`'s permission/role-existence gate.
- `api/index.mjs:169-171`: `disabledPaths` are enforced generically ("If request path is disabled, 404") inside Better Auth's own router, confirming the belt-and-suspenders design (JossChat's own `isAdminAuthPath` 404 in `routes.ts`, *plus* `disabledPaths` listing every admin endpoint, *plus* `adminRoles` never containing `'admin'`) is consistent and each layer is independently sufficient.

**Conclusion — verified, no change needed to `auth.ts`:**
1. Keep `adminRoles: [UNASSIGNED_ADMIN_ROLE]` exactly as it is. Do **not** add `'admin'` to it and do **not** add `'admin'` to the `roles` map. This is what makes a stored `role: 'admin'` carry zero Better Auth admin-plugin privilege (R1.10 is already satisfied by the existing code; no design change required there).
2. The Operator_Script's new `create-admin` command must **not** go through `auth.api.createUser`, because that endpoint would reject an unknown role (`YOU_ARE_NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE`) since `'admin'` is absent from `opts.roles`. It hashes with Better Auth's `ctx.password.hash` and writes the `user` and credential `account` rows in one Drizzle transaction (see "`create-admin`" below).
3. `/api/auth/admin/*` stays blocked for every session including an `admin`-role session — this was already true (`routes.ts` 404s on the raw path before Better Auth's router runs) and is independent of role, confirmed by reading `routes.ts` (Requirement 1.7, already covered by `auth.integration.test.ts`; extended here to assert it for an `admin` session too, see Testing Strategy).
4. All real authorization for `/api/admin/*` is therefore purely application-level (the new Admin_Guard reading `user.role === 'admin'` from the database), exactly as Resolved Decision 1 requires.

This resolves the one open design-phase verification item from `requirements.md`.

## Architecture

```mermaid
flowchart LR
  subgraph Web["apps/web/src/features/admin"]
    AV[AdminDashboard.svelte] --> SP[StatisticsPanel.svelte]
    AV --> UP[UsersPanel.svelte]
    AV --> RP[ReportsPanel.svelte]
    AV --> CD[ConfirmDialog.svelte - shared]
    AV --> AC[adminClient.ts]
  end
  AC -->|fetch /api/admin/*| Guard

  subgraph API["apps/api/src/modules/admin"]
    Guard[adminGuard.ts] --> Routes[routes.ts]
    Routes --> Queries[queries.ts]
  end
  Queries --> DB[(SQLite via Drizzle: user, report)]
  Queries --> Registry[ConnectionRegistry.testerIds]
  Queries --> MM[Matchmaker.queuedTesters/activeMatches]
  Routes --> TA[testerAccounts.ts: create/disable/enable/revokeSessions]
  Routes --> MOD[moderation/repository.ts: listReports, findUserIdByEmail]

  CLI[operatorCli.ts: create-admin] --> AuthInternal[auth.$context.internalAdapter]
```

`app.ts` mounts the admin module the same way it mounts users/moderation: only when both `auth` and `db` are present, and after the existing `/api/*` origin guard. The Admin_Guard is middleware scoped to `/api/admin/*`, mounted before `mountAdminRoutes`'s handlers (mirrors how `mountAuthRoutes` layers middleware before the Better Auth handler in `routes.ts`).

## Components and Interfaces

### `apps/api/src/modules/admin/adminGuard.ts`

```ts
export interface AdminGuardDependencies {
  readonly getSession: SessionLookup;          // existing auth/session.ts
  readonly db: AppDatabase;
  readonly clock?: Clock;                       // defaults to systemClock (users/service.ts)
}

/** Reads role + banned/banExpires fresh from `user` on every call (R2.5). */
export function getAdminContext(db: AppDatabase, userId: string, now: Date):
  { readonly role: string | null; readonly enabled: boolean };

/**
 * Hono middleware for `/api/admin/*`. Runs after the existing `/api` origin
 * guard (app.ts mounts it after `app.use('/api/*', originGuard(...))`).
 * - no session            -> 401 { error: 'unauthorized' }
 * - role !== 'admin'      -> 403 { error: 'forbidden' }
 * - disabled admin account -> 403 { error: 'forbidden' }
 * - else: sets `c.set('adminId', session.userId)` and calls next()
 * Always sends Cache-Control: no-store (R2.6), on every response including
 * the 401/403 short-circuits.
 */
export function adminGuard(deps: AdminGuardDependencies): MiddlewareHandler;
```

`isAccountEnabled` is reused as-is for the disabled-admin check (R2.4); the guard does not reimplement ban logic. 401 vs 403: the session lookup (`getSession`) already treats a revoked session as "no session", so *R2.7*'s two outcomes fall out naturally — `getSession` returns null after revocation (→401), while a still-valid session for a since-disabled account hits the `isAccountEnabled` check (→403).

### `apps/api/src/modules/admin/queries.ts`

Pure read functions over the database plus the in-process registry/matchmaker, with no HTTP concerns (same layering as `moderation/repository.ts` + `users/service.ts`).

```ts
export interface DashboardStats {
  readonly totalTesters: number;
  readonly onlineTesters: number;
  readonly searchingTesters: number;
  readonly activeMatches: number;
  readonly disabledTesters: number;
  readonly totalReports: number;
}

export interface StatsDependencies {
  readonly db: AppDatabase;
  readonly registry: Pick<ConnectionRegistry, 'testerIds'>; // new accessor, see below
  readonly matchmaker: Pick<Matchmaker, 'queuedTesters' | 'activeMatches'>;
  readonly now: () => Date;
}
export function computeStats(deps: StatsDependencies): DashboardStats;

export interface UserListRow {
  readonly id: string;
  readonly email: string;
  readonly createdAt: Date;
  readonly status: 'enabled' | 'disabled';
  readonly online: boolean;
  readonly attestation: { readonly current: boolean };
}
export interface ListTestersOptions { readonly q?: string; readonly limit?: number }
/** Role-filtered (role === 'user' only), newest first. Escapes %, _, \ in `q` for LIKE (R5.3). */
export function listTesters(db: AppDatabase, registry: Pick<ConnectionRegistry, 'isOnline'>, now: Date, options: ListTestersOptions): UserListRow[];

export interface ReportRow {
  readonly id: string;
  readonly createdAt: Date;
  readonly reporter: { readonly id: string; readonly email: string };
  readonly reported: { readonly id: string; readonly email: string; readonly role: string | null; readonly status: 'enabled' | 'disabled' };
  readonly matchId: string;
  readonly reason: string;
}
/** Maps the extended `listReports` result; no separate report query. */
export function listReportRows(db: AppDatabase, now: Date, limit?: number): ReportRow[];
```

`listReportRows` does not run its own report query. It calls `listReports` in `moderation/repository.ts`, which is extended additively: `ReportListing` gains `id`, `reporterId`, `reportedId`, `reportedRole`, `reportedBanned` and `reportedBanExpires`, selected from the same joins, ordering and limit bounds. The Operator_Script's `list-reports` formatter reads its existing named fields only, so its output does not change, and the existing CLI and repository tests must pass unchanged. `listReportRows` maps the extra fields to the `ReportRow` shape and derives `status` with the `isAccountEnabled` rule. `findUserIdByEmail` and the account mutation functions stay reused unchanged.

**New read-only `ConnectionRegistry` accessor** (R10.3), added to `registry.ts`:

```ts
export interface ConnectionRegistry {
  // ...existing members unchanged...
  /** Tester ids with a current socket. Read-only; no new state. */
  testerIds(): readonly string[];
  isOnline(testerId: string): boolean;
}
```

Implemented as `() => [...entries.keys()]` / `(id) => entries.has(id)` — no new state, no behavior change to `register`/`unregister`.

### `apps/api/src/modules/admin/routes.ts`

Mirrors the style of `moderation/routes.ts` (small `authorize`/`respond` helpers, Zod body schemas, fixed `Cache-Control: no-store`).

| Route | Method | Behavior |
|---|---|---|
| `/api/admin/stats` | GET | `computeStats(...)` |
| `/api/admin/users` | GET | `listTesters(...)`; validates `q` (≤100 chars) and `limit` (1–200, default 50) |
| `/api/admin/users` | POST | `{ email, password }` (Zod, ≤1024 bytes) → `testerAccounts.create` → 201 `{ id, email }` |
| `/api/admin/users/:userId/disable` | POST | resolve id→email, `testerAccounts.disable`, idempotent |
| `/api/admin/users/:userId/enable` | POST | resolve id→email, `testerAccounts.enable`, idempotent |
| `/api/admin/users/:userId/revoke-sessions` | POST | resolve id→email, `testerAccounts.revokeSessions`, idempotent |
| `/api/admin/reports` | GET | `listReportRows(...)`; validates `limit` (1–1000, default 50) |

`userId → email` resolution: a small helper queries `user` by id directly (Drizzle `select email, role from user where id = ?`), which also yields the role needed for the forbidden-target check (R6.10) and the not-found check (R6.9) in one query, before any `testerAccounts` call.

```ts
type TargetLookup = { kind: 'not-found' } | { kind: 'forbidden-target' } | { kind: 'ok'; email: string };
function resolveTesterTarget(db: AppDatabase, userId: string): TargetLookup;
```

Error-model mapping (R6.9, R6.10, consistent with the rest of the API's error envelopes):

```ts
function respondAction(c: Context, lookup: TargetLookup, run: (email: string) => Promise<{ revokedSessions?: number }>) {
  if (lookup.kind === 'not-found') return c.json({ error: 'not-found' }, 404);
  if (lookup.kind === 'forbidden-target') return c.json({ error: 'forbidden-target' }, 403);
  const result = await run(lookup.email);
  return c.json(result.revokedSessions === undefined ? { ok: true } : { revokedSessions: result.revokedSessions });
}
```

Idempotency (R6.12) requires no extra code: `testerAccounts.disable/enable/revokeSessions` already re-ban/re-clear/re-delete-sessions unconditionally and are naturally idempotent (verified by reading `testerAccounts.ts`: `disable` always calls `updateUser` + deletes whatever sessions currently exist, so a session created between two `disable` calls is still deleted by the second call).

Unknown path under `/api/admin/*` → `app.notFound` style local fallback *after* the guard has run (R2.8): a trailing `app.all('/api/admin/*', (c) => c.json({ error: 'not-found' }, 404))` registered after the specific routes inside `mountAdminRoutes`, so the guard (mounted on the same prefix) still runs first.

Rate limiting (R9.1): reuses `createFixedWindowLimiter` from `auth/signInLimiter.ts` (already generic, already has its own property tests) with `{ limit: 30, windowMs: 60_000 }`, keyed by `adminId` (set by the guard), applied only to `POST` under `/api/admin/*`. One limiter instance lives in `runtime.ts`'s composition, like `registry`/`matchmaker`.

Logging (R9.2, R9.3): one `logger.info('admin.action', { testerId: adminId, code: action })`-shaped call per successful mutating request, reusing the existing `Logger`/`LogFields` allowlist (`infrastructure/logger.ts` already drops any field not in its allowlist and already forbids free-form messages, so no email/password/reason can reach it structurally). Admin actions need their own small `code` values, e.g. `'admin-create'`, `'admin-disable'`, `'admin-enable'`, `'admin-revoke'`; the *target* user id is logged as `testerId` (an existing allowed field — reused, not a new PII channel) while the *admin's* id is logged via a second allowed field; `matchId`/`socketGeneration` are unused for these events. No `LogFields` schema change is needed if the admin's id and the target's id both fit the existing `testerId: string` field shape — logging two distinct ids in one event needs either a second call or an extra field. Simplest, no-new-dependency option: two log lines per action (`admin.action` with the admin id as `testerId`, and `admin.target` with the target id as `testerId`), or add one new optional allowlisted field (`targetId?: string`) to `LogFields`/`FIELD_KINDS` (same `'id'` kind as `testerId`) and log one line. The latter is preferred (one line, same validation path, one field addition — not a new dependency or schema/migration).

### `apps/api/src/modules/auth/operatorCli.ts` — `create-admin`

Added to the `COMMANDS` table next to `create`:

```ts
'create-admin': {
  args: ['email'],
  summary: 'Create an Administrator account (role "admin"). The password is read from a hidden prompt or stdin.',
  async run([email = ''], { testers }, io) {
    const password = await io.readPassword();
    const admin = await testers.createAdmin(email, password);
    io.out(`Created administrator ${admin.userId} (${admin.email}) with role "${admin.role}".`);
  },
},
```

`testerAccounts.ts` gains a sibling to `create` that performs the same normalization/validation (`normalizeTesterEmail`, `assertValidTesterPassword`) and the same already-exists check, but writes with `role: ADMIN_ROLE` instead of calling `auth.api.createUser` (per the Better Auth research above).

**Password hashing (R1.8, R1.11).** The hash comes from Better Auth's own `(await auth.$context).password.hash(password)`, the same function `createUser` calls for credential accounts. No custom hash, salt or algorithm is introduced, so the stored value verifies through the normal sign-in flow.

**Atomicity (R1.11).** Verified against better-auth 1.7.29: `createUser` wraps `createUser` + `linkAccount` in `runWithTransaction`, but JossChat's `drizzleAdapter(db, { provider: 'sqlite', schema })` does not set `transaction: true`, so Better Auth's adapter falls back to `createAsIsTransaction` (`@better-auth/core` `factory.mjs`), which runs the callback with no database transaction. The existing `create` path is therefore not atomic either; that is outside this change. Enabling `transaction: true` is not an option for `create-admin`: the Drizzle adapter would pass an async callback to `better-sqlite3`'s synchronous `db.transaction`, which better-sqlite3 does not support. Chosen approach: after hashing (the only async step), insert both rows inside one synchronous Drizzle `db.transaction((tx) => { ... })` on the same `better-sqlite3` connection, using the `user` and `account` tables from `schema.ts` and an id from Better Auth's `ctx.generateId`. Any throw inside the callback rolls both inserts back, so no `user` row can exist without its credential `account` row. `createTesterAccounts(auth)` therefore receives the `AppDatabase` as a second argument (`createTesterAccounts(auth, db)`); the `operatorCli.ts` composition already holds it.

```ts
export const ADMIN_ROLE = 'admin';

async createAdmin(rawEmail, password) {
  const email = normalizeTesterEmail(rawEmail);
  assertValidTesterPassword(password);
  const ctx = await context();
  if ((await ctx.internalAdapter.findUserByEmail(email)) !== null) throw new TesterAccountError('already-exists');
  const passwordHash = await ctx.password.hash(password); // Better Auth's own hasher
  const userId = ctx.generateId({ model: 'user' });
  try {
    db.transaction((tx) => {            // synchronous; rolls back on any throw
      tx.insert(user).values({ id: userId, email, name: TESTER_DISPLAY_NAME, role: ADMIN_ROLE }).run();
      tx.insert(account).values({
        id: ctx.generateId({ model: 'account' }),
        providerId: 'credential', accountId: userId, userId, password: passwordHash,
      }).run();
    });
  } catch {
    throw new TesterAccountError('create-failed'); // fixed message; a unique-email race maps here too
  }
  return { userId, email, role: ADMIN_ROLE, banned: false };
},
```

This keeps every validation rule, error code and "no password printed" guarantee identical to `create` (R1.3, R1.8), while never calling the HTTP-shaped `createUser` endpoint, so there is no route that can create an `admin` account (R1.6 stays about HTTP routes; the CLI is explicitly exempted by the Glossary).

### Web: `apps/web/src/features/admin/`

```
features/admin/
  adminClient.ts          // fetch wrapper, mirrors authClient.ts conventions
  AdminDashboard.svelte   // mounts at /admin; owns session/role gate + sign-out
  StatisticsPanel.svelte
  UsersPanel.svelte
  ReportsPanel.svelte
  ConfirmDialog.svelte    // shared across Users/Reports panels
  statsPolling.ts         // pure polling lifecycle (testable without DOM)
```

`view.ts` gets a fourth `ViewName`: `'admin'`, mapped at `/admin`. `main.ts`/`entry.ts` extend the existing `resolveAuthEntry`-style dispatch: because role is only known from `/api/me` (R8.2), the admin view follows the same pattern as the existing `home`/`login` dispatch — `GET /api/me`'s response gains a `role` field (users/routes.ts: `user: { id, email, role }`), and `entry.ts`'s decision table grows one more branch:

| path | no session | tester session | admin session |
|---|---|---|---|
| `/` or `/login` | unchanged | unchanged | replace → `/admin` |
| `/admin` | mount Login | "Not authorized" (no Admin_API call) | mount AdminDashboard |

`adminClient.ts` follows `authClient.ts`'s result-kind pattern (`{ kind: 'ok', ... } | { kind: 'unauthorized' } | { kind: 'forbidden' } | NetworkError | UnexpectedResponse`), same-origin fetch, `credentials: 'same-origin'`, `cache: 'no-store'`. `AdminDashboard.svelte` treats `unauthorized`/`forbidden` from *any* panel's request the same way `Home.svelte` treats session results: stop the stats timer, swap to the sign-in or not-authorized state (R8.7). A `forbidden-target` from an action request is different: it is shown inline on that row only (R8.13) and does not touch the dashboard-level state machine.

`statsPolling.ts` is the pure, DOM-free piece that `StatisticsPanel.svelte` wraps (same separation `Playground`'s `orchestrator.ts`/`playgroundSession.ts` already use for engine logic vs. the `.svelte` shell):

```ts
export interface StatsPollingDeps {
  readonly fetchStats: (signal: AbortSignal) => Promise<FetchStatsResult>;
  readonly onUpdate: (stats: DashboardStats, fetchedAt: Date) => void;
  readonly onError: () => void;                 // mark stale, show error
  readonly isHidden: () => boolean;              // document.visibilityState === 'hidden'
  readonly onVisibilityChange: (cb: () => void) => () => void; // returns unsubscribe
  readonly intervalMs?: number;                  // default 10_000
  readonly now?: () => number;
}
export interface StatsPolling { stop(): void }
export function startStatsPolling(deps: StatsPollingDeps): StatsPolling;
```

`startStatsPolling` fetches immediately, then on a `setInterval(intervalMs)`. Each request gets its own `AbortController`. Polling never overlaps: a tick, a visibility resume or a manual refresh that fires while a request is in flight starts no new request. On `visibilitychange` to hidden it clears the interval and aborts the in-flight request. On visible again it fetches immediately and restarts the interval. `stop()` (called on component destroy) clears the interval and aborts the in-flight request. An aborted request calls neither `onUpdate` nor `onError`, and a response that arrives after its controller was aborted is ignored.

**Cross-panel refresh.** `AdminDashboard.svelte` owns one `refreshAll()` that reloads the Users list (with the current `q`), the Reports list and the statistics (through the polling module's non-overlapping manual refresh). The Users and Reports panels call it after every successful mutation: create, enable, disable, revoke-sessions and disable-from-report. A failed mutation triggers no refresh.

## Data Models

No schema changes. `user.role` already exists (nullable `text`); `'admin'` is a new value, not a new column. No new tables. `ReportRow`/`UserListRow`/`DashboardStats` (above) are response DTOs only, assembled by `queries.ts` from existing tables (`user`, `report`) plus in-memory `ConnectionRegistry`/`Matchmaker` state — nothing persisted.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Only cheap, pure or in-memory logic gets a property-based test. Everything that involves password hashing, account creation through Better Auth, or HTTP integration is covered by table-driven and integration tests (see Testing Strategy).

### Property 1: Dashboard statistics equal their defined derivation

*For any* generated combination of stored accounts (mixed roles and ban states), registry connections and Matchmaker queue/match state, `computeStats` returns six non-negative integers, each exactly equal to its specified source: `totalTesters`/`disabledTesters` counted from the database filtered to role `user`, `totalReports` counted from the database, and `onlineTesters`/`searchingTesters`/`activeMatches` counted from the registry and Matchmaker filtered to accounts whose role is `user`.

**Validates: Requirements 3.5, 4.1, 4.2, 4.3**

### Property 2: User search returns exactly the matching Testers

*For any* generated set of accounts (mixed roles and ban states, rows inserted directly without password hashing) and any search string `q` (including `%`, `_`, `\`), `listTesters` returns, newest first, exactly the accounts whose role is `user` and whose email contains `q` as a literal case-insensitive substring, and each row contains only the fields named in Requirement 5.1.

**Validates: Requirements 5.1, 5.2, 5.3, 5.6**

### Property 3: Statistics polling never overlaps and never applies aborted results

*For any* sequence of events (interval tick, hide, show, manual refresh, response, failure, stop) driven by fake timers and a fake fetcher, at most one request is in flight at any time, no result of an aborted request reaches `onUpdate` or `onError`, a hide or `stop` aborts the in-flight request, and no request starts after `stop`.

**Validates: Requirements 4.4, 4.5, 4.6, 4.7, 4.10**

## Error Handling

All Admin_API error bodies follow the existing one-field `{ "error": "<code>" }` convention used throughout the API (`auth`, `users`, `moderation` routes):

| Status | Code | When |
|---|---|---|
| 400 | `invalid-request` | Body/query fails Zod validation or bounds check (`q`, `limit`, create body) |
| 401 | `unauthorized` | No valid session (Admin_Guard) |
| 403 | `forbidden` | Valid session, but role ≠ `admin` or the admin account is disabled (Admin_Guard) |
| 403 | `forbidden-target` | Action route targets an account whose role ≠ `user` |
| 404 | `not-found` | Action route targets an unknown `userId`, or an unknown `/api/admin/*` path (after the guard) |
| 409 | `already-exists` | `POST /api/admin/users` with a duplicate email |
| 429 | `rate-limited` | Mutating request exceeds 30/min for that admin |
| 500 | `internal` | Unexpected failure — falls through to the existing `app.onError` handler unchanged |

The two authorization failure codes are deliberately distinct from the one data-level failure code: `unauthorized`/`forbidden` describe *who is asking*, while `forbidden-target` describes *what they asked for* — a signed-in Administrator is never shown a plain `forbidden` for picking the wrong target, and the Web_App treats `forbidden-target` as a per-row inline error rather than ending the Administrator's session (R8.13), unlike `unauthorized`/`forbidden` which do end it (R8.7).

Nothing here changes `app.ts`'s existing `onError`/`notFound` handlers; the admin module's own `app.all('/api/admin/*', ...)` fallback only ever runs after `adminGuard`, which is why an unauthenticated request to an unknown admin path still gets 401, not 404 (R2.8 is explicit about this ordering).

## Testing Strategy

**Property-based tests** (fast-check, at least 100 iterations each, one test per property above, tagged `Feature: m4-2-admin-dashboard, Property N: <property text>`). They use in-memory fakes or a plain test SQLite database with directly inserted rows. None hashes a password or goes through HTTP.

**Table-driven tests** (Vitest `it.each`, no hashing, no HTTP where avoidable):

- `adminGuard`: (session none | Tester | enabled admin | disabled admin | revoked session of a disabled admin) to (401 | 403 | 403 | allow | 401), including `Cache-Control: no-store` and that no handler runs on rejection.
- Eligibility for `/ws` upgrade and `join`: roles `user`, `admin`, null and an unknown string to accept or refuse.
- `resolveTesterTarget` and every action route: unknown id (404 `not-found`), roles `admin`, null and unknown (403 `forbidden-target`, no change to account or sessions), and a Tester (success).
- `/api/auth/admin/*` path spellings (case, encoding, trailing slash, methods) with no session, Tester session and Administrator session: always 404.
- `create-admin` and `create` input validation: the same email and password cases give the same accepted/rejected result and error code.
- `view.ts`/`entry.ts` decision table for (path, session role).

**Integration tests** (Vitest, mounted Hono app and a real temporary SQLite database; a few examples each, not generated):

- Per Admin_API route: 401 (no session), 403 non-admin, 403 disabled admin, and one success case (R10.4).
- `POST /api/admin/users`: success (201, role `user`), a body with an extra `role` field still gives `user`, invalid email or password, oversize body, duplicate (409).
- Account actions: disable, enable and revoke-sessions give the same state and revoked count as calling `testerAccounts` directly. A repeated `disable` and a repeated `revoke-sessions` still delete a session created after the first call.
- `create-admin`: success with role `admin`, duplicate leaves the account unchanged, no password in captured output, a validation error, **sign-in through the existing login flow** (`POST /api/auth/sign-in/email`, then `GET /api/me` reports role `admin`), and **rollback** (a simulated failure of the second insert leaves no `user` and no `account` row). One test with a real Better Auth hash is enough.
- Reports: `GET /api/admin/reports` returns the shape of Requirement 7.1 with `limit` bounds; the existing `list-reports` CLI and repository tests pass unchanged after the `listReports` extension.
- Users list: Administrators are excluded from the list and from the statistics totals.
- Rate limit: the 31st mutating request in a minute gets 429 (the limiter's own tests are reused).
- Logging: one successful mutation per action with a fake `Logger` sink. The sink holds the action code and the two ids, and no email, password, report reason or body.

**Web_App tests** (Vitest + jsdom, mirroring `authViews.render.test.ts`/`Login.render.test.ts`):

- `AdminDashboard.svelte`: "Not authorized" for a Tester session, sign-in state for no session, stop-and-show on a 401/403 from any panel request, inline `forbidden-target` without ending the session.
- `UsersPanel.svelte`/`ReportsPanel.svelte`: loading, empty and error states, `ConfirmDialog` cancel and confirm paths (focus trap, Escape, focus return), and the post-mutation refresh: after each successful create, enable, disable, revoke and disable-from-report, the Users, Reports and statistics requests are repeated once. A failed mutation repeats none.
- `statsPolling.ts`: example tests with fake timers for the 10 s interval, visibility stop/resume, stale marking, `AbortSignal` abort on hide and `stop()`, and no overlapping request. Property 3 covers the generated sequences.
- A reduced-motion assertion reusing the `reducedMotion.ts` pattern.

**Final verification.** The root `package.json` has `test`, `typecheck`, `build` and `test:e2e` (`pnpm --filter @josschat/web test:e2e`, Playwright). After the last task, run these sequentially, one after another and never in parallel, because they share the temporary database and ports: `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm test:e2e`. Record each result honestly. If `test:e2e` needs a browser or environment that is missing, record it as not run with the reason. An e2e spec for the dashboard is not required by this spec.

**Manual verification** (recorded separately from automated results, per R10.8): one Administrator and two Tester accounts across two browsers — sign in as Administrator, confirm redirect to `/admin`, watch live stats change as the two Testers queue and match, search/disable/re-enable a Tester from the Users_Panel, generate a report between the two Testers and disable the reported Tester from the Reports_Panel, confirm the disabled Tester's open `/ws` session closes via the existing re-check, and confirm `/api/auth/admin/*` still 404s for the Administrator's own session via a direct browser request.
