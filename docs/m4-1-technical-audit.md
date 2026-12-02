# M4.1 technical audit

Read-only audit of JossChat run with `.kiro/skills/technical-audit/SKILL.md` (sections 1 to 3) for spec `m4-1-persistent-storage-and-technical-audit`, task 1.1. No dependency, lockfile, source file, migration, configuration, `.env` value or database was changed or opened for writing. The real database file was not opened. This report contains no secrets, credentials, tokens, session data or personal data.

Findings were first written with the status "awaiting approval". The user approved dispositions on 2026-12-02 (task 2, approval gate); the table rows below keep the original finding text and show the decided disposition and status. After approval, approved optional checks A to F were run (see "Post-approval checks"). Still read-only: no dependency, lockfile, source, migration, configuration or `.env` value was changed, and the live database was only opened read-only.

Labels: **confirmed** means checked in code, files or command output during this audit. **suspected** means inferred and not fully verified.

## Decisions recorded (approval gate, 2026-12-02)

Status of every decision: **approved by user, 2026-12-02**.

| Finding | Decision |
|---|---|
| S-01 | Accepted temporarily. No pnpm override. Check A confirms the vulnerable esbuild dev server is not used by our tooling. |
| S-02 | Deferred (follow-up). |
| D-01, D-02, D-03, D-04, D-05, D-08, D-09, D-10, D-11 | Fix in M4.1 through tasks 3 to 5 (task links in each row). |
| D-06, D-07 | Preserve. Accepted, no change. |
| D-12 | Deferred (follow-up). |
| L-01 | Accepted. |
| L-02, L-03, L-04 | Address with verified upstream license information and `THIRD_PARTY_NOTICES.md` (task 7.2), also made available in the web build (copied or emitted so it is served from the web app's public output; no UI link or UI change). No repository LICENSE file is selected. |
| Optional checks | SQLite integrity check on a consistent temporary snapshot, frozen lockfile consistency check without dependency updates, production bundle inspection for attribution: approved and run (checks B, C, D). |

Approved set for task 5.7 (audit fixes beyond the planned D-fixes): **none**. No security-vulnerability fixes are approved; S-01 is accepted. Task 5.7 therefore has no work unless the user later approves a Finding.

## Proposed M4.1 security fixes (confirmed, applicable, critical or high)

None. `pnpm audit --prod` and `pnpm audit` report no critical or high advisory. The only advisory (moderate, S-01) affects a dev-only build tool and is not reachable at runtime. No critical or high Finding exists in the database or license areas either.

## 1. SQLite persistence and database integrity

**Status: issues found** (no critical or high; the medium and low items match gaps already planned in Requirements 1 to 8).

| Check | Result | Notes |
|---|---|---|
| 1. Schema and migrations agree | OK | `drizzle/meta/0000_snapshot.json` matches `schema.ts` column by column (type, NOT NULL, defaults), plus indexes, unique indexes and foreign keys (compared manually, no drizzle-kit command run). `_journal.json` has one entry `0000_init` and `drizzle/` has one SQL file `0000_init.sql`. |
| 2. WAL, foreign keys, busy timeout | Issues found | `journal_mode = WAL` and `foreign_keys = ON` on every connection (`client.ts:23-24`). `busy_timeout` not set explicitly (D-01). |
| 3. Constraints and indexes | Issues found | All FK columns NOT NULL; unique `user.email`, `session.token`, `attestation.user_id`, `block.pair_key`; indexes on `session.user_id`, `account.user_id`, `verification.identifier`, `report.reported_id`. See D-06, D-07. |
| 4. Migration safety | Issues found | Drizzle runs all pending migrations in one `BEGIN`/`COMMIT`/`ROLLBACK` (`node_modules/.pnpm/drizzle-orm@0.45.4…/sqlite-core/dialect.js:657-674`). API and Operator_Script refuse pending migrations (`index.ts:39-48`, `scripts/testers.ts:109-111`). No backup before migrating (D-04), newer schema not detected (D-03), missing file silently created (D-02), concurrent migrators not excluded (D-05). `0000_init.sql` has no `DROP` or `ALTER`. |
| 5. Parameterized queries | OK | All app queries use the Drizzle query builder (`moderation/repository.ts`, `users/service.ts`). The two raw `sql` templates bind values or use `sql.identifier` on a constant (`pendingMigrations.ts:50`, `:55`). No string-built SQL found in `apps/api/src` or `apps/api/scripts`. |
| 6. Data minimization | OK, one low item | See "Data minimization re-confirmation" below and D-12. |
| 7. Database files out of git, persistent storage | OK, one info item | `.gitignore:14-22` covers `*.db`, `*.db-wal`, `*.db-shm`, `*.db-journal`, `*.sqlite*`; `git check-ignore -v` confirms the three local `apps/api/josschat.db*` files are ignored; `git ls-files` lists no database file. Production storage undecided (D-11). |
| 8. Optional integrity check | OK (2026-12-02) | Run on a `VACUUM INTO` snapshot of the developer database after approval: `integrity_check` ok, no foreign key violations, `session.ip_address` non-null count 0. See check B. |

### Data minimization re-confirmation (Requirement 8.1)

- `session.ip_address` is always NULL: confirmed. The Better Auth session create and update hooks return `ipAddress: null` (`apps/api/src/modules/auth/auth.ts:86-90`), and the integration test asserts every session row has `ip_address = NULL` after sign-in and session refresh (`auth.integration.test.ts:151-158`). Better Auth rate limiting uses memory storage (`auth.ts:81`); the same test asserts no rate-limit table exists (`auth.integration.test.ts:161`). The only IP-shaped column in the schema is `session.ip_address` (`database.test.ts:70`).
- The only app-level writes are Blocks and Reports (`moderation/repository.ts:34-41`: ids, pair key, match id, reason, timestamp) and attestations (`users/service.ts:43`: user id, terms version, timestamp). Everything else is written by Better Auth.
- No raw media, landmarks, SDP or ICE candidates are persisted: confirmed. The signaling and matchmaking modules have no database access (no `AppDatabase` import or `db.` call in `modules/signaling` or `modules/matchmaking`).
- No plain-text passwords: confirmed. Tester accounts are created through `auth.api.createUser`, which hashes the password; `testerAccounts.test.ts:107-110` asserts the stored value does not contain the password.
- No TURN credentials are persisted: confirmed. The credential is computed per request with HMAC (`infrastructure/ice/iceCredentialProvider.ts:55`) and never written to the database.
- `account.access_token`, `refresh_token` and `id_token` exist from the Better Auth core schema. Only email/password sign-in is enabled (`auth.ts:78`), so they stay unused (suspected NULL; the database was not opened).

### Database Findings

| ID | Severity | Area | Label | Finding | Evidence | Recommended action | Disposition | Status |
|---|---|---|---|---|---|---|---|---|
| D-02 | medium | database | confirmed | `openDatabase` creates a new empty file when the path does not exist, so a mistyped `JOSSCHAT_DATABASE_FILE` yields a "pending migrations" error and `db:migrate` initializes a database in the wrong place. | `apps/api/src/infrastructure/database/client.ts:21` (`new Database(file)` without `fileMustExist`); callers `index.ts:32`, `scripts/testers.ts:103`, `migrateCli.ts:16` | Open with `fileMustExist` by default; create only through `db:migrate --init` (Requirement 1, tasks 3.1, 3.4, 3.5). | fix in M4.1 (tasks 3.1, 3.4, 3.5) | approved by user, 2026-12-02 |
| D-03 | medium | database | confirmed | The pending-migration check ignores a database whose newest applied migration is newer than the code, so the API starts against an unknown schema after a code rollback or restore of a newer backup. | `pendingMigrations.ts:60` (only `lastApplied < entry.when` is checked) | Add a `newer` schema state and refuse startup and migration (Requirement 2.4, tasks 3.2, 3.4, 3.5). | fix in M4.1 (tasks 3.2, 3.4, 3.5) | approved by user, 2026-12-02 |
| D-04 | medium | database | confirmed | `db:migrate` applies migrations without a backup first, contrary to the steering rule "back up before migrations". | `migrateCli.ts:16-19` | Pre-migration backup with the Online Backup API (Requirement 3, task 4.4). | fix in M4.1 (task 4.4) | approved by user, 2026-12-02 |
| D-05 | low | database | suspected | Two concurrent `db:migrate` runs could both apply the same migration: Drizzle reads the last applied migration before a deferred `BEGIN`. Not reproduced. | `drizzle-orm@0.45.4 sqlite-core/dialect.js:652-657` | Exclusive Database_Lock for the Migration_Runner (Requirement 5, task 5.2). | fix in M4.1 (tasks 5.1, 5.2) | approved by user, 2026-12-02 |
| D-01 | low | database | confirmed | `busy_timeout` is not set explicitly. Not a defect: better-sqlite3 13.2.0 defaults `timeout` to 5000 ms. | `client.ts:21`; default per requirements introduction (`better-sqlite3@13.2.0 lib/database.js:40`) | Pass `timeout: 5000` explicitly (Requirement 2.1, task 3.1). | fix in M4.1 (task 3.1) | approved by user, 2026-12-02 |
| D-08 | low | database | confirmed | `db:migrate` prints the full Database_File path on success. Not a secret, but the M4.1 output rule is to name variables and commands only. | `migrateCli.ts:19` | Print a fixed message (task 3.4). | fix in M4.1 (task 3.4) | approved by user, 2026-12-02 |
| D-09 | low | database | confirmed | Exit paths after the database is opened do not close it: ICE configuration failure (`index.ts:62`) and `server.on('error')` (`index.ts:93`). Shutdown closes the database only after `server.close()` finishes, with no deadline (`index.ts:102-104`). | `apps/api/src/index.ts:62`, `:93`, `:102-104` | Bounded shutdown that closes the database on every exit path (Requirement 7, task group 5). | fix in M4.1 (tasks 5.5, 5.6) | approved by user, 2026-12-02 |
| D-10 | low | database | confirmed | Expired `session` and `verification` rows are kept indefinitely; no retention command exists. | No delete path for these tables in `apps/api/src` or `scripts` (grep); Better Auth only deletes sessions on revoke (`testerAccounts.ts:133-136`) | Manual `db:prune` (Requirement 8.2 to 8.6, task group 4). | fix in M4.1 (tasks 4.3, 4.5) | approved by user, 2026-12-02 |
| D-06 | low | database | confirmed | `block` and `report` foreign keys to `user` use `ON DELETE no action`, so deleting a user who has Blocks or Reports fails with a foreign key error. No user-deletion path exists today, so nothing breaks now. Keeping moderation history may be intended. | `drizzle/0000_init.sql:34-35`, `:46-47`; `schema.ts:130`, `:133`, `:147`, `:150` | Document the intent; decide delete behaviour (keep, anonymize or cascade) when account deletion is designed. No schema change in M4.1. | accepted risk, preserve (no change) | approved by user, 2026-12-02 |
| D-12 | low | database | suspected | `session.user_agent` is persisted. The session hooks null only `ipAddress`, so Better Auth stores the request User-Agent. Not forbidden by Requirement 8.1, but it is personal data the closed beta may not need. Stored values not checked (database not opened). | `schema.ts:53`; `auth.ts:88-89` | Decide whether to null `userAgent` in the same hooks. Not part of the M4.1 requirements. | deferred (follow-up) | approved by user, 2026-12-02 |
| D-07 | info | database | confirmed | `listReports` orders by `report.created_at`, which has no index, so it scans and sorts the table. Fine at closed-beta size (limit 1000). | `moderation/repository.ts:83`; `schema.ts:155` | No action now; add an index in a later migration if Report volume grows. | accepted risk, preserve (no change) | approved by user, 2026-12-02 |
| D-11 | info | database | confirmed | No backup, restore or integrity-check procedure exists, and production persistent storage is undecided (provider not chosen). | No such scripts in `apps/api/package.json`; steering `tech.md` | Backup, restore, check commands and an operations guide stating the storage requirement (Requirements 4 to 6 and 11). No provider work. | fix in M4.1 (tasks 4.1, 4.5, 5.3, 7.3) | approved by user, 2026-12-02 |

## 2. Dependency security

**Status: issues found** (one moderate advisory, dev-only; one deprecated transitive package).

| Check | Result | Notes |
|---|---|---|
| 1. Direct dependencies used | OK | Every direct runtime dependency is imported by non-test code: API `@hono/node-server`, `@josschat/shared`, `better-auth`, `better-sqlite3`, `drizzle-orm`, `hono`, `ws` (`infrastructure/websocket.ts:12`), `zod` (`modules/moderation/routes.ts`); web `@josschat/shared`, `@mediapipe/tasks-vision`, `three`; shared `zod`. Dev dependencies are build, type and test tools. |
| 2. `pnpm audit --prod` and `pnpm audit` | Issues found | One moderate advisory in both runs (S-01). Exit code 1 because of that advisory. |
| 3. Lockfile committed and consistent | OK (2026-12-02) | `pnpm-lock.yaml` is tracked (`git ls-files`). `pnpm install --frozen-lockfile --lockfile-only` exited 0 and left `pnpm-lock.yaml` and `package.json` unchanged. See check C. |
| 4. Install scripts, deprecated packages, runtime CDN | Issues found | See S-02. Install scripts: `esbuild` 0.18.20, 0.25.12 and 0.28.2 declare `postinstall`, blocked by `allowBuilds: esbuild: false` (`pnpm-workspace.yaml`); `better-sqlite3` 13.2.0 builds its native addon from `binding.gyp` (allowed by `allowBuilds`). No runtime CDN: MediaPipe paths are same-origin `/models/...` (`apps/web/src/engines/tracking/constants.ts:64-69`), and the served WASM files are byte-identical to the installed package (SHA-256 equal). |
| 5. Fix recommendations | Done | See "Recommended remediation". Nothing applied. |

### Dependency Findings

| ID | Severity | Area | Label | Finding | Evidence | Recommended action | Disposition | Status |
|---|---|---|---|---|---|---|---|---|
| S-01 | moderate (pnpm audit); effective low | dependency security | confirmed (presence), suspected (not exploitable) | GHSA-67mh-4wv8-2f99: esbuild `<=0.24.2` lets any website send requests to esbuild's development server and read the response. Installed esbuild 0.18.20 via `drizzle-kit 0.31.11 > @esbuild-kit/esm-loader 2.6.5 > @esbuild-kit/core-utils 3.3.2 > esbuild 0.18.20`. Dev-only: `drizzle-kit` is an API devDependency; it appears under `--prod` only because `better-auth 1.7.29` declares `drizzle-kit` as an optional peer and pnpm resolves it. Neither `better-auth`'s `dist` nor API source or scripts import `drizzle-kit`. The advisory concerns esbuild's `serve` mode; drizzle-kit is used only for `db:generate` (check A, 2026-12-02: no esbuild `serve` or `context().serve` call exists in our tooling; see "Post-approval checks"). The other esbuild versions (0.25.12, 0.28.2, used by drizzle-kit directly and Vite) are at or above the patched `>=0.24.3`. | `pnpm audit --prod`, `pnpm audit`; `pnpm-lock.yaml:2077`, `:2096-2097` (better-auth optional `drizzle-kit`), `:2144-2148`, `:1666-1669`; `apps/api/package.json` devDependencies | Accept for M4.1 or override later (see remediation). | accepted temporarily; no pnpm override (check A: esbuild dev server not used by our tooling) | approved by user, 2026-12-02 |
| S-02 | low | dependency security | confirmed | `@esbuild-kit/core-utils` 3.3.2 and `@esbuild-kit/esm-loader` 2.6.5 are deprecated ("Merged into tsx"), pulled in by `drizzle-kit` 0.31.11. They are the reason S-01 exists. | `pnpm-lock.yaml:209-215` (`deprecated`), `:2144-2148` | Track a `drizzle-kit` release that drops `@esbuild-kit/*` (not verified that one exists). | deferred (follow-up) | approved by user, 2026-12-02 |

## 3. License compliance and attribution

**Status: issues found** (no strong copyleft or unknown license; the web build strips all license comments and ships no notices; upstream has not published third-party notices for the MediaPipe WASM).

`pnpm licenses list --prod --json` groups 121 package entries: MIT 103, Apache-2.0 8, BSD-3-Clause 3, BSD-2-Clause 2, ISC 2, MPL-2.0 2, BlueOak-1.0.0 1. No GPL, AGPL, LGPL, SSPL, CC-BY-NC, unknown or missing license.

The `--prod` list over-approximates what ships. It also contains build and test tools (`vite`, `vitest`, `rolldown`, `esbuild`, `lightningcss`, `jsdom`, `svelte` compiler dependencies, `drizzle-kit`, `tsx`, `@types/*`) because `better-auth` 1.7.29 lists them as optional peers and pnpm resolves them (`pnpm-lock.yaml:2077`).

Apache-2.0 entries: `@drizzle-team/brocli` 0.10.2, `@mediapipe/tasks-vision` 1.2.3, `aria-query` 5.3.1, `axobject-query` 4.1.0, `detect-libc` 2.1.2, `drizzle-orm` 0.45.4, `expect-type` 1.4.0, `xml-name-validator` 5.0.0. No `NOTICE` file exists in any installed package except Playwright (dev-only).

`better-sqlite3` 13.2.0 (MIT, Copyright (c) 2017 Joshua Wise) compiles the bundled SQLite amalgamation 3.54.1 (`deps/sqlite3/sqlite3.h:149`). SQLite is public domain (suspected per SQLite's published terms; no license file is shipped next to the amalgamation); no attribution is required.

| Check | Result | Notes |
|---|---|---|
| 1. Production licenses collected | OK | Grouped above. |
| 2. Copyleft or restrictive | Issues found (low) | MPL-2.0 only, build-time (L-01). |
| 3. Bundled non-npm assets | Issues found | MediaPipe table below (L-02, L-03). `apps/web/public/` contains only `models/`; no fonts (`@font-face`, `.woff`), images or `.glsl` files in `apps/web/src`; no "copyright", "adapted from" or "ported from" comments in `apps/web/src`, `apps/web/index.html` or `packages/shared/src`. |
| 4. Attribution | Issues found | No LICENSE, NOTICE or third-party notices file in the repository (L-04). Required content listed below. |

### MediaPipe assets placed by `pnpm setup:models`

Source of truth: `apps/web/scripts/setup-models.mjs`. All four files are present locally in `apps/web/public/models/` and verified.

| File | Source | Version | SHA-256 (local file) | License | Verification |
|---|---|---|---|---|---|
| `wasm/vision_wasm_internal.js` | Copied from npm `@mediapipe/tasks-vision` (`setup-models.mjs:24`, `:50-71`) | 1.2.3 (pinned exact in `apps/web/package.json`) | `2aa5fd3fdd3d8208cd7587df0bb19fb6925c4ea16a76dd025aedc1f64d6a6309` | Apache-2.0 (package.json `license`) | Confirmed: hash equals the installed package file. The package ships no LICENSE or NOTICE file. |
| `wasm/vision_wasm_internal.wasm` | Same | 1.2.3 | `225bc06c0f51a9cf31fea0e9e0b0243e9e01fb5ef332cc1a7fa6656dbdfdaabf` | Apache-2.0 (package.json `license`) | Confirmed as above. Third-party components compiled into the WASM are not listed by the package; their licenses are not verified. |
| `hand_landmarker.task` | `https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task` (`setup-models.mjs:28-32`) | float16, version 1; archive entries `hand_detector.tflite`, `hand_landmarks_detector.tflite` dated 2023-04-26 | `fbc2a30080c3c557093b5ddfc334698132eb341044ccee322ccf8bcf3607cde1` (matches pinned hash) | Apache-2.0 (verified 2026-12-02, see check E) | Hash confirmed. License stated as Apache 2.0 by the [litert-community HandLandmarker model card](https://huggingface.co/litert-community/MediaPipe-HandLandmarker-Full), which Google's [Hand Landmarker guide](https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker) links as the model card. That card cites the Google PDF "Model Card Hand Tracking (Lite/Full) with Fairness, Oct 2021" and records upstream bucket version `/1/`, last modified 2023-04-26. The model-card PDF (a Google document bundled in that repository) was read on 2026-12-02 and states "Apache License, Version 2.0" (check E). |
| `face_landmarker.task` | `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` (`setup-models.mjs:33-37`) | float16, version 1; archive entries `face_detector.tflite`, `face_landmarks_detector.tflite`, `geometry_pipeline_metadata_landmarks.binarypb`, `face_blendshapes.tflite` dated 2023-05-03 | `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` (matches pinned hash) | Apache-2.0 (verified 2026-12-02, see check E) | Hash confirmed. License stated as Apache 2.0 by the [litert-community FaceLandmarker model card](https://huggingface.co/litert-community/MediaPipe-FaceLandmarker), linked from Google's [Face Landmarker guide](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker). It cites the Google PDFs for BlazeFace (Short Range), Face Mesh V2 and Blendshape V2, and records bucket version `/1/`, last modified 2023-05-03. The three model-card PDFs were read on 2026-12-02; each states "Apache License, Version 2.0" (check E). |

The npm package also contains `vision_wasm_module_internal.js` and `.wasm`; `setup-models.mjs` does not copy them, so they are not shipped.

Model card notes relevant to the product (paraphrased from the cards above): both cards list surveillance and identity recognition as out-of-scope uses. JossChat uses the models for local AR effects only, which fits the intended use.

### License Findings

| ID | Severity | Area | Label | Finding | Evidence | Recommended action | Disposition | Status |
|---|---|---|---|---|---|---|---|---|
| L-02 | medium | license | confirmed | `@mediapipe/tasks-vision` 1.2.3 is Apache-2.0 and its JS bundle and WASM are shipped to browsers, but the package contains no LICENSE or NOTICE file, and the product ships no license text. Apache-2.0 section 4 requires giving recipients a copy of the license and any NOTICE text. Licenses of third-party code compiled into the WASM are unknown. Update 2026-12-02 (checks D, F): upstream confirmed Apache-2.0 for 1.2.3 and said NOTICE and LICENSE files will be included in upcoming releases (the latest npm release is still 1.2.3 and has none); no third-party component inventory exists for the WASM. The built web bundle contains no license comments. | `node_modules/.pnpm/@mediapipe+tasks-vision@1.2.3/.../tasks-vision/` listing; `pnpm licenses list --prod --json`; [issue 6403](https://github.com/google-ai-edge/mediapipe/issues/6403); `apps/web/dist` inspection | Ship the Apache-2.0 text for MediaPipe and a statement that the WASM may include third-party components whose notices upstream has not published, linking issue 6403, in `THIRD_PARTY_NOTICES.md` and in the web build (task 7.2). Re-check upstream before closed beta. Remaining uncertainty: third-party components inside the WASM. Full compliance for those cannot be claimed. | fix in M4.1 (task 7.2); partly open: upstream inventory missing | approved by user, 2026-12-02 |
| L-03 | low (was medium) | license | confirmed | The license of the two `.task` models is Apache-2.0. Update 2026-12-02 (check E): the Google-linked model cards state Apache-2.0, and the four Google model-card PDFs (Hand Tracking Lite/Full, BlazeFace Short Range, Face Mesh V2, Blendshape V2) each state "Apache License, Version 2.0". Google's own Hand and Face Landmarker guides link to those model cards but do not state a license themselves. Residual limit: the PDFs were read from the Hugging Face copies that the guides link, not from a Google-hosted URL (guessed Google storage URLs returned 404). | Web sources in check E; `setup-models.mjs:27-38` | Record Apache-2.0 and the source URLs in `THIRD_PARTY_NOTICES.md` (task 7.2). | fix in M4.1 (task 7.2) | approved by user, 2026-12-02 |
| L-04 | low | license | confirmed | The repository has no LICENSE, NOTICE or third-party notices file. All packages are `"private": true`. No license for JossChat itself is selected. | `ls` of repository root; all `package.json` files | Add `THIRD_PARTY_NOTICES.md` (Requirement 12). Do not add a LICENSE file without user approval (Requirement 12.3). | fix in M4.1, notices only (task 7.2); no repository LICENSE selected | approved by user, 2026-12-02 |
| L-01 | low | license | confirmed (license), suspected (not bundled) | `lightningcss` 1.33.0 and `lightningcss-linux-x64-gnu` 1.33.0 are MPL-2.0, a file-level copyleft license. They are Vite build tools and are not expected in the built web bundle (update 2026-12-02, check D: no lightningcss code or license in the built bundle). Obligations apply only when distributing the MPL files themselves or modifications of them. | `pnpm licenses list --prod --json`; `pnpm-lock.yaml:2356` | No action while used unmodified as a build tool; do not ship `node_modules` build tools in a distributed artifact without notices. | accepted risk | approved by user, 2026-12-02 |

### Attribution requirements (content for `THIRD_PARTY_NOTICES.md`)

Created in task 7.2 (approved 2026-12-02). Location: `THIRD_PARTY_NOTICES.md` at the repository root, plus a copy emitted into the web build output (served as `/THIRD_PARTY_NOTICES.txt` from the web build output) so that browser recipients of the bundled code can read it. No UI link or UI change is approved. The WASM entry carries this text: Apache-2.0 for MediaPipe, and a statement that the WASM may include third-party components whose notices upstream has not published, linking issue 6403.

Required entries, each with name, version, license and source:

1. MediaPipe Tasks Vision `@mediapipe/tasks-vision` 1.2.3 (JS bundle and `vision_wasm_internal.js`/`.wasm`), Apache-2.0, https://mediapipe.dev and npm. Include the full Apache License 2.0 text and any NOTICE text from the upstream MediaPipe repository, plus licenses of third-party components in the WASM if upstream lists them.
2. `hand_landmarker.task` (float16, version 1), Google MediaPipe, Apache-2.0 (to be confirmed per L-03), source URL and SHA-256 from the table above.
3. `face_landmarker.task` (float16, version 1), Google MediaPipe, Apache-2.0 (to be confirmed per L-03), source URL and SHA-256 from the table above.
4. Code bundled into the web build and sent to browsers. MIT requires the copyright line and permission notice in copies: `three` 0.187.0 (MIT), `svelte` 5.59.2 runtime (MIT), `zod` 4.6.7 (MIT). Svelte's runtime dependencies `clsx` 2.1.1 and `esm-env` 1.2.2 (both MIT) are suspected to be inlined: the minified bundle cannot be matched by package name (check D).
5. API runtime dependencies. They run on the server and are not distributed to users, so MIT, BSD and ISC notice clauses are not triggered by SaaS use alone. Listing them is still recommended for a commercial product and becomes required if the server build is ever distributed: `hono` 4.13.23 (MIT), `@hono/node-server` 2.1.11 (MIT), `better-auth` 1.7.29 and `@better-auth/*` 1.7.29 (MIT), `better-call` 1.4.6 (MIT), `jose` 6.2.18 (MIT), `@noble/hashes` and `@noble/ciphers` 2.4.0 (MIT), `kysely` 0.29.9 (MIT), `better-sqlite3` 13.2.0 (MIT, Copyright (c) 2017 Joshua Wise), `drizzle-orm` 0.45.4 (Apache-2.0, no NOTICE file in the package; full license text required if distributed), `ws` 8.23.1 (MIT), `zod` 4.6.7 (MIT). SQLite 3.54.1 inside better-sqlite3 is public domain and needs no attribution.

Exact copyright lines must be copied from each package's LICENSE file when the notices file is written; they are not reproduced here.

## Recommended remediation (none applied)

| Finding | Target | Risk of the change |
|---|---|---|
| S-01, S-02 | Option A (proposed): accept for M4.1; esbuild 0.18.20 is reachable only through the dev tool `drizzle-kit`. Option B: a pnpm override forcing `@esbuild-kit/core-utils`'s `esbuild` to `>=0.24.3`. Option C: upgrade `drizzle-kit` once a release without `@esbuild-kit/*` exists (not verified). | B changes `pnpm-lock.yaml` and the root manifest (Dependency Guard), and `@esbuild-kit/core-utils` 3.3.2 was built against esbuild 0.18, so `db:generate` may break; it needs a `db:generate` dry check on a scratch copy. C may bring drizzle-kit behaviour changes in migration generation. |
| D-01 to D-05, D-08 to D-11 | Implement through the planned M4.1 tasks 3.1 to 5.x (open modes, `--init`, schema states, pre-migration backup, Database_Lock, backup/check/restore/prune, bounded shutdown). | Moderate: touches every `openDatabase` caller and the e2e API startup; covered by the planned example-based tests. No schema change or new runtime dependency. |
| D-06, D-07, D-12 | No change in M4.1. Revisit with account deletion (D-06), Report volume (D-07) and a decision on User-Agent storage (D-12). | D-12 fix would be a one-line hook change; D-06 and D-07 need a migration later. |
| L-02, L-03, L-04 | Write `THIRD_PARTY_NOTICES.md` with the content above; confirm model licenses from the primary Google sources. | None for runtime. Adding a served copy touches `apps/web/public/`. |
| L-01 | No change. | None. |

## Post-approval checks (2026-12-02)

All run read-only after the user approved them. Temporary files were created only under `/tmp` and deleted. No secrets, personal data or full database paths are recorded.

### Check A: S-01, is the esbuild dev server used by our tooling?

Result: **confirmed not used.** S-01 stays accepted, no override added.

- Installed esbuild versions: 0.18.20 (vulnerable range `<=0.24.2`), 0.25.12 and 0.28.2 (patched). The 0.18.20 copy is linked only into `@esbuild-kit/core-utils@3.3.2`. `drizzle-kit@0.31.11` links 0.25.12. `tsx@4.23.15` and Vite 8.4.0 use 0.28.2 (`ls` and `readlink -f` under `node_modules/.pnpm`).
- The `@esbuild-kit/core-utils` dist calls only `esbuild.transform` and `esbuild.transformSync`. A grep for `serve` and `context(` in `@esbuild-kit/core-utils` and `@esbuild-kit/esm-loader` dist found no match.
- `drizzle-kit/bin.cjs` requires `esbuild` (resolved to 0.25.12) and has no esbuild `serve` call. Its only `serve(` is Hono's server for `drizzle-kit studio`, which is not an esbuild dev server and no script of ours runs it.
- Our scripts: `apps/api/package.json` uses `drizzle-kit generate` (`db:generate`) and `tsx` (`dev`, `db:migrate`, `testers`); `apps/web/package.json` uses `vite`. No esbuild reference in `apps/web/vite.config.ts`, `apps/api/drizzle.config.ts`, package scripts or `pnpm-workspace.yaml` other than `allowBuilds: esbuild: false`. Vite's dev server is Vite's own; esbuild 0.28.2 is only a transformer there.
- Not run: `drizzle-kit generate` itself (forbidden in the audit); the conclusion rests on code inspection.

### Check B: SQLite integrity on a consistent snapshot

Result: **OK.** The developer database was opened read-only (`{ readonly: true, fileMustExist: true }`) by a one-off Node script under `/tmp`. The snapshot came from `VACUUM INTO` into a fresh `mkdtemp` directory (mode 0700) and was checked read-only. The live `.db`, `-wal` and `-shm` files were not copied or written. The snapshot, script and directory were deleted afterwards.

- `PRAGMA integrity_check`: `ok`.
- `PRAGMA foreign_key_check`: no violations.
- Row counts (counts only): `__drizzle_migrations` 1, `account` 2, `attestation` 2, `block` 0, `report` 0, `session` 12, `user` 2, `verification` 0.
- `session` rows with non-null `ip_address`: **0**, as expected.

### Check C: frozen lockfile consistency

Result: **OK.** `pnpm install --frozen-lockfile --lockfile-only` exited 0. `git status --short pnpm-lock.yaml package.json` printed nothing afterwards, so the lockfile matches the manifests and nothing changed.

### Check D: production bundle inspection

Command: `pnpm --filter @josschat/web build` (Vite 8.4.0, 312 modules, run once). Output is in `apps/web/dist`, which git ignores. Not committed.

| Output file | Bytes |
|---|---|
| `dist/index.html` | 460 |
| `dist/assets/index-b9FXQP7N.js` | 892,572 |
| `dist/assets/vision_bundle-BgpPWzOf.js` | 154,074 |
| `dist/assets/index-CLdU7i2H.css` | 34,981 |
| `dist/models/wasm/vision_wasm_internal.js` | 336,624 |
| `dist/models/wasm/vision_wasm_internal.wasm` | 14,665,716 |
| `dist/models/hand_landmarker.task` | 7,819,105 |
| `dist/models/face_landmarker.task` | 3,758,596 |

Third-party code found in the built JS (identified by markers in minified output; no source maps are emitted):

- `three` 0.187.0 (MIT): `WebGLRenderer` and revision `187` in `index-*.js`.
- `svelte` 5.59.2 runtime (MIT): `svelte.dev/e/...` error URLs and hydration code in `index-*.js`. Its runtime dependencies `clsx` 2.1.1 and `esm-env` 1.2.2 (both MIT) are likely inlined but cannot be identified by name (suspected).
- `zod` 4.6.7 (MIT), through `@josschat/shared`: `ZodError` in `index-*.js`.
- `@mediapipe/tasks-vision` 1.2.3 (Apache-2.0): the `vision_bundle-*.js` chunk. The WASM and loader are copied assets.
- Not present: `better-auth`, `hono`, `drizzle`, `kysely`, `lightningcss`. L-01 is confirmed build-time only.

Attribution comparison: the audit's list holds (MediaPipe Apache-2.0, MIT notices for `three`, `svelte`, `zod`, and probably `clsx` and `esm-env`). The API-only packages in the list are not in the browser bundle, so their notices are optional for the web build.

License banners: **all stripped.** The JS and CSS contain no `@license`, `/*!`, `Copyright`, `SPDX` or "Licensed under" text, and the unmodified `vision_wasm_internal.js` has no license header. The served web app carries no license notices today, so the notices file must be emitted into the web build output (task 7.2).

### Check E: MediaPipe model licenses against Google sources (fetched 2026-12-02)

| Source | What it states |
|---|---|
| [Hand Landmarker guide](https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker) (`ai.google.dev` redirects here) | Links the Hugging Face model card. No license text on the page. |
| [Face Landmarker guide](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker) | Same: links the model card, no license text. |
| [HandLandmarker model card](https://huggingface.co/litert-community/MediaPipe-HandLandmarker-Full) | License apache-2.0, "stated as Apache License, Version 2.0 in the bundled upstream Google model-card PDF". File provenance and bucket version `/1/` match our download URL. |
| [FaceLandmarker model card](https://huggingface.co/litert-community/MediaPipe-FaceLandmarker) | License apache-2.0, stated the same way for the three bundled Google PDFs. |
| Four model-card PDFs in those two repositories (Hand Tracking Lite/Full with Fairness Oct 2021, BlazeFace Short Range, Face Mesh V2, Blendshape V2), read with `pdftotext` | Each contains "LICENSED UNDER Apache License, Version 2.0". |
| [google-ai-edge/mediapipe LICENSE](https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE) (GitHub license API) | Apache-2.0. |
| npm registry `@mediapipe/tasks-vision` | Latest version 1.2.3, license field Apache-2.0. |

Result: the float16 `.task` models are Apache-2.0 according to the model cards that Google's own guides link. Uncertainty: those cards and PDFs are hosted on Hugging Face (`litert-community`), not on a Google domain, and guessed Google-hosted PDF URLs returned HTTP 404, so no Google-hosted copy was read. The cards give no statement about third-party components beyond the license line.

### Check F: MediaPipe issue 6403 (third-party notices for the WASM)

Source: [issue 6403](https://github.com/google-ai-edge/mediapipe/issues/6403), read through the issue web page and the GitHub REST API (`gh` is not authenticated).

- Title: "Missing third-party notices and component-source mapping for Tasks Vision 1.2.3 WASM", opened 2026-11-13. The reporter verified the npm tarball and listed SHA-256 values for the four files in `wasm/` (our two copied files match their values). They note that the tarball has no LICENSE or NOTICE inventory and that the bytes differ from the artifacts in the v1.2.3 source manifest. They ask for license texts and a third-party component and version inventory, the source and build mapping, or an official earlier runtime with this documentation. The request covers the WASM and loaders, not the model weights.
- Status: closed as completed on 2026-11-16 after a Google collaborator replied that they use Apache-2.0 and will ensure their NOTICE and LICENSE files are included in upcoming releases. The label "stat:awaiting googler" is still set.
- On 2026-11-30 the reporter commented that one point remains unresolved: whether the two loaders and two WASM binaries embed third-party components that need extra license texts or attribution. They asked for an inventory or written confirmation that Apache-2.0 covers them. No reply was visible when fetched (3 comments in total).
- Unresolved: no third-party inventory for the WASM, no NOTICE or LICENSE in the package (npm latest is still 1.2.3), no source and build mapping, and the difference between npm artifacts and the v1.2.3 source manifest is unexplained.

Position for the notices file: full compliance for the compiled WASM cannot be claimed. The text we can ship: (1) the Apache License 2.0 text for MediaPipe, with the upstream NOTICE text once it exists; (2) a statement that the WASM and loaders may include third-party components whose notices upstream has not published, with a link to issue 6403; (3) the two model entries with Apache-2.0, source URLs and SHA-256 values. Re-check the issue and new npm releases before closed beta.

### New findings from the post-approval checks

| ID | Severity | Area | Label | Finding | Evidence | Recommended action | Disposition | Status |
|---|---|---|---|---|---|---|---|---|
| L-05 | low | license | confirmed | The production web build strips every license comment and nothing else ships notices, so the MIT and Apache-2.0 notice obligations for `three`, `svelte`, `zod` and MediaPipe are not met by the served files. | Check D: no `@license`, `Copyright` or `/*!` in `apps/web/dist` | Emit the notices into the web build output (task 7.2, already within the L-02 to L-04 decision). | fix in M4.1 (task 7.2) | covered by the approved L-02 to L-04 decision; user to confirm |
| L-06 | low | license | confirmed | Upstream has not resolved third-party notices for the MediaPipe WASM (issue 6403, follow-up unanswered), so compliance for the compiled WASM cannot be fully shown. | Check F | Ship the statement above and re-check upstream before closed beta. | open, user decision on residual risk | awaiting approval |

## Commands run

Each expensive command ran once; output was written to `/tmp` and read from there.

- `pnpm audit --prod` (exit 1: 1 moderate)
- `pnpm audit` (exit 1: 1 moderate)
- `pnpm licenses list --prod --json` (exit 0)
- Read-only inspection: `cat`/`sed`/`grep` of `package.json` files, `pnpm-workspace.yaml`, `.gitignore`, `pnpm-lock.yaml`, `apps/api/src/**`, `apps/api/scripts/testers.ts`, `apps/api/drizzle/**`, `apps/web/scripts/setup-models.mjs`, `apps/web/src/**`, installed package manifests under `node_modules/.pnpm`
- `python3` read of `apps/api/drizzle/meta/0000_snapshot.json`
- `git ls-files`, `git status --short`, `git check-ignore -v` on the three local database file names (path checks only)
- `ls -la apps/web/public/models apps/web/public/models/wasm`; `sha256sum` of the model assets and package WASM files; `unzip -l` of the two `.task` archives
- Web fetches of the Google Hand and Face Landmarker guides and the two Hugging Face model cards

Post-approval (2026-12-02):

- Check A: `ls node_modules/.pnpm`, `readlink -f` of esbuild links, `grep` of `@esbuild-kit/*` dist and `drizzle-kit/bin.cjs` for `serve`, `context(` and esbuild calls, `grep` of scripts and configs
- Check B: one-off `node` script under a `mkdtemp` directory in `/tmp` using better-sqlite3 (`readonly`, `VACUUM INTO`, `integrity_check`, `foreign_key_check`, `count(*)`), then deleted
- Check C: `pnpm install --frozen-lockfile --lockfile-only`; `git status --short pnpm-lock.yaml package.json`
- Check D: `pnpm --filter @josschat/web build`; `find apps/web/dist -type f -printf '%s %p\n'`; `grep -oE` for license markers and package names in `apps/web/dist/assets`
- Check E: web fetch of the two Google guides and two model cards, Hugging Face API file lists, `curl` and `pdftotext` on the four model-card PDFs (temp directory deleted), GitHub license API, npm registry `latest`
- Check F: `gh issue view` (not authenticated, no output), web fetch of issue 6403, GitHub REST API `issues/6403` and its comments

## Not checked

- A Google-hosted copy of the model-card PDFs: not found; only the Hugging Face copies linked by Google's guides were read (L-03).
- Licenses of third-party code compiled into the MediaPipe WASM: not available upstream (L-02, L-06).
- Whether `clsx` and `esm-env` are inlined in the web bundle: not identifiable in minified output (suspected only).
- Schema and snapshot agreement through drizzle-kit tooling: not run (generating is forbidden); compared manually.
- Stored `session.user_agent` values and unused `account` token columns: values were not inspected, only counts were read (D-12).
- Licenses of dev-only dependencies: only `--prod` was listed, as the skill requires.
- Upstream status of issue 6403 after 2026-11-30: no reply visible when fetched.

## Re-verification (after remediation)

Date: 2026-12-02 (system clock). Task 7.1 of spec `m4-1-persistent-storage-and-technical-audit`. Read-only: no source, dependency, lockfile, migration or configuration change; the developer database was opened only through the new read-only tooling. No paths, secrets, row data or personal data are recorded. Labels: **verified** means checked in the current working tree (uncommitted changes against HEAD) in code or command output.

### Scope and unchanged inputs

- `git diff --stat HEAD -- pnpm-lock.yaml package.json apps/*/package.json packages/*/package.json` shows one file: `apps/api/package.json`, 4 insertions, the scripts `db:backup`, `db:restore`, `db:check` and `db:prune` (`apps/api/package.json:12-15`). No dependency, lockfile or other manifest change.
- `apps/api/drizzle/` (SQL, snapshot, journal) and `schema.ts` have no change against HEAD (`git status --short`), so the schema and migration state from check 1 is unchanged.
- Targeted tests re-run once: `pnpm exec vitest --run src/infrastructure src/apiStartup.test.ts` in `apps/api`: 15 files, 185 tests passed.

### Section 1 checks 1 to 7

| Check | Result after remediation | Evidence |
|---|---|---|
| 1. Schema and migrations agree | OK, unchanged | No change in `apps/api/drizzle/` or `schema.ts` against HEAD; still one SQL file `0000_init.sql`. |
| 2. WAL, foreign keys, busy timeout | OK (was: issues found, D-01) | `client.ts:21` `BUSY_TIMEOUT_MS = 5000`; passed to every mode (`client.ts:36-43`); `journal_mode = WAL` for non-readonly and `foreign_keys = ON` for all modes (`client.ts:45-46`); `readonly` adds `query_only = ON` (`client.ts:47`). `client.test.ts:30-37` asserts `busy_timeout` 5000 in every mode. |
| 3. Constraints and indexes | OK, unchanged (D-06, D-07 preserved) | No schema or migration change. |
| 4. Migration safety | OK (was: issues found, D-02 to D-05) | See D-02 to D-05 below. Drizzle's single transaction per migration run is unchanged. `0000_init.sql` still has no `DROP` or `ALTER`. |
| 5. Parameterized queries | OK | Non-test code: `grep -rnE 'sql\.raw\|\.exec\(\|prepare\(\|pragma\('` finds only constant pragmas (`client.ts:45-47`, `tools.ts:125`, `:129`, `:144`, `:335`), `VACUUM INTO ?` with a bound parameter (`tools.ts:145`), and a regex `exec` in `config.ts:146`. The new prune deletes use the Drizzle builder (`tools.ts:227-231`). The raw `sql` templates in `pendingMigrations.ts:49-55`, `:76-87` bind values or use `sql.identifier` on a constant; the `NOT LIKE 'sqlite\\_%'` pattern at `:81` is a constant. |
| 6. Data minimization | OK, unchanged | `auth.ts` and `moderation/repository.ts` have no change against HEAD. The new tools write nothing new to the database: backup and check read through a read-only connection (`backupCli.ts:55`, `checkCli.ts:53`), prune only deletes expired `session` and `verification` rows (`tools.ts:222-233`). D-12 (`session.user_agent`) is still deferred, unchanged. |
| 7. Database files out of git, persistent storage | OK, one info item pending 7.3 | `.gitignore` now also ignores `apps/api/backups/`, `*.lock`, `*.locks/`, `*.stale-*` and `*.restore.tmp` (diff against HEAD, lines added after `*.sqlite-journal`); the `*.db`, `*.db-wal`, `*.db-shm` rules are unchanged. The operations guide that states the persistent-storage requirement is pending 7.3 (D-11). |

### Finding re-verification

| Finding | Status | Evidence |
|---|---|---|
| D-01 `busy_timeout` not explicit | **Resolved (verified)** | `client.ts:21`, `:36-43` pass `timeout: 5000` in `existing`, `create` and `readonly` modes; `client.test.ts:30-37`. |
| D-02 missing file silently created | **Resolved (verified)** | `openDatabase` default mode is `existing` with `fileMustExist: true` (`client.ts:35`, `:42`); only `mode: 'create'` creates the file (`client.ts:38-39`). Startup: `startupCheck.ts:42-44` refuses a missing file with a message naming `JOSSCHAT_DATABASE_FILE` and the `--init` command, before opening anything; used by the API (`startup.ts:33`) and the testers script (`scripts/testers.ts:103`). `migrateCli.ts:83-97`: without `--init` a missing file is refused (`:94-96`); with `--init` an existing file is refused (`:86-89`) and a missing directory is refused (`:90-93`); `create` is requested only for `--init` (`migrateCli.ts:110`). Backup, check and prune call `loadToolEnv`, which refuses a missing file (`tools.ts:72-75`) and open in `readonly` or `existing` mode. Tests: `client.test.ts:40-46`, `migrateCli.test.ts`, `startupCheck.test.ts`. |
| D-03 newer schema not detected | **Resolved (verified)** | `getSchemaState` returns `newer` when the newest applied `created_at` exceeds the newest journal `when` (`pendingMigrations.ts:63-96`, check at `:90-91`); the shared message is `newerSchemaMessage` (`:99-104`, no path). Refused by: API and testers script through `checkDatabaseForStartup` (`startupCheck.ts:60-63`, from `startup.ts:33` and `scripts/testers.ts:103`), `db:migrate` (`migrateCli.ts:119-121`), `db:backup` (`backupCli.ts:58`), `db:check` (`checkCli.ts:56`), `db:prune` (`pruneCli.ts:59`), and `db:restore` for a newer source (`restore.test.ts:152-164`). Tests: `pendingMigrations.test.ts:90-99`, `migrateCli.test.ts:121-129`, `databaseCli.test.ts:74-78`. |
| D-04 no backup before migrating | **Resolved (verified)** | `migrateCli.ts:127-143`: for a `pending` database the CLI creates a `pre-migrate` backup (`createBackupFile`, `tools.ts:152-190`: `VACUUM INTO` from a read-only connection, then integrity check, file deleted on failure) before `runMigrations` (`:145`); a failed backup returns exit 1 and applies nothing (`:134-141`); a failed migration prints the backup name (`:148`). `empty` and `--init` create no backup (`:127-128`), which is correct because no data exists. Test: `migrateCli.test.ts`. |
| D-05 concurrent migrators | **Resolved (verified)** | `migrateCli.ts:99-107` takes `acquireExclusive(file, 'migrate')` before opening the database and releases it in `finally` (`:158`) and on open failure (`:112`). `lockFile.ts` builds the exclusive gate `<db>.lock` and shared holders in `<db>.locks/` (header and `LockCommand` types, `:16-23`); `lockFile.test.ts:58-97` covers exclusive versus shared refusal and stale takeover. The API and operator tools hold shared locks (`startup.ts:36`, `scripts/testers.ts:120`), so migrate and restore cannot run beside them. |
| D-08 path printed by `db:migrate` | **Resolved (verified)** | Success output is fixed text (`migrateCli.ts:124`, `:142`, `:151`); backup output names the file base name only (`:133`, `:142`). Grep of all `d.out`/`d.err` calls in `migrateCli.ts`, `backupCli.ts`, `restoreCli.ts`, `checkCli.ts`, `pruneCli.ts` and `tools.ts` found no interpolation of a database file or directory path; they name variables (`JOSSCHAT_DATABASE_FILE`, `JOSSCHAT_BACKUP_DIR`), commands, base names and counts. Lock refusal messages use `basename` (`lockFile.ts:113-127`). Residual (info): `migrateCli.ts:113` and `:147` print `error.message` of a thrown driver or migration error; SQLite and Drizzle messages do not contain file paths in the cases seen in tests, but this was not proven for every error. `databaseCli.test.ts` and `migrateCli.test.ts` assert no path appears in the messages they cover. |
| D-09 exit paths and shutdown | **Resolved (verified)** | `shutdown.ts:24-72`: first call stops the runtime, starts an unref'd 10 000 ms deadline timer (`:17`, `:22`, `:54-61`) and closes the server; `finish` closes the database, releases the lock, then exits, exactly once (`:40-46`), on server close, on deadline (exit 1, `server.shutdown-timeout`, `:57-58`), and when `closeServer` throws (`:63-68`); each step is guarded so one failure skips no other (`:32-38`). `index.ts:69-85` wires it for `SIGINT`/`SIGTERM` and for `server.on('error')` (previously a bare `process.exit`). Startup failures after the database is open (ICE configuration, services) go through `buildServicesOrRelease`, which closes the database and releases the lock before exit (`startup.ts:52-63`, `index.ts:29-53`). `openApiStorage` releases the lock on every failure path (`startup.ts:39-47`). Tests: `shutdown.test.ts:35-76`, `apiStartup.test.ts`. Residual (info): an uncaught exception after startup is not routed through `shutdown`; this was not in the approved scope. |
| D-10 no retention | **Resolved (verified)** | `db:prune` script (`apps/api/package.json:15`); `pruneExpired` deletes sessions expired more than 7 days ago and verifications expired before now in one transaction, and touches no report, block or attestation (`tools.ts:211-233`); `pruneCli.ts:53` takes a shared lock, prints counts only (`:63-64`). Tests: `prune.test.ts:50-88` (boundary values, untouched moderation data, rollback). |
| D-11 no backup, restore, check tooling or guide | **Tooling resolved (verified); documentation pending 7.3** | `db:backup`, `db:restore`, `db:check`, `db:prune` (`apps/api/package.json:12-15`); backup uses `VACUUM INTO` from a read-only connection and an integrity check (`tools.ts:138-190`); `db:check` runs `integrity_check` and `foreign_key_check` on a consistent `VACUUM INTO` snapshot, deletes the snapshot afterwards and prints only counts per table (`tools.ts:121-132`, `:205-209`, `checkCli.ts:65-72`); restore takes an exclusive lock (`restoreCli.ts:100`) and prints a data-loss warning (`:53-58`). Tests: `tools.test.ts`, `restore.test.ts`. The operations guide and storage requirement statement are **pending 7.3**. |
| D-06, D-07, D-12 | Unchanged, as decided | Preserved or deferred; no schema or hook change (`schema.ts`, `auth.ts` unmodified). |
| S-01 esbuild advisory | **Unchanged, accepted** | `pnpm audit --prod` run once: exit 1, 1 moderate advisory (GHSA-67mh-4wv8-2f99, esbuild `<=0.24.2`), same path `apps__api>better-auth>drizzle-kit>@esbuild-kit/esm-loader>@esbuild-kit/core-utils>esbuild` as in the original audit. No dependency, lockfile or manifest change (see "Scope and unchanged inputs"), so the status is the one approved on 2026-12-02. |
| S-02 | Deferred, unchanged | No dependency change. |
| L-02 to L-06 | Re-verified in the final checkpoint report | `THIRD_PARTY_NOTICES.md` and the build emission are being written by task 7.2 and were not checked here. L-01 is unchanged (no dependency change). |

### SQLite integrity check with the new tooling

- Command: `pnpm --filter @josschat/api db:check` from the repository root.
- First attempt result: **refused**, exit 1, message `Database file not found (JOSSCHAT_DATABASE_FILE). To create a new database run \`pnpm --filter @josschat/api db:migrate --init\`.` Cause: the executing shell had `JOSSCHAT_DATABASE_FILE` exported with a different value than the developer `.env` (`JOSSCHAT_DATABASE_FILE=josschat.db`), and the shell value takes precedence over `.env`. That file does not exist, so the new existing-file refusal worked as designed. The refusal was not worked around inside the tool.
- Second run with `JOSSCHAT_DATABASE_FILE=josschat.db` set on the command line (the developer's configured file, `NODE_ENV=development`), from `apps/api` through `pnpm db:check`: **OK**, exit 0. The developer API was running and held its shared lock (`josschat.db.locks/api.json`, live process); `db:check` took a shared lock beside it, completed, and left only `api.json` in the lock directory. Database file size and WAL state were unchanged by the check (110 592 bytes, WAL 0 bytes). The tool's snapshot was created and deleted by the tool itself (`tools.ts:195-209`); no snapshot was left behind.
- No table violation counts were reported (the tool prints counts only on a problem).

### New findings and unresolved items

No new finding above info level, and no finding of the approved set is unresolved except those that depend on other tasks:

| ID | Severity | Status |
|---|---|---|
| D-11 (documentation part) | info | Pending task 7.3. |
| L-02, L-03, L-04, L-05, L-06 | per original audit | To be re-verified in the final checkpoint report after task 7.2. |
| N-01 | info | `migrateCli.ts:113` and `:147` print the driver or migration error message unfiltered (see D-08 residual). Suggest a fixed message or a path-redaction test if a driver error that includes a path is ever seen. |
| N-02 | info | Uncaught exceptions and unhandled rejections after startup do not run `shutdown` (see D-09 residual). Not part of Requirement 7. |
| N-03 | info | Operator shells that export `JOSSCHAT_DATABASE_FILE` override `.env` silently, so a tool can target a different file than the API. The new existing-file refusal prevents silent creation; a documentation note belongs in the 7.3 guide. |

### Commands run (re-verification)

- `git diff --stat HEAD -- pnpm-lock.yaml package.json apps/*/package.json packages/*/package.json`; `git diff HEAD -- .gitignore apps/api/package.json`; `git status --short`
- `pnpm --filter @josschat/api db:check` (refused, see above); `JOSSCHAT_DATABASE_FILE=josschat.db pnpm db:check` in `apps/api` (OK)
- `pnpm audit --prod` (exit 1, 1 moderate, S-01)
- `pnpm exec vitest --run src/infrastructure src/apiStartup.test.ts` in `apps/api` (185 tests passed)
- Read-only inspection of `client.ts`, `pendingMigrations.ts`, `startupCheck.ts`, `migrate.ts`, `migrateCli.ts`, `backupCli.ts`, `restoreCli.ts`, `checkCli.ts`, `pruneCli.ts`, `tools.ts`, `lockFile.ts`, `shutdown.ts`, `startup.ts`, `index.ts`, `scripts/testers.ts`; grep of CLI output calls and raw SQL use

### Re-verification of L-02 to L-06 after task 7.2 (2026-12-02)

Read-only. Task 7.2 created `THIRD_PARTY_NOTICES.md`, so the sentence "Not created yet" in the section "Attribution requirements" is outdated; the file now exists. Evidence below comes from the working tree (the notices file is not committed yet) and from the existing `apps/web/dist` build output, which git ignores.

Checks run: `ls -l THIRD_PARTY_NOTICES.md apps/web/dist/THIRD_PARTY_NOTICES.txt`; `cmp THIRD_PARTY_NOTICES.md apps/web/dist/THIRD_PARTY_NOTICES.txt` (no difference, both 56 928 bytes); `grep` of section headings and license markers in the notices file; read of the emission plugin `josschat-third-party-notices` in `apps/web/vite.config.ts` (emits the root file unchanged as `THIRD_PARTY_NOTICES.txt`); `npm view @mediapipe/tasks-vision version` (returned 1.2.3). Issue 6403 was not fetched again in this step; its state is the one recorded in check F.

| Finding | Status | Evidence |
|---|---|---|
| L-02 MediaPipe Apache-2.0 text and notice | **Partly resolved** | The root file has a section for `@mediapipe/tasks-vision` 1.2.3 with the file hashes and the full Apache License 2.0 text, plus the upstream notice for `utf` files. The same text is in the built `dist/THIRD_PARTY_NOTICES.txt` (byte-identical). Still open: licenses of third-party code compiled into the WASM are unknown (see L-06), and the package ships no NOTICE file. |
| L-03 model licenses | **Resolved as documented, with a source limit** | The file has entries for `hand_landmarker.task` and `face_landmarker.task` (float16, version 1) with Apache-2.0, source URLs and hashes. The license evidence comes from model cards and PDFs hosted on Hugging Face, not from a Google-hosted copy (see check E). |
| L-04 no notices file, no repository license | **Notices resolved; repository license intentionally not selected** | `THIRD_PARTY_NOTICES.md` exists at the repository root. No LICENSE file exists and the notices file says "Repository license: not selected". Choosing a license for JossChat's own code remains a user decision. |
| L-05 web build ships no notices | **Resolved for the build output (verified)** | `dist/THIRD_PARTY_NOTICES.txt` is present and identical to the root file. It has sections for `three` 0.187.0, `svelte` 5.59.2, `zod` 4.6.7, `clsx` 2.1.1 and `esm-env` 1.2.2 (the last two are listed because the Svelte runtime imports them, not because they were found in the minified bundle). The file is emitted by the build only, so a `dist` built before the plugin existed would lack it; rebuild before any release. Whether the served URL `/THIRD_PARTY_NOTICES.txt` returns the file was not tested in a browser or with a server. |
| L-06 upstream WASM notices | **Unresolved upstream; not claimed compliant** | `npm view` shows 1.2.3 as the latest release, which still contains no NOTICE or LICENSE file. The notices file states the gap and links issue 6403. Re-check issue 6403 and the npm `@mediapipe/tasks-vision` latest version before closed beta. If upstream publishes a NOTICE, third-party inventory or a new release, update `THIRD_PARTY_NOTICES.md` and the pinned version, hashes and `setup-models.mjs` together. |

## Follow-up items

Items that remain open after M4.1 approval. Evidence is taken from the sections above; nothing new was checked for this list. IDs starting with `F-` are new and cover items that had no audit ID. Severities are those recorded in the report; `F-` items use `info` unless noted.

### Dependencies

| ID | Severity | What it is | Why deferred or accepted | Revisit trigger | Suggested action |
|---|---|---|---|---|---|
| S-01 | moderate (pnpm audit); effective low | esbuild GHSA-67mh-4wv8-2f99 (`<=0.24.2`) reached through `drizzle-kit` > `@esbuild-kit/esm-loader` > `@esbuild-kit/core-utils` > esbuild 0.18.20. Dev-only. | Accepted temporarily on 2026-12-02. Check A found no esbuild `serve` use in our tooling. No pnpm override, because it changes the lockfile and may break `db:generate`. | `drizzle-kit` drops `@esbuild-kit/*`, or before public launch. | Re-run `pnpm audit` and `pnpm audit --prod`. Upgrade `drizzle-kit` if a release without `@esbuild-kit/*` exists (not verified), otherwise reconsider an override with a `db:generate` check on a scratch copy. |
| S-02 | low | `@esbuild-kit/core-utils` 3.3.2 and `@esbuild-kit/esm-loader` 2.6.5 are deprecated ("Merged into tsx"). They cause S-01. | Deferred. Fix depends on an upstream `drizzle-kit` release. | Same as S-01. | Track `drizzle-kit` releases; close S-01 and S-02 together. |

### Database

| ID | Severity | What it is | Why deferred or accepted | Revisit trigger | Suggested action |
|---|---|---|---|---|---|
| D-06 | low | `block` and `report` foreign keys to `user` use `ON DELETE no action`, so deleting a user with Blocks or Reports fails. | Accepted. No user-deletion path exists, and keeping moderation history may be intended. | When account deletion is designed. | Decide keep, anonymize or cascade in a user-deletion design, then add a migration. |
| D-07 | info | `listReports` sorts by `report.created_at`, which has no index. | Accepted. Fine at closed-beta size (limit 1000). | Report volume grows noticeably. | Add an index on `report.created_at` in a later migration. |
| D-12 | low | `session.user_agent` is persisted because the session hooks null only `ipAddress`. Stored values were not inspected. | Deferred. Not covered by Requirement 8.1; the closed beta may not need it. | Privacy and trust-and-safety review. | One-line change in the session hooks (`auth.ts`) to null `userAgent`, with a test like the existing `ip_address` assertion. |
| N-01 | info | `migrateCli` prints raw driver or migration `error.message` (`migrateCli.ts:113`, `:147`). That it is path-free is not proven for every error. | Not seen to contain a path in tests. Out of approved scope. | A driver error containing a path is observed, or the next CLI change. | Print a fixed message, or add a path-redaction test. |
| N-02 | info | Uncaught exceptions and unhandled rejections after startup do not run `shutdown`. | Not part of Requirement 7. | Before closed beta, or the next change to `index.ts`. | Route them through the bounded shutdown so the database closes and the lock is released. |
| N-03 | info | An exported `JOSSCHAT_DATABASE_FILE` in the shell overrides `.env`, so a tool can target a different file than the API. | The existing-file refusal prevents silent creation. Documented in the README. | Any operator confusion or new tooling that reads the variable. | Keep the README note; mention it in operator-facing messages if it recurs. |

### License and attribution

| ID | Severity | What it is | Why deferred or accepted | Revisit trigger | Suggested action |
|---|---|---|---|---|---|
| L-01 | low | `lightningcss` 1.33.0 (MPL-2.0), a Vite build tool, not in the built bundle (check D). | Accepted. Obligations apply only when distributing the MPL files or modified copies. | Any artifact that ships `node_modules` build tools. | No action. Re-check with `pnpm licenses list --prod --json` after dependency changes. |
| L-06 | low | Upstream has not published third-party notices for the MediaPipe WASM (issue google-ai-edge/mediapipe#6403, closed, last reporter comment 2026-11-30 unanswered). `@mediapipe/tasks-vision` latest is still 1.2.3 with no NOTICE or LICENSE. | Cannot be fixed on our side. `THIRD_PARTY_NOTICES.md` states the gap. Full compliance for the compiled WASM is not claimed, and the licensing uncertainty stays documented. | Before closed beta and before any public launch. | Re-check the issue and the npm package. If upstream publishes a NOTICE, inventory or new release, update `THIRD_PARTY_NOTICES.md`, the pinned version, hashes and `setup-models.mjs` together. |
| F-01 | info | Model-license source note: the Apache-2.0 evidence for the two `.task` models comes from model cards and PDFs hosted on Hugging Face (`litert-community`), not Google domains. Google's guides link those cards. Guessed Google-hosted URLs returned 404. | Accepted. No Google-hosted copy found (L-03 residual). | Before public launch, or if Google publishes a hosted model card. | Look for a Google-hosted card; keep the source URLs in `THIRD_PARTY_NOTICES.md`. |
| F-02 | info | No repository license is selected (L-04). `THIRD_PARTY_NOTICES.md` says "Repository license: not selected". | Choosing a license for JossChat's own code is a user decision. | Before closed beta or any distribution of the code. | Obtain explicit user approval before adding a LICENSE file. |

### Build and tests

| ID | Severity | What it is | Why deferred or accepted | Revisit trigger | Suggested action |
|---|---|---|---|---|---|
| F-03 | info | The web main bundle grew from 892.57 kB (M3 diagnostics build, check D) to 920.06 kB (M4.1 final build) with no change under `apps/web/src`. Cause unexplained. | Not investigated in M4.1. | Before the next release. | Compare dependency versions, Vite plugins (the notices plugin in `vite.config.ts` is one candidate, unverified) and build output between the two builds. Record the cause. |
| F-04 | info | Flaky tests under parallel load: `gestureEngine` tests (5 s timeouts) and e2e `effectsAndFallbacks.spec.ts:123` (30 s). Both passed on rerun. | Not a product defect as far as known. A fix is outside M4.1 scope. | Next time CI or a full-suite run fails on these tests. | In a separate change, run package suites sequentially or raise the timeouts. Do not hide a real failure. |

### Tooling and manual verification

| ID | Severity | What it is | Why deferred or accepted | Revisit trigger | Suggested action |
|---|---|---|---|---|---|
| F-05 | info | The Dependency Guard and Migration Guard hooks have not been observed firing in normal development. | Needs a real dependency or migration change to observe. | The next dependency or migration change. | Watch for the hook output on that change; fix the hook if it does not fire. |
| F-06 | info | Manual verification steps in `docs/m4-1-manual-verification.md` and `docs/m3-*-manual-verification.md` are still pending on real hardware or a real host. | Cannot be done in an automated session. | Before closed beta. | Run the steps, record results separately from automated checks, and mark each step done or failed. |
| F-07 | info | The e2e `app.test.ts` fixture was changed in the final checkpoint to use an absolute database path. | Needed because the API now refuses a missing database file. | Next review of the e2e fixtures. | Confirm the fixture still isolates the test database and leaves no files behind. |

### Not-checked items still open

| ID | Severity | What it is | Why deferred or accepted | Revisit trigger | Suggested action |
|---|---|---|---|---|---|
| F-08 | info | The audit's "Not checked" list is still open: Google-hosted model-card PDFs (see F-01); licenses of code compiled into the MediaPipe WASM (see L-06); whether `clsx` and `esm-env` are inlined in the web bundle; schema and snapshot agreement through drizzle-kit tooling (compared manually only); stored `session.user_agent` values and unused `account` token columns (see D-12); licenses of dev-only dependencies (only `--prod` was listed); issue 6403 status after 2026-11-30. | Each was out of reach or out of approved scope. | Closed beta readiness review. | Re-check each item when its related finding is revisited. The items not tied to another ID need their own check: the `clsx` and `esm-env` inlining, drizzle-kit snapshot agreement and dev-only licenses. |
