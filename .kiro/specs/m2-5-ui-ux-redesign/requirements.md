# Requirements Document

## Introduction

M2.5 redesigns the JossChat web client into a mobile-first, video-first consumer video chat screen with a split-screen layout inspired by common random video chat apps, in JossChat's own visual identity. The video chat screen becomes the homepage at `/` and replaces the standalone landing page (`features/landing/Landing.svelte`). Guests get a local-only camera preview there. Signed-in Testers with a current Adult_Attestation use the same screen for matchmaking and chat.

The redesign is a presentation and routing change on top of the existing M1 and M2 code. It reuses `Chat.svelte`, `Lobby.svelte`, `AttestationGate.svelte`, `ChatControls.svelte`, `RemoteVideo.svelte`, `Login.svelte`, the M1 Playground session, the chat controller and the design tokens in `shared/styles/tokens.css`. The redesign leaves WebRTC negotiation, the signaling protocol and the authentication mechanism unchanged. The redesign changes the effect pipeline only where strictly necessary to support the None_Effect, and leaves Ghost, Spell, the tracking lifecycle and the AR engine structure unchanged. In particular, the redesign preserves the Answerer fix from commit `107b79c` ("fix(rtc): send Answerer media on the transceivers created by the remote offer") in `apps/web/src/engines/rtc/peerConnection.ts`.

Out of scope: M3 cross-screen shared spells and other multiplayer interactions, secret gesture combos, a Spellbook, effect persistence, new effects, new UI frameworks, payments, preferences and any public matchmaking.

Where this document conflicts with M2 Requirement 3.6, 3.13, 13.1, 13.4, 13.5 or 13.7, this document supersedes the M2 criterion. All other M1 and M2 requirements stay in force.

## Glossary

- **Web_App**: The `apps/web` Svelte 5 + Vite application.
- **Home_View**: The redesigned Lobby_Chat_View, served at `/`. Home_View runs in Guest_Mode or Tester_Mode.
- **Lobby_Chat_View**: The M2 view that holds the waiting lobby and the active chat, as defined in the M2 spec.
- **Guest_Mode**: The Home_View state for a visitor without a Session. Guest_Mode offers the Local_Preview only.
- **Tester_Mode**: The Home_View state for an Eligible_Tester, with matchmaking and chat.
- **Attestation_Gate**: The existing full-page Adult_Attestation screen (`AttestationGate.svelte`), shown to a signed-in Tester without a current Adult_Attestation.
- **Login_View**: The Web_App view at `/login` with the email/password sign-in form.
- **Playground**: The M1 guest AR playground at `/playground`.
- **Video_Stage**: The Home_View area that holds the Remote_Panel and the Local_Panel.
- **Remote_Panel**: The Video_Stage half that shows the Remote_Video or a placeholder.
- **Local_Panel**: The Video_Stage half that shows the Local_Preview or a placeholder.
- **Control_Bar**: The always-visible Home_View controls: microphone, camera, Start/Next, Stop, Report, Block and the Secondary_Panel toggle.
- **Primary_Action**: The single Control_Bar button that starts matchmaking in the idle, ended and error Chat_States and requests the next partner while a Match exists.
- **Connection_Status**: A short text label, with an optional notice, that states the current Chat_State in plain words.
- **Secondary_Panel**: A Home_View panel, closed by default, that holds Privacy_Mode, account and sign-out, detailed camera and media status, and the Effect_Testing_Section.
- **Effect_Testing_Section**: The temporary Secondary_Panel section with the M1 effect picker, gesture hint and fallback controls.
- **Home_Effect**: The effect choice in the Home_View: None, Ghost or Spell.
- **None_Effect**: The Home_Effect under which the Composite_Canvas shows the camera frame with no Effect visuals and no tracking model runs.
- **Brand_Header**: The minimal Home_View and Login_View header with the JossChat wordmark.
- **Session**, **Tester**, **Eligible_Tester**, **Adult_Attestation**, **Chat_State**, **Match**, **Signaling_Socket**, **Peer_Connection**, **Local_Preview**, **Composite_Canvas**, **Remote_Video**, **Outgoing_Video_Track**, **Microphone_Track**, **Privacy_Mode**, **Report**, **Block**, **Reduced_Motion**: As defined in the M1 and M2 specs.

## Requirements

### Requirement 1: Routing and entry

**User Story:** As a visitor, I want the video chat screen to be the first thing I see, so that I can try my camera and start chatting without extra pages.

#### Acceptance Criteria

1. WHEN a visitor opens `/`, THE Web_App SHALL show the Home_View.
2. WHEN a visitor opens `/chat`, THE Web_App SHALL replace the address with `/` without adding a history entry and SHALL show the Home_View.
3. WHEN a visitor opens a pathname that matches no view, THE Web_App SHALL show the Home_View.
4. THE Web_App SHALL show the Playground at `/playground` without sign-in, with the M1 Playground behavior unchanged.
5. THE Web_App SHALL remove the standalone landing view, so that no pathname shows the M1 landing page.
6. WHEN a Tester signs in successfully on the Login_View, THE Web_App SHALL navigate to `/`.
7. WHEN a visitor with a valid Session opens `/login`, THE Web_App SHALL replace the address with `/` and show the Home_View.
8. WHEN the Session state cannot be read at `/` because of a network error or an unexpected response, THE Web_App SHALL show the Home_View in Guest_Mode with a notice that sign-in status is unavailable and a retry control.

### Requirement 2: Guest_Mode local preview

**User Story:** As a guest, I want to preview my camera without signing in, so that I can see how I look before I commit to an account.

#### Acceptance Criteria

1. WHILE the Home_View is in Guest_Mode, THE Web_App SHALL offer a camera control that starts the Local_Preview after the visitor activates the control and grants camera permission.
2. WHILE the Home_View is in Guest_Mode, THE Web_App SHALL keep all camera frames and Composite_Canvas output on the device, with no Signaling_Socket, no Peer_Connection, no microphone request and no media transmission.
3. WHILE the Home_View is in Guest_Mode, THE Remote_Panel SHALL show a placeholder that invites the visitor to sign in to meet people.
4. WHEN a visitor in Guest_Mode activates the Primary_Action, THE Web_App SHALL stop the camera and navigate to the Login_View.
5. WHILE the Home_View is in Guest_Mode, THE Control_Bar SHALL show the Stop, Report and Block controls as unavailable.

### Requirement 3: Adult attestation before Tester_Mode

**User Story:** As the product owner, I want signed-in testers to confirm being adults before any camera or matchmaking starts, so that the restricted cohort accepts the adult-only terms first.

#### Acceptance Criteria

1. WHEN a signed-in Tester without a current Adult_Attestation opens `/`, THE Web_App SHALL show the existing Attestation_Gate as a full page with the Brand_Header.
2. WHILE the Attestation_Gate is shown, THE Web_App SHALL keep the camera, the microphone, the tracking and render engines and the Signaling_Socket uninitialized.
3. WHEN the Tester confirms the Adult_Attestation, THE Web_App SHALL show the Home_View in Tester_Mode in the idle Chat_State and SHALL move keyboard focus to the Home_View heading.
4. WHILE the Chat_State is idle, THE Web_App SHALL wait for the Tester to activate the Primary_Action before joining the Tester_Queue.
5. THE Web_App SHALL reuse the existing attestation request and the existing server-side attestation enforcement without change.

### Requirement 4: Split-screen Video_Stage

**User Story:** As a user, I want my partner's video and my own video side by side at equal size, so that the call feels balanced and the video stays large.

#### Acceptance Criteria

1. WHILE the viewport width is greater than or equal to the viewport height, THE Video_Stage SHALL place the Remote_Panel and the Local_Panel side by side, each taking 50% of the Video_Stage width.
2. WHILE the viewport width is less than the viewport height, THE Video_Stage SHALL stack the Remote_Panel above the Local_Panel, each taking 50% of the Video_Stage height.
3. THE Remote_Panel and the Local_Panel SHALL use the same size, border treatment and placeholder style.
4. THE Video_Stage SHALL fill the viewport height left after the Brand_Header and the Control_Bar, using the dynamic viewport height unit with a `100vh` fallback.
5. THE Remote_Panel and the Local_Panel SHALL show each video frame fully and without distortion, letterboxed on the panel background where the frame and panel aspect ratios differ.
6. THE Home_View SHALL apply the device safe-area insets to the Brand_Header, the Video_Stage edges and the Control_Bar.
7. WHILE the viewport is at least 360 by 640 CSS pixels in portrait or at least 640 by 360 CSS pixels in landscape, THE Home_View SHALL show the Brand_Header, both panels and the Control_Bar without page scrolling.
8. THE Local_Panel SHALL show the Local_Preview mirrored, and THE Outgoing_Video_Track SHALL stay unmirrored.

### Requirement 5: Control_Bar

**User Story:** As a user, I want a few clear controls always within reach, so that I can start, skip, stop or leave an unwanted chat at once.

#### Acceptance Criteria

1. THE Control_Bar SHALL show compact icon buttons for the microphone and the camera, each with an accessible name and a pressed state that matches the current mute or camera-off state.
2. THE Control_Bar SHALL show the Primary_Action as the visually dominant control, labelled "Start" in the idle, ended and error Chat_States and "Next" while a Match exists.
3. THE Control_Bar SHALL show Stop, Report and Block as labelled controls, and SHALL mark each control that does not apply to the current Chat_State as unavailable with `aria-disabled` while keeping the control in the tab order.
4. WHEN the Tester activates Report or Block, THE Home_View SHALL show the existing report-reason step or block confirmation step without hiding the Video_Stage.
5. WHEN the Chat_State is replaced, THE Control_Bar SHALL show the existing "Reconnect here" control.
6. THE Control_Bar controls SHALL call the existing chat controller operations, with the M2 availability rules from `controlsFor` unchanged.
7. THE Control_Bar SHALL give every control a touch target of at least the `--target-min` design token.

### Requirement 6: Connection_Status and errors

**User Story:** As a user, I want short, plain status messages, so that I understand what is happening without reading technical details.

#### Acceptance Criteria

1. THE Home_View SHALL show the Connection_Status in Guest_Mode and in every Chat_State, including the search elapsed time while the Chat_State is searching.
2. THE Home_View SHALL announce Chat_State changes and errors through the existing polite and assertive live regions.
3. IF a camera, microphone or render error occurs, THEN THE Home_View SHALL show a one-sentence error message with its retry control outside the Secondary_Panel.
4. WHILE the page is in the Paused_State during a Match, or the Remote_Video receives no new frame for 3 seconds, THE Home_View SHALL show the existing paused notice over the affected panel.
5. WHEN the Remote_Video playback is blocked by the browser, THE Remote_Panel SHALL show the existing "Tap to play" control.

### Requirement 7: Secondary_Panel

**User Story:** As a tester, I want settings and technical details out of the way but still reachable, so that the main screen stays focused on video.

#### Acceptance Criteria

1. THE Control_Bar SHALL contain a Secondary_Panel toggle with an accessible name and an `aria-expanded` state.
2. WHEN the Secondary_Panel opens, THE Home_View SHALL move keyboard focus into the Secondary_Panel, and WHEN the Secondary_Panel closes, THE Home_View SHALL return keyboard focus to the toggle.
3. WHEN the user presses Escape while the Secondary_Panel is open, THE Home_View SHALL close the Secondary_Panel.
4. WHILE the Home_View is in Tester_Mode, THE Secondary_Panel SHALL contain the Privacy_Mode switch with the existing hint text and availability rule, the signed-in email address and the sign-out control.
5. THE Secondary_Panel SHALL contain the detailed camera state, microphone state and outgoing video state that the M2 Lobby_Chat_View shows today.
6. THE Secondary_Panel SHALL contain the Effect_Testing_Section, labelled as a testing feature.
7. WHILE the Secondary_Panel is open, THE Home_View SHALL keep the Connection_Status and the Control_Bar Stop, Report and Block controls reachable.

### Requirement 8: AR effects on the Home_View

**User Story:** As a tester, I want the normal camera by default with Ghost and Spell still available for testing, so that calls start plain and effects remain testable.

#### Acceptance Criteria

1. WHEN the Home_View loads, THE Web_App SHALL set the Home_Effect to the None_Effect in Guest_Mode and in Tester_Mode.
2. WHILE the Home_Effect is the None_Effect, THE Local_Preview and the Outgoing_Video_Track SHALL show the camera frame without Effect visuals, and THE Web_App SHALL load and run no tracking model.
3. THE Effect_Testing_Section SHALL offer None, Ghost and Spell, with the M1 gesture hint and fallback controls for the selected Ghost or Spell effect.
4. WHEN the user selects Ghost or Spell in the Effect_Testing_Section, THE Web_App SHALL load only the tracking models that the selected effect needs and SHALL apply the effect to the Local_Preview and, during a Match, to the Outgoing_Video_Track without renegotiating the Peer_Connection.
5. WHEN the user selects None in the Effect_Testing_Section, THE Web_App SHALL stop tracking and return the Local_Preview and the Outgoing_Video_Track to the plain camera frame.
6. THE Web_App SHALL keep the Home_Effect only in memory for the current page, so that a reload starts with the None_Effect.
7. THE Home_View SHALL show no effect picker outside the Secondary_Panel.
8. THE Playground SHALL keep its M1 effect picker, default effect, gesture hints, fallback controls and diagnostics unchanged.

### Requirement 9: Visual identity and branding

**User Story:** As a user, I want a clean, playful look that puts video first, so that JossChat feels like a polished consumer app.

#### Acceptance Criteria

1. THE Home_View and THE Login_View SHALL show the same Brand_Header with the JossChat wordmark.
2. THE Home_View and THE Login_View SHALL use the existing dark theme and spectral violet accent from `shared/styles/tokens.css`, adding new tokens only in that file.
3. THE Home_View SHALL show no explanatory or technical text outside the Secondary_Panel except the Connection_Status, panel placeholders, error messages and control labels.
4. THE Home_View SHALL meet the M1 colour-contrast rules and SHALL replace animated decoration with static styling while Reduced_Motion is active.
5. THE Login_View SHALL keep its M2 behavior and messages, and SHALL contain a link back to `/`.

### Requirement 10: Accessibility and keyboard use

**User Story:** As a keyboard or screen-reader user, I want every control to be reachable and named, so that I can use JossChat without a mouse.

#### Acceptance Criteria

1. THE Home_View SHALL give every icon button an accessible name that states the action or the current state.
2. THE Home_View SHALL show a visible focus indicator on every interactive element using the existing focus-ring tokens.
3. THE Home_View SHALL order keyboard focus as Brand_Header, Control_Bar and then the open Secondary_Panel or report and block step.
4. THE Home_View SHALL contain one level-one heading that names the view, visible or visually hidden.

### Requirement 11: Preservation and verification

**User Story:** As the developer, I want the redesign to leave M1 and M2 behavior intact, so that the redesign introduces no regressions in chat, safety or media.

#### Acceptance Criteria

1. THE Web_App SHALL keep the `packages/shared` signaling schemas and the source files under `apps/web/src/engines/` free of changes made for this redesign, except for minimal, scoped effect-pipeline changes that the None_Effect strictly needs.
2. WHERE the redesign changes the effect pipeline for the None_Effect, THE Web_App SHALL keep the Ghost and Spell behavior, the tracking lifecycle and the Playground default effect (Spell) unchanged, with no refactoring of the AR engines.
3. THE Web_App SHALL keep the Answerer behavior from commit `107b79c`, in which the Answerer binds its senders to the transceivers created by the remote offer, sets them to sendrecv and applies its tracks before answering, and the related tests in `peerConnection.test.ts` SHALL pass.
4. WHEN the Tester activates Stop, THE Web_App SHALL end the Match and keep the Local_Preview running, as in M2.
5. WHEN the page is hidden or shown again, THE Web_App SHALL keep the existing M1 and M2 pause and resume behavior.
6. WHEN the Tester signs out, the Session is revoked or the user leaves the Home_View, THE Web_App SHALL release resources in the existing M2 cleanup order: chat controller first, then the Playground session.
7. WHEN the redesign is complete, THE existing Vitest suites of `apps/web` and `apps/api`, the TypeScript type check and the production build of `apps/web` SHALL pass, with tests updated only where they assert the replaced layout, routes or default effect.
8. THE redesign SHALL add only minimal, focused render tests for the routing in Requirement 1, the Guest_Mode isolation in Requirement 2.2, the Attestation_Gate order in Requirement 3 and the None_Effect default in Requirement 8.1, with no new property-based tests and no exhaustive test matrices.
9. THE redesign SHALL document manual verification steps for desktop Chrome and Android Chrome covering both split orientations, safe areas, a full two-device Match and the Secondary_Panel, and SHALL record manual results separately from automated results.
