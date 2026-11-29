# Requirements Document

## Introduction

Milestone 2 delivers authenticated, one-to-one random video chat for a restricted cohort of adult testers. A tester signs in with a pre-created account, confirms adult self-attestation, waits in a lobby with the local AR preview from M1, is matched at random with another tester, and talks over native WebRTC video and microphone audio. The transmitted video is the existing M1 Composite_Canvas, unmirrored.

M2 adds `apps/api` (Hono on Node.js, SQLite with Drizzle, Better Auth) and `packages/shared` (Zod signaling schemas and shared types), and extends `apps/web`. The M1 engines (`engines/camera`, `engines/tracking`, `engines/gestures`, `engines/effects`, `engines/render`, `engines/quality`, `engines/scheduler`, `engines/diagnostics`) and the Playground session and orchestrator are reused. M2 changes them only where a requirement below needs a new capability, and the guest Playground at `/playground` keeps its M1 behavior.

Out of scope: M3 cross-screen AR events and any DataChannel game protocol, AR consent for shared effects, Spell Duel, Google OAuth, Free/Plus, subscriptions and payments, public matchmaking, the admin dashboard, deployment configuration and hosting-provider choice.

Source of truth: `docs/PRD.md`, `.kiro/steering/` (`product.md`, `tech.md`, `structure.md`) and the completed M1 spec `.kiro/specs/m1-local-ar-playground/`. Adult self-attestation is not age verification. Numbers marked as defaults are named constants that the design may tune; every reported measurement must come from a real run.

## Glossary

- **Web_App**: The `apps/web` Svelte 5 + Vite application, including the M1 Playground and the M2 views.
- **API_Server**: The `apps/api` Hono application on Node.js that serves `/api` HTTP routes and the `/ws` signaling WebSocket.
- **Database**: The SQLite database accessed through Drizzle ORM, with versioned migrations committed to the repository.
- **Auth_Service**: The Better Auth integration inside the API_Server that handles email/password sign-in and sessions.
- **Tester**: A user account in the restricted tester cohort, created by an operator. Testers have no admin role and no payment access.
- **Operator**: A developer with shell access to the API_Server host who runs account-management scripts.
- **Operator_Script**: A documented command-line script that manages Tester accounts through supported Better Auth server APIs.
- **Session**: A Better Auth session bound to one Tester, carried in an HTTP-only cookie.
- **Adult_Attestation**: A Tester's recorded statement, with timestamp and terms version, that the Tester is an adult. Adult_Attestation is self-declared and is not age verification.
- **Eligible_Tester**: A Tester with a valid Session, a current Adult_Attestation and an account that is not disabled.
- **Login_View**: The Web_App view at `/login` with the email/password sign-in form.
- **Lobby_Chat_View**: The single Web_App view at `/chat` that holds the waiting lobby and the active chat, without separate navigation between them.
- **Local_Preview**: The mirrored on-screen display of the Composite_Canvas, as defined in M1.
- **Composite_Canvas**: The unmirrored canvas produced by the M1 Render_Engine (camera frame plus Effect visuals).
- **Outgoing_Video_Track**: The video track obtained from `captureStream` on the Composite_Canvas and sent to the peer.
- **Microphone_Track**: The audio track from a separate microphone `getUserMedia` request, sent to the peer.
- **Audio_Transceiver**: The audio `RTCRtpTransceiver` that the Web_App reserves in the initial negotiation of every Peer_Connection, with or without a Microphone_Track.
- **Outgoing_Media_Boundary**: The point where the Web_App's outgoing tracks hand media to the Peer_Connection. Timing targets at this boundary exclude network transit and remote playback latency.
- **Remote_Video**: The on-screen display of the peer's received video and audio, shown unmirrored.
- **Signaling_Socket**: The authenticated WebSocket connection between the Web_App and the API_Server at `/ws`.
- **Signaling_Message**: A JSON message on the Signaling_Socket that carries a protocol version field and validates against a Zod schema in `packages/shared`.
- **Allowed_Origins**: The configured list of exact origins that the API_Server accepts on WebSocket upgrade and on state-changing HTTP requests.
- **Matchmaker**: The in-memory, single-instance API_Server component that holds the queue and the active matches.
- **Tester_Queue**: The Matchmaker queue for Eligible_Testers. Tester_Queue is the only queue in M2 and is isolated from any later public queue.
- **Match**: A pairing of two Eligible_Testers, identified by a Match_ID.
- **Match_ID**: A server-generated, unguessable identifier for one Match.
- **Current_Match**: The single Match a Tester is part of at a given moment, or none.
- **Negotiation_Generation**: A per-Match counter carried in SDP and ICE Signaling_Messages. The API_Server owns the counter, starts it at 1 for each new Match, and is the only component that increments it, which happens only when the API_Server accepts a resume or an ICE restart request.
- **Stale_Signal**: A Signaling_Message, SDP or ICE candidate whose Match_ID is not the sender's or receiver's Current_Match, or whose Negotiation_Generation is older than the current Negotiation_Generation of that Match.
- **Offerer**, **Answerer**: The WebRTC roles that the Matchmaker assigns to the two Testers of a Match.
- **Peer_Connection**: The `RTCPeerConnection` that the Web_App creates for one Match.
- **Match_History**: The API_Server record of the Matches each Tester took part in, with the partner and the end time, used to validate report and block targets.
- **Rematch_Cooldown**: The period after a Match ends through Next during which the Matchmaker does not pair the same two Testers again, default 5 seconds, named constant `REMATCH_COOLDOWN_MS = 5_000`.
- **Replaced_Close**: The distinct terminal WebSocket close code and reason that the API_Server uses when a newer Signaling_Socket of the same Tester replaces an older one.
- **Chat_State**: The Web_App state of the Lobby_Chat_View: idle, searching, connecting, connected, reconnecting, ended, replaced or error.
- **Reconnect_Grace**: The period, default 10 seconds, during which the API_Server keeps a Current_Match after the Signaling_Socket of one of its Testers closes.
- **Connect_Timeout**: The period, default 20 seconds, from Match creation within which the Peer_Connection must reach the connected state.
- **ICE_Config**: The STUN and TURN server list with credentials that the API_Server issues to a Tester for a Match.
- **Ice_Credential_Provider**: The API_Server component, isolated from core logic, that produces short-lived TURN credentials from backend-only configuration.
- **Privacy_Mode**: A Tester-selected setting under which the Peer_Connection uses relay (TURN) candidates only.
- **Block**: A persistent Database record that prevents two Testers from being matched again.
- **Report**: A persistent Database record of a safety report that contains metadata only: reporter, reported Tester, Match_ID, reason category and timestamp.
- **Report_Reason**: One of a fixed set of reason categories defined in `packages/shared`.
- **Paused_State**: The M1 state in which the page is hidden and rendering and tracking are paused while the camera stays on.
- **Dev_Proxy**: The Vite dev-server proxy that forwards same-origin `/api` and `/ws` requests to the API_Server during development.

## Requirements

### Requirement 1: Workspace, backend foundation and configuration

**User Story:** As a developer, I want the API server and shared package added to the existing workspace with documented commands, so that M2 runs from a clean checkout without disturbing M1.

#### Acceptance Criteria

1. THE repository SHALL add `apps/api` (Hono on Node.js, strict TypeScript) and `packages/shared` (Zod schemas and shared types) to the pnpm workspace, following the layout in `structure.md`.
2. THE API_Server SHALL expose an app factory in `apps/api/src/app.ts` and a Node.js entry point in `apps/api/src/index.ts`, with runtime-specific WebSocket setup isolated in `apps/api/src/infrastructure/`.
3. WHEN `pnpm dev` is run at the repository root, THE repository SHALL start the Vite dev server and the API_Server, and THE Dev_Proxy SHALL forward `/api` and `/ws` to the API_Server.
4. THE API_Server SHALL listen on the loopback interface only in development.
5. THE root `pnpm test` and `pnpm typecheck` commands SHALL run the tests and type checks of `apps/web`, `apps/api` and `packages/shared`, and SHALL fail if any package fails.
6. THE `packages/shared` code SHALL import no module from `apps/`, and THE `apps/web/src/engines/` code SHALL continue to import no Svelte or UI module.
7. WHEN the API_Server starts and a required secret or setting is missing or invalid, THE API_Server SHALL exit with a message that names the missing or invalid variable without printing secret values.
8. THE repository SHALL read every secret from environment variables, SHALL list every variable without real values in `.env.example`, and SHALL contain no hardcoded secret or default password.
9. THE README SHALL document the real commands for install, database migration, Tester account management, development, unit tests, type check and end-to-end tests.
10. THE repository SHALL contain no hosting-provider adapter, deployment configuration or provider-specific code in M2.

### Requirement 2: Database and migrations

**User Story:** As a developer, I want a migrated SQLite schema, so that accounts, attestations, blocks and reports persist across restarts.

#### Acceptance Criteria

1. THE Database SHALL store Better Auth users, accounts and sessions, Adult_Attestation records, Block records and Report records in tables defined with Drizzle.
2. THE repository SHALL contain versioned Drizzle migration files and a documented migration command that applies pending migrations to the Database file named in configuration.
3. IF the API_Server starts against a Database with pending migrations, THEN THE API_Server SHALL exit with a message that names the migration command.
4. THE Database file path SHALL come from configuration, and THE repository SHALL ignore local Database files in Git.
5. WHEN the API_Server restarts, THE Database SHALL retain every Tester account, Adult_Attestation, Block and Report.

### Requirement 3: Tester accounts and sign-in

**User Story:** As a tester, I want to sign in with credentials I received privately, so that only invited testers can reach random chat.

#### Acceptance Criteria

1. THE Auth_Service SHALL support email/password sign-in with public sign-up disabled.
2. IF a sign-up request reaches the Auth_Service, THEN THE Auth_Service SHALL reject the request and create no account.
3. THE Operator_Script SHALL create a Tester account through supported Better Auth server APIs, from an email address and a password that the Operator supplies at runtime through an interactive prompt or standard input.
4. THE Operator_Script SHALL reject a password shorter than 12 characters and SHALL print no password.
5. THE Operator_Script SHALL disable a Tester account and revoke every Session of that Tester, and SHALL re-enable a disabled Tester account.
6. WHEN a Tester submits valid credentials on the Login_View, THE Auth_Service SHALL create a Session and THE Web_App SHALL navigate to the Lobby_Chat_View.
7. IF the submitted credentials are invalid or the account is disabled, THEN THE Login_View SHALL show the same generic "Incorrect email or password" message.
8. IF a client exceeds the sign-in rate limit, default 5 attempts per minute per IP address and email, THEN THE Auth_Service SHALL reject further attempts with a "too many attempts" response until the window passes.
9. THE Auth_Service SHALL set the Session cookie as HTTP-only and SameSite=Lax, and WHERE the API_Server runs outside development, THE Auth_Service SHALL set the Session cookie as Secure.
10. WHEN a Tester activates the sign-out control, THE Auth_Service SHALL revoke the Session, and THE Web_App SHALL close the Signaling_Socket, release every media Resource and navigate to the Login_View.
11. WHEN a Session is revoked or expires, THE API_Server SHALL close every Signaling_Socket bound to that Session within 60 seconds, and THE Web_App SHALL show a "Signed out" message and navigate to the Login_View.
12. THE Login_View SHALL contain no sign-up link, access-code field or password-reset flow.
13. WHEN a guest without a Session opens the Lobby_Chat_View, THE Web_App SHALL navigate to the Login_View, and THE guest Playground at `/playground` SHALL stay available without sign-in.
14. THE Operator_Script SHALL be the only interface for creating, disabling and re-enabling Tester accounts, revoking Sessions, listing Reports and removing Blocks, and THE API_Server SHALL expose no HTTP administrative endpoint.

### Requirement 4: Adult self-attestation

**User Story:** As the product owner, I want every tester to confirm being an adult before matchmaking, so that the restricted cohort accepts the adult-only terms.

#### Acceptance Criteria

1. WHEN a Tester without a current Adult_Attestation opens the Lobby_Chat_View, THE Web_App SHALL show the attestation terms and a confirm control before any matchmaking control.
2. THE attestation terms SHALL state that confirmation is a self-declaration and is not age verification.
3. WHEN the Tester confirms, THE API_Server SHALL store an Adult_Attestation with the Tester, the timestamp and the terms version.
4. IF a Tester's Adult_Attestation is missing or has an older terms version than the current one, THEN THE API_Server SHALL reject queue entry with an "attestation required" error.
5. THE API_Server SHALL enforce criterion 4 on the server side, independent of the Web_App state.

### Requirement 5: Authenticated signaling connection

**User Story:** As a tester, I want a secure signaling channel, so that only authorized testers can exchange connection data with me.

#### Acceptance Criteria

1. IF a WebSocket upgrade request to `/ws` has a missing Origin header or an Origin outside the Allowed_Origins, THEN THE API_Server SHALL reject the upgrade with HTTP 403.
2. IF a WebSocket upgrade request has no valid Session, THEN THE API_Server SHALL reject the upgrade with HTTP 401.
3. IF a state-changing `/api` HTTP request has an Origin outside the Allowed_Origins, THEN THE API_Server SHALL reject the request with HTTP 403.
4. WHEN the API_Server receives a Signaling_Message, THE API_Server SHALL validate the message against the `packages/shared` Zod schema for its type and protocol version before acting on the message.
5. IF a Signaling_Message is not valid JSON, fails schema validation, has an unsupported protocol version or exceeds the size limit, default 16 KiB, THEN THE API_Server SHALL discard the message and reply with a typed error message.
6. IF a connection exceeds the per-connection rate limit, default 20 messages per second with a burst of 40, THEN THE API_Server SHALL discard the excess messages, reply with a "rate limited" error, and close the connection after a second violation within 10 seconds.
7. WHEN a Tester opens a new Signaling_Socket while an earlier Signaling_Socket of the same Tester is open, THE API_Server SHALL close the earlier Signaling_Socket with the Replaced_Close.
8. THE API_Server SHALL send a heartbeat at an interval of 20 seconds, and IF two consecutive heartbeats get no reply, THEN THE API_Server SHALL close the Signaling_Socket.
9. WHEN the Web_App receives a Signaling_Message, THE Web_App SHALL validate the message against the same `packages/shared` schema and SHALL ignore invalid messages.
10. FOR ALL valid Signaling_Messages, serializing then parsing with the `packages/shared` schemas SHALL produce an equal message (round-trip property).
11. WHEN the Web_App receives the Replaced_Close, THE Web_App SHALL close the Peer_Connection, disable automatic signaling reconnection, enter the replaced Chat_State and show "JossChat is open in another tab" with a control that reconnects only on explicit Tester action.
12. IF a message arrives from a Signaling_Socket that the API_Server has replaced or closed, THEN THE API_Server SHALL discard the message without acting on it or forwarding it.

### Requirement 6: Random matchmaking

**User Story:** As a tester, I want to be paired at random with another eligible tester, so that I can start a chat without choosing a partner.

#### Acceptance Criteria

1. WHEN an Eligible_Tester sends a join request, THE Matchmaker SHALL add the Tester to the Tester_Queue, and THE Web_App SHALL enter the searching Chat_State.
2. WHILE two or more compatible Eligible_Testers are in the Tester_Queue, THE Matchmaker SHALL pair two of them at random into a Match, assign a new Match_ID, assign one Offerer and one Answerer, and notify both Testers.
3. THE Matchmaker SHALL pair two Testers only when neither Tester has a Block against the other, including after any Rematch_Cooldown of the pair expires.
4. THE Matchmaker SHALL keep each Tester in at most one of the Tester_Queue and one Current_Match at any time.
5. THE Matchmaker SHALL admit to the Tester_Queue only Eligible_Testers of the tester cohort.
6. IF a Tester sends a join request while already in the Tester_Queue or a Current_Match, THEN THE Matchmaker SHALL ignore the duplicate request and keep a single entry.
7. WHEN a searching Tester sends a cancel request or the Tester's Signaling_Socket closes, THE Matchmaker SHALL remove the Tester from the Tester_Queue.
8. WHILE the Web_App is in the searching Chat_State, THE Web_App SHALL show the elapsed search time and a Stop control.
9. FOR ALL sequences of join, cancel, next, stop, block, disconnect and clock-advance operations, THE Matchmaker SHALL preserve criteria 3, 4 and 10 (invariant property).
10. WHEN a Match ends because a Tester activated Next, THE Matchmaker SHALL start a Rematch_Cooldown for the pair and SHALL pair neither Tester with the other until the Rematch_Cooldown expires.
11. WHILE a Rematch_Cooldown is active for a pair, THE Matchmaker SHALL pair each Tester of the pair with another compatible Eligible_Tester when one is in the Tester_Queue.
12. WHEN the Rematch_Cooldown of a pair expires while both Testers are still in the Tester_Queue without another compatible partner, THE Matchmaker SHALL pair the two Testers without any Tester action.

### Requirement 7: Match lifecycle: Next, Stop, disconnect and reconnect

**User Story:** As a tester, I want Next, Stop, disconnects and reconnects to behave predictably, so that I never end up in a broken or stale chat.

#### Acceptance Criteria

1. WHEN a Tester in a Current_Match activates Next, THE Matchmaker SHALL end the Match, notify the partner, and add the Tester to the Tester_Queue.
2. WHEN a Tester activates Stop, THE Matchmaker SHALL end the Tester's Current_Match or remove the Tester from the Tester_Queue, and THE Web_App SHALL enter the idle Chat_State.
3. WHEN a Match ends because the partner activated Next or Stop, was blocked or reported, or disconnected past the Reconnect_Grace, THE Web_App SHALL show "Your partner left" and THE Matchmaker SHALL add the remaining Tester to the Tester_Queue.
4. WHEN a Tester's Signaling_Socket closes during a Current_Match, THE Matchmaker SHALL keep the Match for the Reconnect_Grace, and THE partner's Web_App SHALL show the reconnecting Chat_State.
5. WHEN the Tester reconnects within the Reconnect_Grace, THE Matchmaker SHALL restore the Tester to the same Match, and THE Web_App SHALL resume signaling for that Match_ID.
6. IF the Reconnect_Grace elapses without reconnection, THEN THE Matchmaker SHALL end the Match.
7. WHEN the Signaling_Socket closes for any reason other than the Replaced_Close, sign-out or Session revocation, THE Web_App SHALL reconnect with exponential backoff from 1 second up to 30 seconds and SHALL show the reconnecting Chat_State.
8. IF the Peer_Connection does not reach the connected state within the Connect_Timeout, THEN THE Matchmaker SHALL end the Match, and THE Web_App SHALL show "Could not connect to your partner" with a Start control.
9. IF the Peer_Connection enters the failed ICE state, THEN THE Offerer's Web_App SHALL attempt one ICE restart, and IF the Peer_Connection is not connected 10 seconds after the restart, THEN THE Web_App SHALL end the Match as in criterion 8.
10. WHEN a Match ends for any reason, THE Web_App SHALL close the Peer_Connection, clear the Remote_Video, discard buffered ICE candidates and forget the Match_ID before handling any message for a new Match.

### Requirement 8: WebRTC negotiation and stale-signal protection

**User Story:** As a tester, I want connection setup to be bound to the current match, so that leftovers from an old match never connect me to the wrong person.

#### Acceptance Criteria

1. THE Signaling_Messages that carry an SDP offer, SDP answer or ICE candidate SHALL include the Match_ID.
2. WHEN the API_Server receives an SDP or ICE Signaling_Message, THE API_Server SHALL forward the message only to the partner in the sender's Current_Match and only when the message Match_ID equals that Current_Match.
3. IF an SDP or ICE Signaling_Message is a Stale_Signal, comes from a Tester outside the Match, or comes from a Signaling_Socket that is no longer the Tester's current connection, THEN THE API_Server SHALL discard the message without forwarding.
4. IF the Web_App receives a Stale_Signal, THEN THE Web_App SHALL discard the Stale_Signal without applying it to any Peer_Connection.
5. THE Offerer SHALL create the SDP offer and THE Answerer SHALL create only the SDP answer, so that the two Testers never send offers for the same negotiation at the same time.
6. WHEN an ICE candidate arrives before the remote description is set, THE Web_App SHALL buffer the candidate, up to 100 candidates per Match, and SHALL apply the buffered candidates in arrival order after the remote description is set.
7. IF the API_Server forwards more than 100 ICE candidates from one Tester in one Match, THEN THE API_Server SHALL discard the excess candidates.
8. FOR ALL interleavings of messages from an old and a new Match, THE Web_App signaling handler SHALL apply only messages of the Current_Match (property).
9. THE Signaling_Messages that carry an SDP offer, SDP answer or ICE candidate SHALL include the Negotiation_Generation, and THE API_Server and THE Web_App SHALL discard any such message whose Negotiation_Generation is older than the current Negotiation_Generation of its Match.

### Requirement 9: ICE configuration, TURN and Privacy_Mode

**User Story:** As a tester, I want connections to work across networks and an option that hides my IP address from the partner, so that I can chat reliably and privately.

#### Acceptance Criteria

1. WHEN the Matchmaker creates a Match, THE API_Server SHALL issue an ICE_Config to each Tester of the Match with the configured STUN servers and, WHERE TURN is configured, TURN servers with credentials from the Ice_Credential_Provider.
2. THE Ice_Credential_Provider SHALL issue TURN credentials that expire after a configured lifetime, default 1 hour, and SHALL keep the TURN shared secret on the API_Server only.
3. THE Web_App bundle, Signaling_Messages, HTTP responses and logs SHALL contain no TURN shared secret.
4. WHILE Privacy_Mode is on, THE Web_App SHALL create the Peer_Connection with the relay-only ICE transport policy.
5. IF Privacy_Mode is on and the API_Server reports that TURN is not configured, THEN THE Web_App SHALL refuse to join the Tester_Queue and SHALL show "Privacy mode needs a relay server, which is unavailable".
6. IF Privacy_Mode is on and the Peer_Connection cannot connect through relay candidates, THEN THE Web_App SHALL end the Match with "Could not connect through the relay server" and SHALL keep the relay-only policy for later attempts.
7. WHILE Privacy_Mode is off and TURN is configured, THE Web_App SHALL use STUN, direct and relay candidates.
8. THE Web_App SHALL show whether Privacy_Mode is on in the Lobby_Chat_View, SHALL let the Tester change Privacy_Mode only in the idle Chat_State, and SHALL keep the setting across page reloads.
9. THE Ice_Credential_Provider SHALL be isolated behind an interface in `apps/api/src/infrastructure/`, so that core matchmaking and signaling logic contains no TURN-provider-specific code.

### Requirement 10: Media capture and transmission

**User Story:** As a tester, I want my partner to see my AR-composited video and hear me, so that the chat carries the M1 effects.

#### Acceptance Criteria

1. WHEN a Tester activates Start in the Lobby_Chat_View, THE Web_App SHALL request the microphone through a separate audio-only `getUserMedia` request, and THE M1 Camera_Controller SHALL keep its video-only request.
2. THE Web_App SHALL obtain the Outgoing_Video_Track by calling `captureStream` on the M1 Composite_Canvas at the M1 render target of 30 frames per second.
3. THE Outgoing_Video_Track SHALL carry the unmirrored Composite_Canvas, and THE Local_Preview SHALL stay mirrored.
4. WHEN the Peer_Connection is created, THE Web_App SHALL add the Outgoing_Video_Track and reserve the Audio_Transceiver in the initial negotiation, with the Microphone_Track attached when microphone access is granted and with no track when microphone access is denied or unavailable.
5. IF microphone access is denied or unavailable, THEN THE Web_App SHALL show a microphone error with a retry control, before and during a Match, and SHALL allow the chat to continue with video only.
6. WHEN the remote tracks arrive, THE Web_App SHALL play the Remote_Video unmirrored with audio.
7. IF the browser blocks Remote_Video playback, THEN THE Web_App SHALL show a "Tap to play" control that starts playback.
8. WHEN the Tester switches the Active_Effect during a Match, THE Outgoing_Video_Track SHALL show the newly selected Effect without renegotiating the Peer_Connection.
9. WHILE the page is in the Paused_State during a Match, THE Web_App SHALL treat the Outgoing_Video_Track as possibly frozen, and WHEN the page becomes visible, THE Web_App SHALL show "Your video was paused while this tab was hidden".
10. IF the Remote_Video receives no new frame for 3 seconds while the Peer_Connection is connected, THEN THE Web_App SHALL show "Partner's video is paused" over the Remote_Video until frames resume.
11. IF the Composite_Canvas is unavailable because of a camera or render error during a Match, THEN THE Web_App SHALL show the M1 error state and keep the audio connected.
12. WHEN the Tester retries microphone access during a Match and access is granted, THE Web_App SHALL attach the new Microphone_Track to the Audio_Transceiver by track replacement (`replaceTrack`) without renegotiating the Peer_Connection.
13. WHEN the M1 render or WebGL recovery replaces the Composite_Canvas during a Match, THE Web_App SHALL obtain a new Outgoing_Video_Track from the new Composite_Canvas and attach the new track by track replacement (`replaceTrack`) without renegotiating the Peer_Connection.

### Requirement 11: Mute and camera controls

**User Story:** As a tester, I want to mute and turn off my camera instantly, so that I control what my partner receives.

#### Acceptance Criteria

1. WHEN the Tester activates the mute control, THE Web_App SHALL disable the outgoing Microphone_Track at the Outgoing_Media_Boundary and show the muted state within 200 ms, and WHEN the Tester activates the control again, THE Web_App SHALL re-enable the track.
2. WHEN the Tester activates the camera-off control, THE Web_App SHALL replace the outgoing video at the Outgoing_Media_Boundary with frames that contain no camera content and show the camera-off state within 200 ms.
3. WHEN the Tester activates the camera-on control, THE Web_App SHALL resume transmitting the Composite_Canvas.
4. THE Web_App SHALL apply mute and camera changes without renegotiating the Peer_Connection.
5. THE Web_App SHALL show the microphone state and the camera state at all times in the Lobby_Chat_View.
6. THE 200 ms targets in criteria 1 and 2 SHALL be measured locally from control activation to the outgoing track change and the local UI update, and SHALL NOT be presented as a bound on the partner's playback latency.

### Requirement 12: Report and block

**User Story:** As a tester, I want to report and block a partner, so that I can leave an unwanted chat and never meet that person again.

#### Acceptance Criteria

1. WHEN a Tester blocks the partner of the Current_Match, THE API_Server SHALL store a Block for the pair, end the Match, and add the blocking Tester to the Tester_Queue.
2. WHEN a Tester reports the partner of the Current_Match with a Report_Reason, THE API_Server SHALL store a Report, store a Block for the pair, end the Match, and add the reporting Tester to the Tester_Queue.
3. THE Report SHALL contain only the reporter, the reported Tester, the Match_ID, the Report_Reason and the timestamp, and THE Web_App SHALL capture no screenshot, recording or media for a Report.
4. IF a report or block request names a Match_ID that the Match_History does not record as the Tester's Current_Match or as a Match of that Tester that ended within the last 5 minutes, THEN THE API_Server SHALL reject the request and store nothing.
5. IF a Tester exceeds the report rate limit, default 10 reports per hour, THEN THE API_Server SHALL reject further reports.
6. THE Web_App SHALL identify the partner to the API_Server only by Match_ID, and THE API_Server SHALL send no email address or account identifier of the partner to the Web_App.
7. WHEN a report or block of the Current_Match partner succeeds, THE Web_App SHALL show a confirmation and SHALL enter the searching Chat_State.
8. THE Operator_Script SHALL list Reports and remove a Block, as the interim replacement for the roadmap admin dashboard.
9. WHEN a Tester reports or blocks the partner of a previous Match that passes criterion 4 and that partner is not the partner of the Tester's Current_Match, THE API_Server SHALL store the Report and the Block for that pair and SHALL keep the Tester's Current_Match running, and THE Web_App SHALL show a confirmation without changing the Chat_State.
10. THE API_Server SHALL resolve the reported or blocked Tester from the Match_History entry of the named Match_ID and SHALL ignore any client-supplied Tester identifier.
11. WHEN a Tester reports or blocks the partner of a previous Match that passes criterion 4 and that partner is also the partner of the Tester's Current_Match, THE API_Server SHALL store the Report and the Block, end the Current_Match and add the Tester to the Tester_Queue, and THE Web_App SHALL show a confirmation and enter the searching Chat_State.

### Requirement 13: Lobby and chat interface

**User Story:** As a tester, I want one continuous lobby and chat screen with clear states and controls, so that I always know what is happening.

#### Acceptance Criteria

1. THE Lobby_Chat_View SHALL show the Local_Preview, the M1 effect picker, gesture hint and fallback controls in every Chat_State, reusing the M1 Playground session and orchestrator.
2. WHILE no Match exists, THE Web_App SHALL open no Peer_Connection and send no media to any network peer.
3. THE Lobby_Chat_View SHALL show the current Chat_State in text at all times, together with the Start, Next, Stop, mute, camera, report and block controls, and SHALL disable each control that does not apply to the current Chat_State.
4. WHILE the viewport is at least 1024 CSS pixels wide, THE Lobby_Chat_View SHALL place the Remote_Video and the Local_Preview side by side.
5. WHILE the viewport is narrower than 1024 CSS pixels, THE Lobby_Chat_View SHALL stack the Remote_Video above the Local_Preview with the main controls visible without scrolling in portrait orientation.
6. THE Lobby_Chat_View SHALL announce Chat_State changes and errors through a live region, provide accessible names and visible focus indicators for every control, and follow the M1 colour-contrast and Reduced_Motion rules.
7. THE Web_App SHALL select the landing, Playground, Login_View and Lobby_Chat_View by pathname, extending the M1 view switch.
8. THE Lobby_Chat_View SHALL be written in English and use the M1 design tokens.

### Requirement 14: Cleanup and resource lifecycle

**User Story:** As a tester, I want leaving the chat to release my camera, microphone and connections, so that nothing keeps running or transmitting after I stop.

#### Acceptance Criteria

1. WHEN a Match ends, THE Web_App SHALL close the Peer_Connection and stop the tracks that belong only to that Match.
2. WHEN the Tester activates Stop, THE Web_App SHALL stop the Microphone_Track and the Outgoing_Video_Track, and SHALL keep the Local_Preview running.
3. WHEN the Tester leaves the Lobby_Chat_View, signs out or closes the page, THE Web_App SHALL close the Peer_Connection and the Signaling_Socket, stop every media track and dispose the M1 Playground session.
4. WHEN a Signaling_Socket closes, THE API_Server SHALL release the connection's rate-limit state, heartbeat timer and queue entry.
5. IF an asynchronous media or negotiation step completes after its Match has ended, THEN THE Web_App SHALL release the result without attaching it to a Peer_Connection or to the Remote_Video.
6. WHEN the Tester activates Start again after Stop, THE Web_App SHALL reach the searching Chat_State without a page reload.

### Requirement 15: Logging and privacy

**User Story:** As the product owner, I want logs that help debugging without exposing personal data, so that the tester cohort's privacy is protected.

#### Acceptance Criteria

1. THE API_Server SHALL log connection, match and error events with internal identifiers, event types and durations only.
2. THE API_Server and THE Web_App SHALL write no password, Session token, cookie, TURN credential, SDP body, ICE candidate, IP address, landmark data or media content to logs.
3. THE API_Server SHALL store no IP address in the Database.
4. THE Web_App SHALL show partners no email address or account name of the other Tester.
5. THE Database SHALL store no IP address in any table, including Better Auth session records, and THE Auth_Service SHALL keep the per-IP sign-in rate-limit state in API_Server memory only.

### Requirement 16: Mobile and two-device development access

**User Story:** As a developer, I want to test chat from a phone over HTTPS, so that I can verify the experience on Android Chrome without exposing the API directly.

#### Acceptance Criteria

1. THE README SHALL describe phone testing through an HTTPS tunnel to the Vite web dev server only, with the API_Server reachable solely through the Dev_Proxy `/api` and `/ws` paths.
2. WHEN a tunnel hostname is listed in the existing `JOSSCHAT_DEV_ALLOWED_HOSTS` setting, THE API_Server SHALL include the matching `https://` origin in the Allowed_Origins in development.
3. THE repository SHALL add no unauthenticated debug route or development endpoint to the API_Server.

### Requirement 17: Automated tests

**User Story:** As a developer, I want focused tests for the logic that matters, so that regressions in auth, matchmaking and signaling are caught before manual testing.

#### Acceptance Criteria

1. THE repository SHALL include Vitest unit tests for the `packages/shared` schemas, covering valid messages, invalid messages, unsupported versions and size limits (Requirements 5.4, 5.5, 5.10).
2. THE repository SHALL include fast-check property tests for the Matchmaker invariants (Requirement 6.9) and the Web_App stale-signal handling (Requirement 8.8).
3. THE repository SHALL include Vitest tests for the Matchmaker covering Next, Stop, cancel, Reconnect_Grace, Connect_Timeout, Rematch_Cooldown, Blocks and duplicate joins (Requirements 6 and 7).
4. THE repository SHALL include API_Server integration tests against an in-process server and a temporary Database that verify Origin rejection, unauthenticated upgrade rejection, attestation enforcement, rate limiting, disabled sign-up, Session revocation closing the Signaling_Socket, and forwarding only within the Current_Match.
5. THE repository SHALL include Vitest tests that verify the ICE_Config contains short-lived TURN credentials and no shared secret, and that Privacy_Mode without TURN refuses to queue (Requirement 9).
6. THE repository SHALL include Vitest tests for the Web_App ICE candidate buffering and Peer_Connection cleanup using fakes labelled as mocks (Requirements 7.10, 8.6, 14.5).
7. THE repository SHALL include a Playwright test with two browser contexts, Chromium fake media devices and Tester accounts created at test time with random passwords, that signs in, attests, matches, reaches the connected Chat_State, then exercises Next, Stop and block.
8. THE test code SHALL label every mock or fake media input, mocks SHALL appear only in tests, and no test or document SHALL present fake-media results as real-device results.
9. WHEN `pnpm test`, `pnpm typecheck` and `pnpm test:e2e` are run, THE existing M1 tests SHALL continue to pass.

### Requirement 18: Reproducible two-browser verification

**User Story:** As the product owner, I want a recorded two-browser and two-device verification, so that I know what really works before M3.

#### Acceptance Criteria

1. THE repository SHALL contain an M2 manual verification procedure that sets up two Tester accounts, runs two browsers on one computer, and runs a computer plus an Android Chrome phone over the HTTPS tunnel.
2. THE procedure SHALL cover sign-in, attestation, match, audio and video in both directions, unmirrored outgoing video, mute, camera off, Next, Stop, block, report, signaling reconnect, tab backgrounding, simultaneous Start on both browsers, Session revocation, Privacy_Mode with and without TURN, and a connection across different networks through TURN.
3. THE results record SHALL state the device, browser version, date, network setup, check and pass or fail for each entry, and SHALL mark every unrun check "not verified".
4. THE documentation SHALL claim no M2 feature works on a device or network setup until a recorded real-run result exists for it.
