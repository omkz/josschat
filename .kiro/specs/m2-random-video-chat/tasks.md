# Implementation Plan: M2 Random Video Chat

## Overview

This plan adds `packages/shared` and `apps/api` to the workspace and extends `apps/web`, in thin vertical slices: shared protocol schemas, API foundation, database, Better Auth and operator scripts, attestation, the signaling socket, the pure Matchmaker, the ICE credential provider, signal forwarding, moderation, the web RTC engine, the chat state machine, the Login and Lobby_Chat views, Playwright two-browser e2e, and documentation. All code is TypeScript, as in the design. M1 engines and the Playground session are reused without rewrites; the guest `/playground` keeps its M1 behavior.

Property tests cover exactly the seven Correctness Properties in the design. They are required, not optional, because they guard protocol, matchmaking and security invariants. The same applies to the security, protocol and Matchmaker unit and integration tests. Each dependency is installed in the first task that uses it.

The Negotiation_Generation follows the design: the API_Server owns and increments it (on an accepted `resume` or `restart-ice`). Clients never increment it.

## Tasks

- [ ] 1. Add `packages/shared` with protocol schemas
  - [ ] 1.1 Scaffold `packages/shared` and register it in the workspace
    - Add `packages/*` to `pnpm-workspace.yaml`; create `packages/shared` (`@josschat/shared`) with strict tsconfig, Vitest, `test`/`typecheck` scripts, and install `zod`
    - Export `PROTOCOL_VERSION`, `MAX_SIGNALING_MESSAGE_BYTES`, `REPORT_REASONS` and the design's constants table
    - _Requirements: 1.1, 1.6_
  - [ ] 1.2 Implement signaling schemas and `parseSignalingMessage`
    - `clientMessage` and `serverMessage` discriminated unions from the design, with bounded `matchIdSchema`, `sdpSchema`, `iceCandidateSchema`, `iceConfigSchema`, `errorCodeSchema`; `matchId` and `gen` on every SDP/ICE message
    - `parseSignalingMessage(raw, schema)` checks byte size before `JSON.parse` and returns a typed result or `oversize | invalid-json | schema | unsupported-version`
    - _Requirements: 5.4, 5.5, 5.9, 8.1, 8.9_
  - [ ] 1.3 Write unit tests for the shared schemas
    - Valid messages of every type, invalid fields, unsupported version, size limit at and above 16 KiB
    - _Requirements: 17.1, 5.4, 5.5_
  - [ ] 1.4 Write property test for signaling round-trip
    - **Property 1: Signaling round-trip**
    - **Validates: Requirements 5.10**
  - [ ] 1.5 Write property test for rejection of oversized or malformed messages
    - **Property 2: Oversized or malformed messages are rejected**
    - **Validates: Requirements 5.4, 5.5**

- [ ] 2. Build the `apps/api` foundation and root commands
  - [ ] 2.1 Scaffold `apps/api` with the config loader
    - Create `apps/api` (`@josschat/api`) with strict tsconfig and Vitest; install `hono`, `@hono/node-server`, `tsx`
    - `src/infrastructure/config.ts` reads env vars from the design's Configuration table once; a missing or invalid value exits naming the variable and never prints values
    - _Requirements: 1.1, 1.7, 1.8_
  - [ ] 2.2 Implement the app factory, Node entry, Origin guard and logger
    - `src/app.ts` Hono factory; `src/index.ts` listens on loopback in development
    - `src/middleware/origin.ts` rejects state-changing `/api` requests outside Allowed_Origins with 403; Allowed_Origins includes `https://` origins for `JOSSCHAT_DEV_ALLOWED_HOSTS` in development
    - Small logger that accepts only internal ids, event types and durations; no debug or unauthenticated dev routes
    - _Requirements: 1.2, 1.4, 5.3, 15.1, 15.2, 16.2, 16.3_
  - [ ] 2.3 Wire root `pnpm dev`, `pnpm test`, `pnpm typecheck` and the Vite dev proxy
    - Root scripts run all workspace packages with pnpm only (no orchestrator) and fail when any package fails; `pnpm dev` starts Vite and the API_Server
    - Vite proxy forwards same-origin `/api` and `/ws` (with WebSocket upgrade) to the API_Server
    - _Requirements: 1.3, 1.5_
  - [ ] 2.4 Write unit tests for config, Origin guard, logger and import boundaries
    - Missing/invalid variable names the variable without its value; Origin 403 on missing or disallowed origin; dev tunnel host origin accepted; logger drops non-allowlisted fields
    - Boundary test: `packages/shared` imports nothing from `apps/`, `apps/web/src/engines/` imports no Svelte or UI module
    - _Requirements: 1.6, 1.7, 5.3, 15.2, 16.2_

- [ ] 3. Add the database and migrations
  - [ ] 3.1 Define Drizzle schema and migrations
    - Install `drizzle-orm`, `better-sqlite3`, `drizzle-kit`; `src/infrastructure/database/` with the Better Auth tables (including admin plugin fields) and the `attestation`, `block` (with indexed `pairKey`), `report` tables from the design; no IP column outside the Better Auth session table
    - Generate versioned migrations into `apps/api/drizzle/`; add `pnpm --filter @josschat/api db:migrate`; gitignore local database files
    - _Requirements: 2.1, 2.2, 2.4, 15.3_
  - [ ] 3.2 Detect pending migrations at startup
    - Compare `drizzle/meta/_journal.json` with `__drizzle_migrations`; exit naming the migrate command when any are pending
    - _Requirements: 2.3_
  - [ ] 3.3 Write tests for migrations and persistence
    - Temporary database: pending migrations detected and reported; rows survive close and reopen
    - _Requirements: 2.3, 2.5_

- [ ] 4. Add Better Auth and the operator account script
  - [ ] 4.1 Configure the Better Auth instance and auth routes
    - Install `better-auth`; `src/modules/auth/`: email/password with `disableSignUp: true`, Drizzle adapter, admin plugin with `adminRoles` set to a role no account holds, HTTP-only SameSite=Lax cookies with Secure outside development, `rateLimit.storage: 'memory'`
    - `databaseHooks.session.create.before` and `update.before` set `ipAddress` to null
    - Mount under `/api/auth`; answer every `/api/auth/admin/*` path with 404 before Better Auth; add `GET /api/me` (session only, no partner data)
    - _Requirements: 3.1, 3.2, 3.9, 3.14, 15.3, 15.5_
  - [ ] 4.2 Add the in-memory sign-in limiter
    - Limit `POST /api/auth/sign-in/email` to 5 attempts per minute per (client IP, normalized email) with 429 "too many attempts"; IP from `getConnInfo`, `X-Forwarded-For` trusted only from the configured proxy
    - _Requirements: 3.8, 15.5_
  - [ ] 4.3 Implement the operator account script
    - `apps/api/scripts/testers.ts` commands: create (email argument, password from interactive prompt or stdin, reject under 12 characters, never print it, role `user`), disable (`banUser` + `revokeUserSessions`), enable (`unbanUser`), revoke sessions
    - _Requirements: 3.3, 3.4, 3.5, 3.14_
  - [ ] 4.4 Write auth integration tests
    - In-process Hono with a temporary database: sign-up rejected and no account created; invalid and disabled credentials give the same generic error; sixth attempt per IP+email returns 429; cookie attributes; every `session.ip_address` null and no rate-limit table; `/api/auth/admin/*` 404 with and without a session; script-created accounts have role `user` and short passwords are rejected
    - _Requirements: 3.1, 3.2, 3.4, 3.7, 3.8, 3.9, 3.14, 15.5, 17.4_

- [ ] 5. Add adult self-attestation
  - [ ] 5.1 Implement the users module
    - `POST /api/attestation` (session + Origin) stores user, timestamp and `ATTESTATION_TERMS_VERSION`; `isEligible(session)` requires a valid session, an enabled account and a current attestation; `/api/me` returns attestation status and current terms version
    - _Requirements: 4.3, 4.4, 4.5, 6.5_
  - [ ] 5.2 Write attestation tests
    - Attestation stored with terms version; missing and outdated versions make `isEligible` false; disabled account is not eligible
    - _Requirements: 4.3, 4.4, 4.5_

- [ ] 6. Checkpoint - Backend core
  - Run `pnpm test` and `pnpm typecheck` at the root, including the unchanged M1 suites; do not bypass failures. Ensure all tests pass, ask the user if questions arise.

- [ ] 7. Implement the signaling socket
  - [ ] 7.1 Add WebSocket upgrade wiring and guard
    - Install `ws`; `src/infrastructure/websocket.ts` creates `WebSocketServer({ noServer: true })` and passes it to `serve`; `src/modules/signaling/` uses `upgradeWebSocket` with Origin check (403) and session check (401) before accepting
    - _Requirements: 1.2, 5.1, 5.2_
  - [ ] 7.2 Implement the connection registry
    - `testerId → { socket, generation }`; new socket bumps generation and closes the older with 4000 `replaced`; messages from non-current generations are discarded; close releases rate-limit state, heartbeat timer and queue entry
    - _Requirements: 5.7, 5.12, 14.4_
  - [ ] 7.3 Implement message validation and the per-connection rate limiter
    - Pure token bucket (20/s, burst 40) with injected clock; validate every message with `parseSignalingMessage`; reply with typed `error` and discard; second violation within 10 s closes with 4008
    - _Requirements: 5.4, 5.5, 5.6_
  - [ ] 7.4 Add heartbeat, session revalidation and `hello`
    - `ping` every 20 s, close after two missed `pong`s; re-check the session on an interval and close with 4001 within 60 s of revocation or expiry; send `hello` with `relayAvailable` and state after every accepted upgrade
    - _Requirements: 3.11, 5.8_
  - [ ] 7.5 Write unit tests for the rate limiter and registry
    - Burst then excess discarded; repeat violation closes; replaced socket closed with 4000 and its later messages ignored; close releases state
    - _Requirements: 5.6, 5.7, 5.12, 14.4_

- [ ] 8. Implement the pure Matchmaker
  - [ ] 8.1 Implement queue and pairing
    - `src/modules/matchmaking/matchmaker.ts`: class with injected `clock`, random source and `isBlocked(pairKey)`; `join`, `cancel`, `stop`, `disconnect` while searching; duplicate joins ignored; random pairing skipping blocked pairs; unguessable Match_ID; deterministic Offerer; returns commands instead of performing I/O
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 7.2_
  - [ ] 8.2 Implement Next, Rematch_Cooldown, retry tick and Match_History
    - `next` ends the match, notifies the partner, starts `REMATCH_COOLDOWN_MS`, requeues both; pairing prefers non-cooldown pairs; `tick(now)` pairs a cooldown pair on expiry when no other partner exists; Match_History pruned to `REPORT_WINDOW_MS`; `blockEnded(pairKey)`
    - _Requirements: 6.10, 6.11, 6.12, 7.1, 7.3, 12.4_
  - [ ] 8.3 Implement grace, resume, generations and connect timeout
    - `disconnect` during a match keeps it for `RECONNECT_GRACE_MS`; `resume(testerId, matchId, peerAlive)` increments `gen` and returns `renegotiate`; grace expiry ends the match; `restartIce` accepted only from the Offerer at the current gen, once per gen; `peerConnected`, `connectFailed`; reaper ends matches not connected within `CONNECT_TIMEOUT_MS`
    - _Requirements: 7.4, 7.5, 7.6, 7.8, 7.9, 8.9_
  - [ ] 8.4 Write Matchmaker unit tests
    - Next, Stop, cancel, Reconnect_Grace, Connect_Timeout, Rematch_Cooldown with automatic retry, blocks after cooldown, duplicate joins; generation changes only on accepted `resume`/`restart-ice`; `renegotiate` follows `peerAlive`; Answerer restart ignored
    - _Requirements: 17.3, 6.3, 6.6, 6.10, 6.11, 6.12, 7.1, 7.4, 7.5, 7.6, 7.8, 7.9_
  - [ ] 8.5 Write property test for Matchmaker invariants
    - **Property 3: Matchmaker single-slot and block/cooldown invariants**
    - **Validates: Requirements 6.3, 6.4, 6.9, 6.10**

- [ ] 9. Implement the Ice_Credential_Provider
  - [ ] 9.1 Implement the provider interface and coturn REST credentials
    - `src/infrastructure/ice/`: `IceCredentialProvider` with `relayAvailable` and `issue(now)`; STUN always, TURN only when configured; username `<unixExpiry>:<randomOpaqueId>`, credential `base64(HMAC-SHA1(secret, username))`, `TURN_CREDENTIAL_TTL_MS`; config requires the secret when TURN URLs are set
    - _Requirements: 9.1, 9.2, 9.3, 9.9_
  - [ ] 9.2 Write Ice_Credential_Provider unit tests
    - Expiry equals now + TTL; opaque id has no account data; HMAC matches a known vector; no output contains the secret; STUN-only when unconfigured with `relayAvailable` false
    - _Requirements: 17.5, 9.2, 9.3_

- [ ] 10. Wire matchmaking and signal forwarding into the socket
  - [ ] 10.1 Implement the pure forwarding guard
    - `src/modules/signaling/forwarding.ts`: forward only to the partner of the sender's Current_Match when `matchId` and `gen` match, the socket is current, the partner socket is open, offers come from the Offerer and answers from the Answerer; cap forwarded ICE at `ICE_BUFFER_MAX` per tester per match
    - _Requirements: 8.2, 8.3, 8.5, 8.7, 8.9, 5.12_
  - [ ] 10.2 Connect the Matchmaker and forwarding to the signaling handler
    - Handle `join` (eligibility check, "attestation required" error, privacy join refused when relay is unavailable), `cancel`, `next`, `stop`, `resume`, `restart-ice`, `peer-connected`, `connect-failed`; execute Matchmaker commands (send `matched`/`match-resumed`/`partner-resumed`/`negotiation` with issued ICE_Config, `partner-left`, `match-ended`); single tick interval; `hello` reports `resumable`
    - _Requirements: 4.4, 4.5, 6.1, 6.2, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.8, 7.9, 9.1, 9.5, 15.1_
  - [ ] 10.3 Write property test for server forwarding
    - **Property 6: Server forwards signals only within the sender's Current_Match**
    - **Validates: Requirements 8.2, 8.3, 8.9, 5.12**
  - [ ] 10.4 Write signaling integration tests
    - In-process server and temporary database with `ws` clients: Origin 403, unauthenticated 401, join without attestation rejected, rate limit closes, session revocation closes with 4001, Replaced_Close, two testers matched and SDP/ICE forwarded only within the Current_Match and generation, `hello` reports a resumable match after a socket drop, privacy join refused without TURN
    - _Requirements: 17.4, 4.4, 5.1, 5.2, 5.6, 5.7, 3.11, 8.2, 8.3, 9.5_

- [ ] 11. Implement moderation
  - [ ] 11.1 Implement report and block services and routes
    - `src/modules/moderation/`: resolve the target from `matchId` in the Current_Match or Match_History within `REPORT_WINDOW_MS`, ignoring other body fields; 404 `unknown-match` stores nothing; report rate limit 10/hour; Block and Report in one transaction; end the Current_Match and requeue only when the target is its partner; return `{ ended }`; `POST /api/report` and `POST /api/block` with session and Origin checks; no partner email or id in responses
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.9, 12.10, 12.11, 15.4_
  - [ ] 11.2 Add report and block commands to the operator script
    - List Reports (metadata only) and remove a Block
    - _Requirements: 3.14, 12.8_
  - [ ] 11.3 Write property test for report/block termination
    - **Property 7: Report/block ends the Current_Match only for its partner**
    - **Validates: Requirements 12.1, 12.2, 12.4, 12.9, 12.10, 12.11**
  - [ ] 11.4 Write moderation integration tests
    - Report and block of the current partner end the match and send `partner-left`; previous-match target keeps the Current_Match; unknown or expired Match_ID returns 404 with nothing stored; client-supplied tester ids ignored; eleventh report in an hour rejected; Report rows contain only metadata; blocked pair never rematched
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.9, 12.10, 12.11, 6.3_

- [ ] 12. Checkpoint - Signaling and matchmaking
  - Run `pnpm test` and `pnpm typecheck` at the root, including M1 suites; do not bypass failures. Ensure all tests pass, ask the user if questions arise.

- [ ] 13. Implement the web RTC engine (`apps/web/src/engines/rtc/`)
  - [ ] 13.1 Implement `signalingClient.ts`
    - Add `@josschat/shared` to `apps/web`; one WebSocket to `/ws`; validate inbound messages and drop invalid ones; reply `pong`; backoff 1 s to 30 s for non-terminal closes; 4000 and 4001 are terminal and reported to the caller
    - _Requirements: 5.9, 5.11, 3.11, 7.7_
  - [ ] 13.2 Implement `signalRouter.ts`
    - Pure `shouldApply(message, current)` on Match_ID and generation; ICE buffer up to `ICE_BUFFER_MAX` flushed in arrival order after the remote description; buffer cleared whenever `current` changes
    - _Requirements: 8.4, 8.6, 8.8, 8.9, 7.10_
  - [ ] 13.3 Write property test for client stale-signal filtering
    - **Property 4: Client applies only Current_Match signals**
    - **Validates: Requirements 8.4, 8.8, 8.9**
  - [ ] 13.4 Write property test for ICE buffering
    - **Property 5: ICE buffering preserves arrival order and bound**
    - **Validates: Requirements 8.6**
  - [ ] 13.5 Implement `peerConnection.ts`
    - Create `RTCPeerConnection` from the issued ICE_Config, relay-only when Privacy_Mode is on; reserve the Audio_Transceiver and add the video track in the initial negotiation; fixed Offerer/Answerer roles; `ice-restart` via `setConfiguration` + `createOffer({ iceRestart: true })`, `fresh` rebuild; Offerer requests one restart on ICE `failed` and reports `connect-failed` after `ICE_RESTART_GRACE_MS` (`relay-failed` in Privacy_Mode); `close()` releases everything; async steps guarded by Match_ID
    - _Requirements: 7.9, 7.10, 8.5, 9.4, 9.6, 9.7, 10.4, 14.1, 14.5_
  - [ ] 13.6 Implement `mediaBoundary.ts`
    - `captureStream(CAPTURE_FPS)` on `render.canvas`; separate audio-only `getUserMedia`; mute via `track.enabled`; camera-off via blank track and `replaceTrack`; mic retry via `replaceTrack`; canvas replacement on `render.onStateChange` `ready` with a new canvas (blank kept while camera is off, old track stopped); stop outgoing tracks on Stop; results released when the Match changed
    - _Requirements: 10.1, 10.2, 10.3, 10.8, 10.12, 10.13, 11.1, 11.2, 11.3, 11.4, 14.2, 14.5_
  - [ ] 13.7 Write RTC engine unit tests with labelled fakes
    - Fakes labelled as mocks for WebSocket, `RTCPeerConnection`, `MediaStreamTrack`, canvas: client backoff and terminal codes; router flush and cleanup on match change; peer close and late async results released; restart only by Offerer; mediaBoundary mute, camera-off, mic retry and canvas replacement call `replaceTrack` and never renegotiate, same-canvas restore does nothing
    - _Requirements: 17.6, 17.8, 5.11, 7.7, 7.10, 8.6, 10.12, 10.13, 11.4, 14.5_

- [ ] 14. Checkpoint - Web RTC engine
  - Run `pnpm test` and `pnpm typecheck` at the root, including M1 suites; do not bypass failures. Ensure all tests pass, ask the user if questions arise.

- [ ] 15. Implement the chat state machine
  - [ ] 15.1 Implement `chatMachine.ts`
    - Pure reducer `(state, event) => { state, effects }` over `idle | searching | connecting | connected | reconnecting | ended | replaced | error`; user intents, socket messages, peer transitions and injected-clock timers (Connect_Timeout, search elapsed); Privacy_Mode changes only in idle; privacy refusal and relay failure messages; report/block outcome by `ended`
    - _Requirements: 6.1, 6.8, 7.2, 7.3, 7.7, 7.8, 9.5, 9.6, 9.8, 12.7, 12.9, 12.11, 13.2, 13.3, 14.6_
  - [ ] 15.2 Implement the effect runner `chatController.ts`
    - Framework-independent runner executing effect descriptors against signalingClient, signalRouter, peerConnection and mediaBoundary; publishes only UI-relevant state; `dispose()` closes peer and socket and stops tracks
    - _Requirements: 7.10, 13.2, 14.1, 14.3_
  - [ ] 15.3 Write chat state machine unit tests
    - Transition table for every state and event, effects emitted, disabled controls per state, replaced and signed-out terminal paths, Start after Stop reaches searching, no peer opened without a match
    - _Requirements: 5.11, 7.8, 13.2, 13.3, 14.6_

- [ ] 16. Implement the web views
  - [ ] 16.1 Extend the view switch and add the auth client
    - `/login` and `/chat` in `view.ts`/`main.ts`; `features/auth/` client for sign-in, sign-out and `/api/me` over same-origin `/api`; guests opening `/chat` go to `/login`; `/playground` unchanged
    - _Requirements: 3.13, 13.7_
  - [ ] 16.2 Implement the Login view
    - Email/password form, generic "Incorrect email or password", "too many attempts" message, navigate to `/chat` on success; no sign-up link, access code or reset flow
    - _Requirements: 3.6, 3.7, 3.8, 3.12_
  - [ ] 16.3 Implement the attestation gate
    - Terms stating self-declaration is not age verification, confirm control posting to `/api/attestation`, shown before any matchmaking control
    - _Requirements: 4.1, 4.2, 4.3_
  - [ ] 16.4 Implement the Lobby_Chat_View
    - Reuse `createPlaygroundSession`, `bindPageLifecycle` and the `{#key}` canvas and render-retry pattern; Remote_Video unmirrored with "Tap to play"; "Partner's video is paused" after `REMOTE_FREEZE_MS`; paused-tab notice from `compositeMayBeFrozen`; M1 error state with audio kept; mic error and retry; Start/Next/Stop/mute/camera/report (reason picker)/block with disabled states; Privacy_Mode indicator persisted in `localStorage`; sign-out; live region; side-by-side at ≥1024 px and stacked below; M1 tokens and Reduced_Motion; no partner identity shown
    - _Requirements: 3.10, 3.11, 9.8, 10.5, 10.6, 10.7, 10.9, 10.10, 10.11, 11.5, 12.3, 12.6, 12.7, 13.1, 13.3, 13.4, 13.5, 13.6, 13.8, 14.3, 15.4_
  - [ ]* 16.5 Write component tests for the views
    - Login error messages, attestation gate ordering, guest redirect, privacy setting persistence
    - _Requirements: 3.7, 3.13, 4.1, 9.8_

- [ ] 17. Add Playwright two-browser end-to-end tests
  - [ ] 17.1 Set up the e2e environment
    - Playwright config starts the API_Server against a temporary migrated database and the web dev server; fixture creates two Tester accounts via the operator script with random passwords; Chromium fake media flags labelled as mock media
    - _Requirements: 17.7, 17.8_
  - [ ] 17.2 Write the two-context chat spec
    - Both contexts sign in, attest, Start, match and reach connected; then Next, Stop and block, asserting Chat_State text
    - _Requirements: 17.7, 6.2, 7.1, 7.2, 12.1_
  - [ ]* 17.3 Write e2e checks for guest redirect and login errors
    - _Requirements: 3.7, 3.13_

- [ ] 18. Write documentation
  - [ ] 18.1 Update README and `.env.example`
    - Real commands for install, migrate, operator script, dev, unit tests, typecheck, e2e; phone testing through an HTTPS tunnel to Vite only; every new variable listed without values
    - _Requirements: 1.8, 1.9, 1.10, 16.1_
  - [ ] 18.2 Add the M2 manual verification procedure and results record
    - `docs/` procedure for two browsers on one computer and computer plus Android Chrome over the tunnel, covering every check in R18.2; results table with device, browser version, date, network, check, pass/fail, all entries "not verified" until run
    - _Requirements: 18.1, 18.2, 18.3, 18.4_

- [ ] 19. Final checkpoint - Full suite and M1 regressions
  - Run `pnpm test`, `pnpm typecheck` and `pnpm test:e2e` at the root and confirm every existing M1 unit and e2e suite still passes alongside M2; do not bypass or skip failing checks. Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional extras; all security, protocol, Matchmaker and property tests are required.
- Property tests use fast-check with at least 100 runs and carry `// Feature: m2-random-video-chat, Property N: <text>`.
- Fakes and fake media are labelled as mocks and appear only in tests.
- Manual device results are recorded in the verification document, never inferred from automated runs.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2", "2.1"] },
    { "id": 2, "tasks": ["1.3", "1.4", "1.5", "2.2"] },
    { "id": 3, "tasks": ["2.3", "2.4"] },
    { "id": 4, "tasks": ["3.1"] },
    { "id": 5, "tasks": ["3.2", "4.1"] },
    { "id": 6, "tasks": ["3.3", "4.2"] },
    { "id": 7, "tasks": ["4.3", "5.1"] },
    { "id": 8, "tasks": ["4.4", "5.2"] },
    { "id": 9, "tasks": ["6"] },
    { "id": 10, "tasks": ["7.1", "8.1", "9.1"] },
    { "id": 11, "tasks": ["7.2", "8.2", "9.2"] },
    { "id": 12, "tasks": ["7.3", "8.3"] },
    { "id": 13, "tasks": ["7.4", "8.4", "8.5"] },
    { "id": 14, "tasks": ["7.5", "10.1"] },
    { "id": 15, "tasks": ["10.2", "10.3"] },
    { "id": 16, "tasks": ["10.4", "11.1"] },
    { "id": 17, "tasks": ["11.2", "11.3", "11.4"] },
    { "id": 18, "tasks": ["12"] },
    { "id": 19, "tasks": ["13.1", "13.2", "13.5", "13.6"] },
    { "id": 20, "tasks": ["13.3", "13.4", "13.7"] },
    { "id": 21, "tasks": ["14"] },
    { "id": 22, "tasks": ["15.1"] },
    { "id": 23, "tasks": ["15.2", "15.3"] },
    { "id": 24, "tasks": ["16.1"] },
    { "id": 25, "tasks": ["16.2", "16.3"] },
    { "id": 26, "tasks": ["16.4"] },
    { "id": 27, "tasks": ["16.5", "17.1"] },
    { "id": 28, "tasks": ["17.2", "17.3"] },
    { "id": 29, "tasks": ["18.1", "18.2"] },
    { "id": 30, "tasks": ["19"] }
  ]
}
```
