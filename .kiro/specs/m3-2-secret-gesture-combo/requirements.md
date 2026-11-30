# Requirements Document

## Introduction

M3.2 makes gestures the way a Tester triggers AR in the Home_View. In the new default Gesture_Mode, two hand gestures work at the same time without picking an effect: the Fireball_Combo (Open_Palm → Fist → Open_Palm) summons, charges and releases a Fireball, and the Victory_Gesture toggles the Ghost transformation. In a connected Match, a Combo_Release sends the existing M3.1 Fireball_Throw, so the partner sees the same cross-screen Fireball as with the Throw_Button. The combo is a secret: the Home_View shows no instructions for it.

What exists today (inspected before writing):

- `engines/gestures/gestureEngine.ts` already classifies Open_Palm, Fist, Victory_Gesture and Shield_Pose with per-hand hysteresis (180 ms minimum hold, 120 ms exit hold), a 400 ms hand-loss grace, Fireball candidate selection and hand locking. Poses are gated by Active_Effect: Ghost steps only `victory`; Spell steps `openPalm`, `fist` and `shieldPose`.
- `engines/effects/fireball.ts` already implements idle → summoned (Open_Palm) → charging (Fist) → released (Open_Palm) → cooldown (500 ms) for one Locked_Hand, with cancel on hand loss and reset on effect change or camera stop. It has no step timeout and no minimum charge time.
- `engines/effects/ghost.ts` toggles Ghost on a Victory_Gesture start, with a 400 ms toggle cooldown and a release latch.
- `features/playground/orchestrator.ts` loads models per Active_Effect: Ghost loads face and hand, Spell loads hand, None loads none. The Fireball and Ghost visuals are drawn into the Composite_Canvas, which is the Outgoing_Video_Track.
- `engines/rtc/interaction.ts` (`throwFireball`) sends one Fireball_Throw and ignores further throws while an Outgoing_Throw plays (1200 ms). The protocol in `packages/shared/src/interaction.ts` carries version, type, Match ID and Event_Id only.
- The Home_View has an Effect_Selector (None, Ghost, Spell) and the Throw_Button in the Secondary_Panel, both tagged "testing". No gesture tracking on/off control exists.

M3.2 reuses all of the above. It adds no ML model, no second tracking pipeline and no new Interaction_Event type.

### Decisions to confirm

1. **Gesture_Mode as a new default Home_Effect.** The Effect_Selector gains a Gesture_Mode entry that is the Home_View default; this replaces the M2.5 None default (M2.5 Requirement 8.1) for the Home_View only. None, Ghost and Spell stay as testing overrides with their M1 behavior. Shield_Pose is not recognized in Gesture_Mode, so it cannot conflict with the combo; the Shield stays reachable through Spell.
2. **Model loading.** Gesture_Mode loads only the hand model until the first Ghost activation in a Camera_Session. That activation lazy-loads the face model, which then stays warm (loaded) for the rest of the Camera_Session; face inference runs only while Ghost is transformed. Tracking models are released when the Gesture_Tracking_Setting is turned off, the camera stops or the session is disposed. A model load that resolves after any of these is discarded and its resources are closed. Trade-off: only the first transformation of a Camera_Session waits for the face model (covered by the existing Ghost face-loss presentation); a warm face model costs memory but no per-frame inference while Ghost is neutral.
3. **Summon and charge visuals are transmitted.** The Summon_Visual and Charge_Visual are the existing M1 Fireball visuals in the Composite_Canvas, so the partner sees them on the caster's video. This reuses the existing render path and lets the partner see the attack building up. Keeping them off the transmitted stream would need a second local render layer, which M3.2 does not otherwise need. The cross-screen flight stays on the local overlay as in M3.1.
4. **One flight per release.** `throwFireball()` (Interaction_Controller and its chat controller wrapper) reports whether the Fireball_Throw was sent. Only after a reported successful send is the M1 in-canvas projectile suppressed, so the M3.1 Cross_Screen_Animation is the only travelling Fireball. Otherwise the M1 in-canvas projectile plays as a local-only release. The Throw_Button keeps its M3.1 behavior.
5. **Guests.** Guests get the full combo and Ghost toggle locally, with the local-only release and no network traffic.
6. **Timing.** Gesture_Mode uses the M1 Spell gesture timing: no step timeouts and no minimum charge time. The only Gesture_Mode timing rule is the Combo_Cooldown of 1500 ms from a Combo_Release (provisional, tuned later on real devices). Revision: the earlier provisional values (summon-to-Fist timeout 2000 ms, Fist-to-release timeout 4000 ms, minimum charge 400 ms) were removed after manual testing showed the full combo failing in Gesture_Mode while the same sequence worked in Spell. An uncommitted diagnostic that raised both timeouts to 5000 ms was replaced by this change.
7. **Gesture_Tracking_Setting.** A new on/off switch in the Secondary_Panel. It defaults to on for a Desktop_Device and off for a Mobile_Device, can be changed manually on both, and is kept in memory for the page session only (not persisted). Tracking never initializes before the user starts the camera.
8. **Reuse of the M1 Fireball reducer.** The Combo_Recognizer is the existing M1 Fireball reducer with the Combo_Cooldown added as the Gesture_Mode timing rule, plus Gesture_Mode routing in the existing orchestrator. No second, independent Fireball state machine is introduced.

## Glossary

- **Web_App**: The `apps/web` Svelte 5 + Vite application.
- **Home_View**, **Home_Effect**, **Secondary_Panel**, **Effect_Testing_Section**, **Tester_Mode**, **Guest_Mode**, **Video_Stage**: As defined in the M2.5 spec.
- **Match**, **Chat_State**, **Peer_Connection**, **Composite_Canvas**, **Outgoing_Video_Track**, **Local_Preview**, **Remote_Video**, **Fallback_Controls**, **Reduced_Motion**, **Paused_State**, **Tester**: As defined in the M1 and M2 specs.
- **Interaction_Controller**, **Interaction_Channel**, **Fireball_Throw**, **Outgoing_Throw**, **Incoming_Throw**, **Cross_Screen_Animation**, **Throw_Button**: As defined in the M3.1 spec.
- **Gesture_Engine**: The existing pose classifier and hysteresis in `engines/gestures/`.
- **Tracking_Engine**: The existing MediaPipe hand and face tracking in `engines/tracking/`.
- **Open_Palm**, **Fist**, **Victory_Gesture**, **Shield_Pose**, **Locked_Hand**: As defined in the M1 spec and produced by the Gesture_Engine.
- **Effect_Selector**: The existing Home_View effect picker in the Effect_Testing_Section, kept as a temporary testing control.
- **Gesture_Mode**: The Home_Effect in which the Fireball_Combo and the Ghost_Toggle are both recognized without selecting Ghost or Spell.
- **Combo_Recognizer**: The existing M1 Fireball reducer running with the Gesture_Mode timing rules, together with the Gesture_Mode event routing that feeds it. It turns Gesture_Engine events into Fireball_Combo steps, applies the Combo_Cooldown, and decides when a Combo_Release happens.
- **Camera_Session**: The time from an explicit camera start by the user until the camera stops or the Home_View session is disposed.
- **Mobile_Device**: A browser whose primary pointer is coarse, as reported by the `(pointer: coarse)` media query. **Desktop_Device**: any other browser.
- **Face_Model**, **Hand_Model**: The existing MediaPipe face and hand tracking models of the Tracking_Engine.
- **Fireball_Combo**: Open_Palm, then Fist, then Open_Palm on the same Locked_Hand.
- **Combo_Step**: One completed part of the Fireball_Combo: summon (first Open_Palm), charge (Fist) or release (second Open_Palm).
- **Combo_In_Progress**: The state after a summon and before a Combo_Release or a Combo_Reset.
- **Combo_Release**: The completed third Combo_Step.
- **Combo_Reset**: Ending a Combo_In_Progress without a Combo_Release and without sending a Fireball_Throw.
- **Combo_Cooldown**: The time after a Combo_Release during which no new summon is accepted.
- **Summon_Visual**, **Charge_Visual**: The existing M1 Fireball visuals for the summoned and charging states.
- **Local_Release_Visual**: The existing M1 in-canvas Fireball projectile, used when a Combo_Release sends nothing.
- **Ghost_Toggle**: Turning the Ghost transformation on or off with a Victory_Gesture through the existing Ghost reducer.
- **Gesture_Tracking_Setting**: The on/off switch that enables or disables gesture tracking in the Home_View.

## Requirements

### Requirement 1: Gesture_Mode without effect selection

**User Story:** As a Tester, I want my gestures to work without choosing an effect first, so that AR feels like part of the chat.

#### Acceptance Criteria

1. WHEN the Home_View opens, THE Home_View SHALL use Gesture_Mode as the Home_Effect.
2. WHILE Gesture_Mode is active, THE Gesture_Engine SHALL recognize Open_Palm, Fist and Victory_Gesture from the same tracked hands in one shared tracking pipeline.
3. WHILE Gesture_Mode is active, THE Web_App SHALL ignore Shield_Pose.
4. THE Effect_Selector SHALL keep the None, Ghost and Spell entries with their existing behavior and SHALL add a Gesture_Mode entry.
5. WHEN the Tester selects another entry in the Effect_Selector, THE Web_App SHALL perform a Combo_Reset and return Ghost to neutral, as the existing effect switch does.
6. WHILE Gesture_Mode is active, THE Home_View SHALL show no gesture or combo instructions.
7. THE Web_App SHALL keep the M1 Playground gesture behavior for the Ghost and Spell effects unchanged.

### Requirement 2: Fireball_Combo

**User Story:** As a Tester, I want to summon, charge and release a fireball with my hand, so that I can attack my partner without a button.

#### Acceptance Criteria

1. WHEN an Open_Palm starts on a hand while Gesture_Mode is active, no Combo_In_Progress exists and the Combo_Cooldown has elapsed, THE Combo_Recognizer SHALL start a Combo_In_Progress locked to that hand and THE Web_App SHALL show the Summon_Visual.
2. WHEN a Fist starts on the Locked_Hand of a summoned Combo_In_Progress, THE Combo_Recognizer SHALL complete the charge step and THE Web_App SHALL show the Charge_Visual.
3. WHEN an Open_Palm starts on the Locked_Hand after the charge step, THE Combo_Recognizer SHALL produce exactly one Combo_Release.
4. THE Combo_Recognizer SHALL require no minimum time between the charge step and the release step, as in the M1 Spell timing.
5. THE Combo_Recognizer SHALL ignore pose events from any hand other than the Locked_Hand while a Combo_In_Progress exists.
6. WHILE Reduced_Motion is active, THE Web_App SHALL show the Summon_Visual and Charge_Visual with the existing M1 reduced-motion Fireball rendering.

### Requirement 3: Release to the partner

**User Story:** As a Tester in a Match, I want my released fireball to reach my partner's screen, so that the gesture has a shared effect.

#### Acceptance Criteria

1. WHEN a Combo_Release happens while the Chat_State is connected and the Interaction_Controller reports the interaction as available, THE Interaction_Controller SHALL send exactly one Fireball_Throw through the existing M3.1 `throwFireball` path and start one Outgoing_Throw.
2. THE Web_App SHALL send gesture-released throws with the unchanged M3.1 Fireball_Throw format, with no landmarks, pose data or timing fields.
3. WHEN `throwFireball` reports that the Fireball_Throw of a Combo_Release was sent, THE Web_App SHALL show the Cross_Screen_Animation as the only travelling Fireball, with no Local_Release_Visual in the Composite_Canvas.
4. IF `throwFireball` reports that no Fireball_Throw was sent for a Combo_Release (no Match connected, interaction unavailable, Outgoing_Throw playing, buffer full or send error), THEN THE Web_App SHALL play the Local_Release_Visual and keep no pending send for later.
5. WHILE Guest_Mode is active, THE Web_App SHALL recognize the Fireball_Combo and play the Local_Release_Visual on a Combo_Release, with no network traffic.
6. THE receiving Web_App SHALL handle a gesture-released Fireball_Throw with the existing M3.1 receive rules.
7. THE `throwFireball` operation of the Interaction_Controller and of the chat controller SHALL return true exactly when it sent a Fireball_Throw and started an Outgoing_Throw, and false otherwise.
8. THE Throw_Button SHALL keep its M3.1 behavior and SHALL not depend on the Gesture_Tracking_Setting.

### Requirement 4: Ghost_Toggle in Gesture_Mode

**User Story:** As a Tester, I want the victory sign to switch my ghost face on and off at any time, so that I can use Ghost and Fireball in the same chat.

#### Acceptance Criteria

1. WHEN a Victory_Gesture starts while Gesture_Mode is active and no Combo_In_Progress exists, THE Web_App SHALL apply a Ghost_Toggle through the existing Ghost reducer, including its 400 ms toggle cooldown and release latch.
2. WHILE a Combo_In_Progress exists, THE Web_App SHALL ignore Victory_Gesture starts.
3. THE Combo_Recognizer SHALL accept the Fireball_Combo with Ghost transformed or neutral.
4. WHILE Gesture_Mode is active and no Ghost_Toggle has turned Ghost on in the current Camera_Session, THE Tracking_Engine SHALL keep only the Hand_Model loaded.
5. WHEN a Ghost_Toggle turns Ghost on in Gesture_Mode for the first time in a Camera_Session, THE Tracking_Engine SHALL load the Face_Model and SHALL keep it loaded for the rest of the Camera_Session while the Gesture_Tracking_Setting stays on.
6. WHILE the Face_Model is loading or the face is not tracked, THE Web_App SHALL show the existing Ghost face-loss presentation.
7. WHILE Gesture_Mode is active and Ghost is neutral, THE Web_App SHALL run no Face_Model inference.
8. IF a model load resolves after the Gesture_Tracking_Setting was turned off, the camera stopped, the Home_Effect changed to one that does not need the model, or the session was disposed, THEN THE Web_App SHALL discard the result, close the loaded model and leave the model unregistered.

### Requirement 5: Accidental and repeated activation

**User Story:** As a Tester, I want gestures to fire only when I mean them, so that normal hand movement during a chat does not throw fireballs.

#### Acceptance Criteria

1. THE Combo_Recognizer SHALL accept only pose starts emitted by the Gesture_Engine after its existing minimum hold and hysteresis.
2. WHILE a Combo_In_Progress is summoned, THE Combo_Recognizer SHALL keep it until a Fist starts on the Locked_Hand or a Combo_Reset trigger of Requirement 6 occurs, with no step timeout, as in the M1 Spell timing.
3. WHILE a Combo_In_Progress is charging, THE Combo_Recognizer SHALL keep it until an Open_Palm starts on the Locked_Hand or a Combo_Reset trigger of Requirement 6 occurs, with no step timeout, as in the M1 Spell timing.
4. WHILE the Combo_Cooldown of 1500 ms after a Combo_Release is running, THE Combo_Recognizer SHALL ignore Open_Palm starts.
5. WHILE an Outgoing_Throw is playing, THE Combo_Recognizer SHALL ignore Open_Palm starts that would start a new Combo_In_Progress.
6. WHEN a Combo_Reset happens, THE Web_App SHALL remove the Summon_Visual and Charge_Visual within one rendered frame and send no Fireball_Throw.
7. THE Web_App SHALL define the Combo_Cooldown (1500 ms) value as a named provisional constant.
8. THE Combo_Recognizer SHALL apply the Combo_Cooldown inside the existing M1 Fireball reducer, and THE Fireball reducer SHALL keep its M1 behavior for the Spell effect and the Fallback_Controls.

### Requirement 6: Combo_Reset triggers and cleanup

**User Story:** As a Tester, I want half-finished combos to disappear when something changes, so that no stale fireball fires later.

#### Acceptance Criteria

1. WHEN the Gesture_Engine reports the Locked_Hand as lost, THE Combo_Recognizer SHALL perform a Combo_Reset.
2. WHEN the Match ends, the Tester activates Next or Stop, or a new Match starts, THE Combo_Recognizer SHALL perform a Combo_Reset.
3. WHEN the camera stops, the page enters the Paused_State, or the Gesture_Tracking_Setting is turned off, THE Combo_Recognizer SHALL perform a Combo_Reset.
4. WHEN the Home_View session is disposed, THE Web_App SHALL cancel the Combo_Cooldown and release every tracking model, listener and animation frame created for Gesture_Mode.
5. THE Web_App SHALL keep combo state, landmarks and per-frame gesture data outside Svelte reactive state and SHALL publish only state-name changes to the UI.

### Requirement 7: Gesture_Tracking_Setting and independence of video chat

**User Story:** As a Tester, I want to turn gesture tracking off, so that I can save battery or CPU and still chat normally.

#### Acceptance Criteria

1. THE Secondary_Panel SHALL show the Gesture_Tracking_Setting as an accessible on/off switch in Tester_Mode and Guest_Mode, on by default on a Desktop_Device and off by default on a Mobile_Device, and THE Tester SHALL be able to change it on both.
2. WHILE the Gesture_Tracking_Setting is off, THE Tracking_Engine SHALL keep no tracking model loaded and run no inference, and WHEN it is turned off, THE Tracking_Engine SHALL release every loaded tracking model.
3. WHILE the Gesture_Tracking_Setting is off, THE Web_App SHALL keep the Throw_Button and the Fallback_Controls of the selected effect working.
4. WHEN the Gesture_Tracking_Setting is turned on, THE Tracking_Engine SHALL load the models the current Home_Effect needs.
5. IF tracking models fail to load or the browser cannot run tracking, THEN THE Secondary_Panel SHALL show "Gesture tracking unavailable" and THE Web_App SHALL keep the Match, the Remote_Video, the Outgoing_Video_Track and the Throw_Button working.
6. WHILE the Gesture_Tracking_Setting is off or tracking is unavailable, THE Web_App SHALL keep the M2.5 layout and all existing WebRTC behavior unchanged.
7. THE Web_App SHALL keep the existing quality degradation order (tracking cadence, render resolution, effect quality) in Gesture_Mode.
8. WHILE the camera has not been started by the user, THE Tracking_Engine SHALL load no tracking model, regardless of the Gesture_Tracking_Setting.
9. WHEN the camera stops or the Home_View session is disposed, THE Tracking_Engine SHALL release every loaded tracking model.

### Requirement 8: Verification

**User Story:** As the developer, I want a small set of regression tests and honest device results, so that the feature is trustworthy without excess test code.

#### Acceptance Criteria

1. THE implementation SHALL add example-based tests for: one full Fireball_Combo producing exactly one Fireball_Throw; a quick release with no minimum charge time; no step timeout; the Combo_Cooldown; a Combo_Reset on hand loss and on Match change; Victory_Gesture ignored during a Combo_In_Progress; no send while the interaction is unavailable; Local_Release_Visual suppressed only after a reported send; `throwFireball` returning true and false; a stale model load discarded; the Desktop_Device and Mobile_Device defaults of the Gesture_Tracking_Setting; and no model loaded with the Gesture_Tracking_Setting off.
2. THE implementation SHALL add no new property-based tests and SHALL keep the existing property-based tests passing unchanged.
3. WHEN the implementation is complete, THE Vitest suites of `apps/web`, `apps/api` and `packages/shared`, the type check and the production build of `apps/web` SHALL pass in one final run.
4. THE implementation SHALL document a manual procedure for M3.2 on desktop Chrome (primary) and Android Chrome (best effort), with every result row "pending" until a real run.
5. THE `docs/m3-1-manual-verification.md` record SHALL contain only results that the user or a tester reports from real runs, and every check without a reported result SHALL stay "pending".

## Out of scope

- Visible combo instructions, a Spellbook or any tutorial for the Fireball_Combo.
- Shield_Pose in Gesture_Mode, Shield collision or blocking, hit/block decisions and scoring.
- Additional spells, gestures or Interaction_Event types, and any change to the M3.1 protocol.
- New ML models, custom training, a second tracking pipeline, or a move of tracking into a Web Worker.
- Sending landmarks, pose data or combo state over the network.
- Removing the Effect_Selector or the Throw_Button.
- Persisting the Gesture_Tracking_Setting across sessions.
- Changes to public matchmaking, payments or deployment.
