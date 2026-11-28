# Requirements Document

## Introduction

Milestone 1 delivers the local AR playground for JossChat: a guest-accessible, single-device experience in which the webcam becomes an interaction surface. The user selects one active Effect (Ghost or Spell). Ghost is a face-anchored supernatural transformation toggled by a held victory gesture. Spell contains a Fireball (summon, charge, release) and a Shield. Every gesture has a manual fallback control.

M1 introduces only one application package, `apps/web`. Existing documentation, steering, specs, Git files, lockfiles and required configuration files remain allowed. M1 adds no `apps/api` and no `packages/shared`, and excludes authentication, matchmaking, WebRTC, backend services, databases, payments and deployment. The composited canvas is produced locally so that later milestones can transmit it, but nothing is transmitted in M1.

Source of truth: `docs/PRD.md` and the steering files `tech.md`, `structure.md` and `product.md`. Gesture bindings are provisional until tuned on real devices. Performance targets are targets, and every reported measurement must come from a real run.

## Glossary

- **Playground**: The M1 web application in `apps/web`, the local single-user view.
- **Camera_Controller**: The component that requests, holds, and releases the camera MediaStream.
- **Tracking_Engine**: The framework-independent component that runs MediaPipe Tasks Vision face and hand landmark inference.
- **Gesture_Engine**: The framework-independent component that converts hand and face landmarks into discrete gesture events.
- **Render_Engine**: The framework-independent Three.js component that composites the camera frame and Effect visuals onto the Composite_Canvas.
- **Composite_Canvas**: The canvas holding the camera frame plus Effect visuals, unmirrored, suitable for later `captureStream` use.
- **Preview**: The on-screen display of the Composite_Canvas, mirrored horizontally for the local user only.
- **Effect**: A small typed definition of a selectable interaction. M1 has two: Ghost and Spell.
- **Active_Effect**: The single Effect currently selected. Only its gesture handlers and models run.
- **Ghost**: The face-anchored supernatural transformation Effect.
- **Spell**: The Effect containing Fireball and Shield.
- **Fireball**: The spell driven by a finite state machine with states idle, summoned, charging, released and cooldown.
- **Shield**: The defensive spell that the user raises and lowers.
- **Victory_Gesture**: A held two-finger "V" hand pose.
- **Open_Palm**, **Fist**: Hand poses used for Fireball. Open_Palm summons, Fist charges, and a reopened Open_Palm releases.
- **Hysteresis**: Separate enter and exit thresholds, plus a minimum hold duration, that prevent a gesture flickering at a threshold.
- **Tracking_Loss**: A period in which the required face or hand landmarks are not detected.
- **Fallback_Control**: An on-screen button that triggers the same action as a gesture.
- **Diagnostics_Panel**: The UI that shows measured frame rate, inference timings and the current quality tier.
- **Quality_Controller**: The component that adjusts tracking cadence, render resolution and Effect quality.
- **Quality_Tier**: A named level of tracking cadence, render resolution and Effect quality, ordered from highest to lowest.
- **Reduced_Motion**: The user's operating-system `prefers-reduced-motion` setting.
- **Model_Assets**: The MediaPipe WASM files and model files self-hosted under `apps/web/public/models/`.
- **Request_Token**: A monotonically increasing generation number attached to each asynchronous camera or model-initialization request, compared on completion to decide whether the result is still current.
- **Stale_Result**: The result of an asynchronous request whose Request_Token is no longer current because of cancellation, stop, disposal, Effect change or navigation away.
- **Locked_Hand**: The single hand that started the current Fireball sequence and that alone drives that sequence until the sequence ends.
- **Shield_Pose**: The hand pose bound to the Shield gesture, distinct from Open_Palm, Fist and Victory_Gesture. The binding is provisional until tuned on real devices.
- **Gesture_Driven_Sequence**: A Fireball sequence (summon through release or cancel) in which no accepted action came from a Fallback_Control. A summon that comes from a gesture starts a Gesture_Driven_Sequence.
- **Manual_Sequence**: A Fireball sequence in which the summon, or any later accepted action, came from a Fallback_Control. A sequence becomes a Manual_Sequence at the first accepted Fallback_Control action and stays one until it ends. A Manual_Sequence has no Locked_Hand.
- **Action_Reducer**: The single pure transition function per Effect state machine, through which both gestures and Fallback_Controls submit actions.
- **Fallback_Anchor**: A fixed normalized position in unmirrored camera space, defined as a named constant, used to place Fireball and Shield visuals when hand landmarks are unavailable.
- **Landmark_Anchor**: A position derived from tracked landmarks.
- **Anchor_Transition**: A smoothing transition of defined duration between a Landmark_Anchor and a Fallback_Anchor.
- **Ghost_Fallback_Grade**: The frame-level Ghost visual (full-frame spectral colour grade, vignette and aura at reduced intensity) that uses no face-anchored geometry.
- **Render_Scale**: The Quality_Controller-selected factor applied to the camera frame size to obtain the internal resolution of the Composite_Canvas.
- **Paused_State**: The state in which the page is hidden, the render loop and inference are paused, and the camera tracks remain live.
- **Stopped_State**: The state in which the user has stopped the camera and every track is stopped.
- **Timing_Baseline**: The stored timestamp or rolling window used by the render loop, Effect animation, Gesture_Engine, Quality_Controller and diagnostics to compute elapsed time.
- **Visual_Quality_Checklist**: The manual per-Effect rating form recorded on real devices.
- **Resource**: Any camera track, worker, event listener, animation frame, GPU object, or MediaPipe task instance that must be released.

## Requirements

### Requirement 1: Workspace and application foundation

**User Story:** As a developer, I want a minimal, runnable pnpm workspace with the web app, so that M1 can be built and tested from a clean checkout with documented commands.

#### Acceptance Criteria

1. THE Playground SHALL reside in `apps/web` as a Svelte 5, Vite and strict TypeScript application that does not use SvelteKit.
2. WHEN `pnpm dev` is run at the repository root, THE Playground SHALL start the Vite development server.
3. THE repository SHALL add, for M1, only one application package (`apps/web`), and SHALL retain existing documentation (`docs/`), steering (`.kiro/steering`), specs (`.kiro/specs`), Git files, lockfiles and required configuration files (including `pnpm-workspace.yaml`, root `package.json`, `.env.example`, and tsconfig, Vite and lint configuration).
4. THE Playground SHALL separate framework-independent code in `engines/` subfolders (`tracking/`, `gestures/`, `render/`) from Svelte UI code in `features/` and `shared/`.
5. THE `engines/` code SHALL import no Svelte or UI module.
6. THE repository SHALL document the real commands for install, development, unit tests, type check and end-to-end tests.
7. WHEN a dependency is added, THE repository SHALL add it in the task that first uses it.
8. THE repository SHALL contain no `apps/api` and no `packages/shared` in M1, and THE Playground SHALL exclude authentication, matchmaking, WebRTC, backend services, databases, payments and deployment configuration.
9. THE Playground SHALL select its view with a simple pathname-based switch between a landing view and the playground view.

### Requirement 2: Camera permission and lifecycle

**User Story:** As a guest, I want clear camera permission handling and a reliable stop, so that I stay in control of my camera.

#### Acceptance Criteria

1. WHEN the user activates the start-camera control, THE Camera_Controller SHALL request video only, with a 480p ideal resolution and no microphone.
2. WHEN permission is granted, THE Camera_Controller SHALL show the camera in the Preview and report the state "active".
3. IF the user denies permission, THEN THE Playground SHALL show a message that names the denial and explains how to re-enable camera access, and SHALL offer a retry control.
4. IF no camera device is found, THEN THE Playground SHALL show a "no camera found" message.
5. IF the camera is in use by another application or fails to start, THEN THE Playground SHALL show a distinct error message and a retry control.
6. IF the page is served over an insecure origin other than localhost, THEN THE Playground SHALL show a message that camera access requires HTTPS.
7. WHEN the user activates the stop control, THE Camera_Controller SHALL stop every track of the MediaStream and report the state "stopped".
8. WHEN the user leaves the playground view or closes the page, THE Playground SHALL release every Resource.
9. IF a camera track ends unexpectedly, THEN THE Camera_Controller SHALL report the state "lost", release the Resources and show a retry control.
10. THE Playground SHALL show the camera state (idle, requesting, active, denied, unavailable, lost, stopped) at all times in the playground view.
11. WHILE a Camera_Controller request is pending, THE Camera_Controller SHALL ignore further start requests.
12. WHEN the Camera_Controller issues a `getUserMedia` request, THE Camera_Controller SHALL attach a new Request_Token to the request.
13. WHEN a `getUserMedia` request resolves with a stream and the Request_Token is no longer current because of cancellation, stop, disposal or navigation away from the playground view, THE Camera_Controller SHALL stop every track of that stream immediately, and SHALL NOT attach the stream to the Preview or report the state "active".
14. WHEN a `getUserMedia` request rejects and the Request_Token is no longer current, THE Camera_Controller SHALL discard the error without changing the reported camera state.
15. WHEN the user activates the stop control or leaves the playground view while a request is pending, THE Camera_Controller SHALL invalidate the current Request_Token and report the state "stopped" or release its Resources respectively.

### Requirement 3: Mirrored preview and unmirrored composite

**User Story:** As a user, I want the preview to behave like a mirror, so that my movements feel natural, while the composite stays correct for later transmission.

#### Acceptance Criteria

1. THE Preview SHALL display the Composite_Canvas mirrored horizontally.
2. THE Render_Engine SHALL draw the Composite_Canvas unmirrored.
3. WHEN landmarks are mapped to Effect positions, THE Render_Engine SHALL use the unmirrored camera coordinate space.
4. THE Render_Engine SHALL expose the Composite_Canvas so that `captureStream` can be called on it in a later milestone, without calling `captureStream` in M1.
5. WHEN the camera frame has a different aspect ratio from the Preview container, THE Preview SHALL preserve the camera aspect ratio without stretching, using CSS `object-fit: contain` so that the full camera frame stays visible with letterbox or pillarbox bars.
6. THE Render_Engine SHALL derive the internal resolution of the Composite_Canvas from the camera frame size multiplied by the current Render_Scale, and SHALL NOT derive the internal resolution from the Preview container size or from the container's `devicePixelRatio`.
7. THE Composite_Canvas SHALL have the same aspect ratio as the camera frame.
8. THE Preview SHALL scale the Composite_Canvas to the Preview container through CSS only.

### Requirement 4: MediaPipe tracking

**User Story:** As a user, I want face and hand tracking that runs only when needed, so that the effects follow me smoothly without wasting my device's resources.

#### Acceptance Criteria

1. THE Tracking_Engine SHALL load Model_Assets from same-origin paths under `/models/` and SHALL make no runtime request to a CDN for them.
2. WHEN an Effect becomes the Active_Effect, THE Tracking_Engine SHALL load only the models that the Effect requires: face landmarks for Ghost, hand landmarks for Spell and Ghost's Victory_Gesture detection.
3. WHEN the Active_Effect changes, THE Tracking_Engine SHALL release the models that the new Effect does not require.
4. THE Tracking_Engine SHALL run inference on the main thread as the initial M1 implementation, until the Requirement 16 spike decision, and SHALL move inference to a Web Worker only under the conditions of Requirement 15.6.
5. THE Tracking_Engine SHALL run each model at a configurable cadence, with a default of at least 15 Hz for face and 30 Hz for hand where the device allows.
6. WHEN a new camera frame arrives while inference is in progress, THE Tracking_Engine SHALL drop the new frame rather than queue it.
7. THE Tracking_Engine SHALL avoid unnecessary per-frame allocations in application-owned code by reusing application buffers, vectors and typed arrays, and SHALL make no assumption about MediaPipe's internal allocations.
8. THE Tracking_Engine SHALL smooth landmark positions with a documented filter before publishing them to the Gesture_Engine and Render_Engine.
9. IF Model_Assets fail to load, THEN THE Playground SHALL show a model-load error naming the failed model and offer a retry control, and the Fallback_Controls SHALL remain usable.
10. IF the GPU delegate is unavailable or fails to initialize, THEN THE Tracking_Engine SHALL fall back to the CPU delegate and report the delegate in use in the Diagnostics_Panel.
11. WHEN the Tracking_Engine is disposed, THE Tracking_Engine SHALL close every MediaPipe task instance and cancel pending frame callbacks.
12. THE Tracking_Engine SHALL keep landmarks and video frames outside Svelte reactive state.
13. WHEN a MediaPipe task creation or WASM load resolves and its Request_Token is no longer current because of disposal, Effect change or camera stop, THE Tracking_Engine SHALL close the resulting task instance immediately, and SHALL NOT register the instance, start inference with the instance or reactivate any disposed Resource.
14. IF a MediaPipe task creation or WASM load rejects with a Stale_Result, THEN THE Tracking_Engine SHALL discard the error without showing a model-load error.

### Requirement 5: Gesture recognition with hysteresis

**User Story:** As a user, I want gestures to be recognised reliably and not flicker, so that effects trigger when I mean them to and not otherwise.

#### Acceptance Criteria

1. THE Gesture_Engine SHALL classify hand poses as Open_Palm, Fist, Victory_Gesture, Shield_Pose or none, from hand landmarks, using a provisional Shield_Pose binding that remains provisional until tuned on real devices (Requirement 10.4).
2. THE Gesture_Engine SHALL apply Hysteresis to each pose, using an enter threshold, an exit threshold that differs from the enter threshold, and a minimum hold duration, all defined as named constants.
3. WHEN a pose has met its enter threshold continuously for its minimum hold duration, THE Gesture_Engine SHALL emit one gesture-start event for that pose.
4. WHEN an active pose has crossed its exit threshold for its exit hold duration, THE Gesture_Engine SHALL emit one gesture-end event for that pose.
5. WHEN a pose oscillates around a single threshold value, THE Gesture_Engine SHALL emit no more than one gesture-start event per hold period.
6. WHEN Tracking_Loss on the hand lasts less than the loss grace period, THE Gesture_Engine SHALL keep the current gesture state unchanged.
7. IF Tracking_Loss on the hand lasts longer than the loss grace period, THEN THE Gesture_Engine SHALL end all active gestures and emit gesture-end events.
8. WHEN more than one hand is visible and no Fireball sequence is active, THE Gesture_Engine SHALL select the single candidate hand for starting a Fireball sequence by the deterministic selection policy based on available observations, and WHILE a Fireball sequence is active, THE Gesture_Engine SHALL apply no hand selection and SHALL use only the Locked_Hand as defined in criteria 14 to 17.
9. THE Gesture_Engine SHALL run gesture handlers only for the Active_Effect.
10. THE Gesture_Engine SHALL use relative monotonic time and SHALL NOT depend on frame rate for hold durations.
11. THE Gesture_Engine SHALL be a pure function of its inputs (landmarks, timestamp and previous state), so that recorded landmark sequences replay deterministically.
12. FOR ALL recorded landmark sequences, replaying a sequence twice from the initial state SHALL produce identical gesture event sequences (determinism property).
13. WHEN no Fireball sequence is active, THE Gesture_Engine SHALL choose the hand for Fireball gestures by the deterministic selection policy based on available observations.
14. WHEN the Open_Palm gesture starts a Fireball summon, THE Gesture_Engine SHALL lock that hand as the Locked_Hand for the whole sequence (summon, charge, release).
15. WHILE a Fireball sequence is active, THE Gesture_Engine SHALL take Fireball gesture input only from the Locked_Hand, regardless of how the selection policy would rank other visible hands.
16. WHEN another hand appears during a Fireball sequence, THE Gesture_Engine SHALL keep the Locked_Hand unchanged and SHALL ignore the other hand for Fireball gestures.
17. WHEN the Fireball sequence ends by release, cancel or tracking loss, THE Gesture_Engine SHALL clear the Locked_Hand.
18. THE Gesture_Engine SHALL guarantee that a single hand pose drives at most one of Shield and Fireball transitions per processed frame, using the precedence defined in Requirement 10.
19. WHILE a Manual_Sequence is active, THE Gesture_Engine SHALL hold no Locked_Hand and SHALL ignore Fireball gestures from every hand.

### Requirement 6: Three.js rendering and composited canvas

**User Story:** As a user, I want a smooth, polished visual output, so that the effects look convincing over my video.

#### Acceptance Criteria

1. THE Render_Engine SHALL use Three.js and GLSL to draw the camera frame and the Effect visuals onto the Composite_Canvas.
2. THE Render_Engine SHALL drive its render loop with `requestAnimationFrame` and SHALL keep render-loop state outside Svelte reactive state.
3. THE Render_Engine SHALL target a 30 FPS render rate at 480p camera input on the reference devices.
4. THE Render_Engine SHALL reuse geometries, materials, textures and particle buffers across frames.
5. WHEN the Preview container is resized, THE Preview SHALL change only the CSS display dimensions of the Composite_Canvas, THE Render_Engine SHALL keep the internal resolution of the Composite_Canvas unchanged (determined only by the camera frame size and the Render_Scale as in criterion 6 and Requirement 13.10 to 13.12), and THE Camera_Controller SHALL keep the camera running.
6. WHEN the page becomes hidden, THE Render_Engine SHALL pause the render loop and the Tracking_Engine, THE Camera_Controller SHALL keep the camera tracks live, and the Playground SHALL enter the Paused_State. WHEN the page becomes visible again, THE Render_Engine SHALL resume the render loop and the Tracking_Engine.
7. WHEN the page becomes visible after the Paused_State, THE Playground SHALL show a notice that rendering and tracking were paused while the tab was hidden.
8. IF the WebGL context is lost, THEN THE Render_Engine SHALL stop rendering, show a rendering-error message and attempt to restore the context, and IF restoring fails, THEN THE Playground SHALL show a retry control.
9. WHEN the Render_Engine is disposed, THE Render_Engine SHALL dispose all geometries, materials, textures, render targets and the renderer, and cancel the animation frame.
10. IF WebGL is unavailable, THEN THE Playground SHALL show a clear "WebGL not supported" message.
11. WHEN the page becomes visible after the Paused_State, THE Render_Engine SHALL reset every Timing_Baseline: the frame-delta clock, the FPS rolling windows, the Effect animation time and particle simulation deltas, the Gesture_Engine hold timers, and the Quality_Controller measurement windows.
12. THE Render_Engine SHALL clamp the per-frame delta time to a named maximum constant.
13. WHEN the page becomes visible after the Paused_State, THE Gesture_Engine SHALL emit no gesture-start event caused by the time elapsed during the pause, and THE Quality_Controller SHALL make no stage change caused by the time elapsed during the pause.
14. THE Playground SHALL report the Paused_State and the Stopped_State as separate camera and capture states with distinct UI and Diagnostics_Panel wording: the Paused_State states that rendering and tracking are paused while the camera stays on, and the Stopped_State states that the camera is stopped.
15. THE Playground SHALL stop camera tracks on page hide only when the user has activated the stop control.
16. WHILE the Playground is in the Paused_State, THE Playground SHALL treat the Composite_Canvas content as possibly frozen, because a hidden tab can freeze captured frames, and SHALL indicate that state so that a later milestone's `captureStream` use can rely on it.

### Requirement 7: Effect selection

**User Story:** As a user, I want to choose one effect at a time, so that gestures never conflict.

#### Acceptance Criteria

1. THE Playground SHALL show an effect picker listing Ghost and Spell.
2. THE Playground SHALL keep exactly one Effect active at a time.
3. WHEN the user selects another Effect, THE Playground SHALL reset the previous Effect to neutral, clear its visuals and release only the tracking models that the newly selected Effect does not require, before activating the new Effect, and SHALL keep every model that the newly selected Effect also requires loaded without reloading it (for example the hand model shared by Ghost and Spell).
4. THE Playground SHALL show a gesture hint for the Active_Effect that lists each gesture and its Fallback_Control.
5. THE Effect definitions SHALL be small typed objects, and the Playground SHALL contain no effect-definition DSL.
6. THE effect picker SHALL be operable by keyboard and have accessible names for each option.

### Requirement 8: Ghost Transformation

**User Story:** As a user, I want a held victory sign to turn me into a ghost, so that I can transform with a gesture.

#### Acceptance Criteria

1. WHEN Ghost is the Active_Effect and the Victory_Gesture has been held for its minimum hold duration, THE Playground SHALL toggle the Ghost transformation between neutral and transformed.
2. WHILE Ghost is transformed and a face is tracked, THE Render_Engine SHALL anchor a supernatural face effect to the tracked face landmarks, following head position, scale and rotation.
3. THE Ghost visuals SHALL be authored shader or geometry effects that alter the appearance of the face and surrounding area, and SHALL NOT be a placeholder shape or flat overlay.
4. WHEN the Victory_Gesture is still held after a toggle, THE Playground SHALL NOT toggle again until the pose ends and the toggle cooldown elapses.
5. WHEN the user activates the Ghost toggle Fallback_Control, THE Playground SHALL toggle the Ghost transformation.
6. WHEN the user activates the return-to-neutral control, THE Playground SHALL return Ghost to neutral regardless of tracking state.
7. IF face Tracking_Loss lasts longer than the loss grace period while Ghost is transformed, THEN THE Render_Engine SHALL fade the Ghost visuals out within 300 ms and SHALL restore them when the face is tracked again.
8. WHEN Ghost transitions between neutral and transformed, THE Render_Engine SHALL animate the transition, or WHILE Reduced_Motion is set SHALL switch between the two states with at most a simple opacity change.
9. WHEN the Ghost effect is deactivated or the camera stops, THE Playground SHALL reset Ghost to neutral.
10. WHILE Ghost is transformed and face landmarks are unavailable because the face model is not loaded, failed to load or lost tracking, THE Render_Engine SHALL show the Ghost_Fallback_Grade at reduced intensity, with the face-anchored parts faded out per criterion 7.
11. WHILE the Ghost_Fallback_Grade is shown, THE Render_Engine SHALL keep animating the frame-level visuals and SHALL render no face-anchored geometry at a stale or misplaced position.
12. WHEN face landmarks become available again while Ghost is transformed, THE Render_Engine SHALL fade the face-anchored parts back in without a visual jump.

### Requirement 9: Fireball

**User Story:** As a user, I want to summon, charge and release a fireball with my hand, so that casting feels physical without controllers.

#### Acceptance Criteria

1. THE Fireball SHALL be modelled as an explicit finite state machine with states idle, summoned, charging, released and cooldown.
2. WHEN Spell is the Active_Effect, the Fireball is idle and the Open_Palm gesture starts, THE Fireball SHALL enter summoned and THE Render_Engine SHALL draw the fireball at the tracked palm position.
3. WHILE a Gesture_Driven_Sequence is summoned or charging, THE Render_Engine SHALL keep the fireball anchored to the tracked palm position of the Locked_Hand, subject to criteria 18 to 20.
4. WHEN the Fireball is summoned and the Fist gesture starts, THE Fireball SHALL enter charging and THE Render_Engine SHALL visibly grow the fireball in size and intensity over the charge duration up to a defined maximum.
5. WHEN the Fireball is charging and the Open_Palm gesture starts again, THE Fireball SHALL enter released and THE Render_Engine SHALL launch the fireball from the palm position toward the upper-centre region of the frame.
6. WHEN the Fireball enters released, THE Render_Engine SHALL animate the projectile for a finite flight duration, and WHEN the flight ends, THE Fireball SHALL enter cooldown.
7. WHILE the Fireball is in released or cooldown, THE Fireball SHALL ignore summon, charge and release gestures and Fallback_Controls.
8. WHEN the cooldown duration elapses, THE Fireball SHALL return to idle.
9. WHEN a gesture is held across a state change, THE Fireball SHALL produce at most one cast per gesture sequence.
10. IF hand Tracking_Loss lasts longer than the loss grace period while a Gesture_Driven_Sequence is summoned or charging, THEN THE Fireball SHALL cancel to idle and THE Render_Engine SHALL fade the fireball out.
11. WHEN the user activates the cancel control while the Fireball is summoned or charging, THE Fireball SHALL return to idle.
12. WHEN the Active_Effect changes or the camera stops, THE Fireball SHALL return to idle and THE Render_Engine SHALL dispose active fireball visuals.
13. THE Fireball SHALL depend on no forward depth estimate for release.
14. FOR ALL sequences of Fireball inputs (gestures, Fallback_Control activations, tracking loss, timer ticks), THE Fireball state machine SHALL end in a defined state, and SHALL emit at most one release per summon (invariant).
15. THE Fireball SHALL release a deterministic sequence of states for a given input sequence (model-based property check against a reference transition table).
16. WHILE a Gesture_Driven_Sequence is summoned or charging, THE Fireball SHALL take gesture input only from the Locked_Hand defined in Requirement 5.
17. IF the Locked_Hand is lost for longer than the loss grace period while a Gesture_Driven_Sequence is summoned or charging, THEN THE Fireball SHALL cancel to idle, consistent with criterion 10, even when another hand is visible.
18. WHERE hand landmarks are available and a Gesture_Driven_Sequence is active, THE Render_Engine SHALL place the fireball at the Landmark_Anchor of the Locked_Hand palm.
19. WHERE hand landmarks are unavailable or a Manual_Sequence is active, THE Render_Engine SHALL place the fireball at the Fallback_Anchor for Fireball, defined as a named constant at the lower-centre of unmirrored camera space.
20. WHEN the anchor source switches between the Landmark_Anchor and the Fallback_Anchor, THE Render_Engine SHALL move the fireball through an Anchor_Transition of a named constant duration, with no jump larger than the per-frame displacement that the Anchor_Transition permits.
21. WHEN a Fireball Fallback_Control launches the release, THE Render_Engine SHALL launch the projectile from the current anchor toward the upper-centre region of the frame.
22. WHILE a Manual_Sequence is active, THE Fireball SHALL remain operable through the Fallback_Controls with the fireball placed at the Fallback_Anchor for Fireball, and hand Tracking_Loss of any duration SHALL NOT cancel the Manual_Sequence.

### Requirement 10: Shield

**User Story:** As a user, I want a shield I can raise and lower, so that the defensive half of the Spell effect is available for later shared AR.

#### Acceptance Criteria

1. WHEN Spell is the Active_Effect and the user activates the shield Fallback_Control, THE Playground SHALL toggle the Shield between lowered and raised.
2. WHEN the Shield gesture is held for its minimum hold duration, THE Playground SHALL raise the Shield, and WHEN the gesture ends past its exit hold duration, THE Playground SHALL lower the Shield.
3. WHILE the Shield is raised, THE Render_Engine SHALL draw a shield visual anchored to the user's tracked position.
4. THE Shield gesture binding SHALL be a named constant that remains provisional until tuned with real cameras during M1, and the verification record SHALL state the final tuned binding, or SHALL state that the binding remains provisional and untuned.
5. IF hand Tracking_Loss lasts longer than the loss grace period while a gesture-raised Shield is up, THEN THE Playground SHALL lower the Shield.
6. WHEN the Active_Effect changes or the camera stops, THE Playground SHALL lower the Shield.
7. THE Shield_Pose SHALL be distinguishable from Open_Palm, Fist and Victory_Gesture, and the Gesture_Engine unit tests SHALL verify that no synthetic landmark set classifies as the Shield_Pose and as Open_Palm, Fist or Victory_Gesture at the same time.
8. WHILE the Fireball is summoned or charging, THE Gesture_Engine SHALL ignore the Shield_Pose on the Locked_Hand.
9. WHILE the Fireball is idle, released or cooldown, THE Gesture_Engine SHALL accept the Shield_Pose from any visible hand, and a hand that holds the Shield_Pose SHALL NOT start a Fireball summon.
10. IF the Shield_Pose and an Open_Palm start in the same frame on the same hand, THEN THE Gesture_Engine SHALL apply only the Fireball transition when the Fireball is idle and a hand has not been locked, and SHALL apply no Shield transition, so that the precedence is defined and deterministic.
11. WHERE hand landmarks are available, THE Render_Engine SHALL anchor the Shield visual to the Landmark_Anchor of the Shield hand.
12. WHERE hand landmarks are unavailable, THE Render_Engine SHALL anchor the Shield visual at the Fallback_Anchor for Shield, defined as a named constant at the centre of unmirrored camera space.
13. WHEN the Shield anchor source switches between the Landmark_Anchor and the Fallback_Anchor, THE Render_Engine SHALL apply an Anchor_Transition as defined in Requirement 9.

### Requirement 11: Manual fallback controls

**User Story:** As a user, I want buttons for every gesture, so that I can use the effects when tracking is poor or when I cannot use gestures.

#### Acceptance Criteria

1. THE Playground SHALL provide a Fallback_Control for each gesture-driven action: Ghost toggle, return to neutral, Fireball summon, Fireball charge, Fireball release, Fireball cancel and Shield toggle.
2. WHEN a Fallback_Control is activated, THE Playground SHALL perform the same state transition as the corresponding gesture.
3. WHILE the camera state is not "active", THE Playground SHALL disable the Fallback_Controls and show why they are disabled.
4. WHILE a Fallback_Control is not valid for the current state, THE Playground SHALL disable that Fallback_Control.
5. WHEN tracking models are unavailable, THE Fallback_Controls SHALL still operate.
6. THE Fallback_Controls SHALL be operable by touch, pointer and keyboard, with a touch target of at least 44 by 44 CSS pixels.
7. THE Playground SHALL submit gestures and Fallback_Controls to the same Action_Reducer entry point for each state machine, so that both input sources share the same transitions and validity rules.
8. THE Action_Reducer SHALL process actions in the order received, one at a time.
9. IF an action is not valid for the current state, THEN THE Action_Reducer SHALL leave the state unchanged and SHALL report the action as rejected.
10. WHEN a gesture-end event arrives after a manual action started the same transition, THE Action_Reducer SHALL leave the manual action's resulting state unchanged, unless the transition is defined in this document as ending on gesture end (the gesture-raised Shield in Requirement 10).
11. WHEN a manual action has changed the state while a gesture is still held, THE Gesture_Engine SHALL NOT retrigger that gesture's action until the pose ends and starts again.
12. WHEN a Fallback_Control raises the Shield, THE Playground SHALL mark the Shield as manually raised, and a Shield_Pose end SHALL NOT lower a manually raised Shield.

### Requirement 12: Performance diagnostics

**User Story:** As a developer, I want real measurements of frame rate and inference time, so that I can tune quality and report honest results.

#### Acceptance Criteria

1. THE Diagnostics_Panel SHALL show render FPS, tracking rate, hand and face inference time per frame, dropped-frame count, camera resolution, delegate in use and current Quality_Tier.
2. THE Diagnostics_Panel SHALL compute each value from measurements taken at runtime over a rolling window of at least 1 second.
3. WHEN the user toggles the Diagnostics_Panel, THE Playground SHALL show or hide it, and SHALL hide it by default.
4. WHILE the Diagnostics_Panel is hidden, THE Playground SHALL continue to collect the measurements the Quality_Controller needs.
5. WHEN the user activates the export control, THE Diagnostics_Panel SHALL export the recent measurements, device user agent and Quality_Tier history as a JSON file saved locally on the user's device.
6. THE Diagnostics_Panel SHALL show a value as "not measured" when no measurement exists, and SHALL NOT display placeholder numbers.
7. THE Playground SHALL log no raw media, video frames or landmarks.
8. THE Diagnostics_Panel SHALL publish values to the UI at no more than 4 updates per second.

### Requirement 13: Adaptive quality

**User Story:** As a user on a slower device, I want the app to reduce quality gracefully, so that the experience stays responsive.

#### Acceptance Criteria

1. THE Quality_Controller SHALL define an ordered set of Quality_Tiers, each specifying tracking cadence, render resolution and Effect quality.
2. WHEN the measured render FPS stays below the degrade threshold for the degrade window, THE Quality_Controller SHALL step down one degradation stage, in the order: tracking cadence, then render resolution, then Effect quality.
3. WHEN measured performance stays above the recovery threshold for a recovery window longer than the degrade window, THE Quality_Controller SHALL step up one stage.
4. THE Quality_Controller SHALL apply Hysteresis so that it changes at most one stage per cooldown period.
5. WHEN the Quality_Tier changes, THE Playground SHALL update the Diagnostics_Panel and SHALL continue the camera and gesture state without interruption.
6. IF the lowest Quality_Tier is reached and FPS remains below the degrade threshold, THEN THE Playground SHALL show a notice that the device is struggling.
7. WHEN the user selects a manual quality override, THE Quality_Controller SHALL hold the selected Quality_Tier and SHALL stop automatic changes until the user selects automatic mode.
8. THE Quality_Controller SHALL be a pure function of its measurements, current stage and timestamp, so that it can be tested without a browser.
9. THE degrade and recovery thresholds, window durations and cooldown SHALL be named constants.
10. THE Quality_Controller SHALL manage the internal rendering resolution through Render_Scale tiers, each tier a named constant factor of the camera frame size.
11. WHEN the Preview container is resized or the device pixel ratio changes, THE Render_Engine SHALL keep the Composite_Canvas internal resolution unchanged.
12. WHEN the Render_Scale changes, THE Render_Engine SHALL resize the Composite_Canvas internal resolution while keeping the camera aspect ratio.

### Requirement 14: Responsive, accessible interface

**User Story:** As a user on a phone or desktop, I want an interface that fits my screen and respects my accessibility settings, so that I can use the playground comfortably.

#### Acceptance Criteria

1. WHILE the viewport is at least 1024 CSS pixels wide, THE Playground SHALL place the Preview and the control panel side by side.
2. WHILE the viewport is narrower than 1024 CSS pixels, THE Playground SHALL stack the control panel below the Preview, with the Preview fully visible without scrolling in portrait orientation.
3. THE Playground SHALL use a dark theme with restrained supernatural accents defined as design tokens.
4. THE Playground SHALL be written in English.
5. THE Playground SHALL show the camera state, active Effect, tracking state (tracked, lost) and Quality_Tier in the playground view.
6. WHILE Reduced_Motion is set, THE Playground SHALL disable decorative UI animation and reduce Effect motion, such as screen shake and particle turbulence.
7. THE Playground SHALL provide visible focus indicators and accessible names for every control.
8. THE Playground SHALL announce camera, error and tracking-state changes to assistive technology through a live region.
9. THE text and control colours SHALL have a contrast ratio of at least 4.5:1 against their backgrounds for text and 3:1 for non-text control boundaries.
10. WHEN the device orientation or viewport size changes, THE Playground SHALL adapt the layout without restarting the camera.
11. THE Playground SHALL show guests the local preview only and SHALL present no login, matchmaking or network controls.
12. THE Playground SHALL NOT use stock or copied competitor assets, and SHALL attribute any third-party asset or model.

### Requirement 15: Resource disposal and error handling

**User Story:** As a developer, I want every resource to have a disposal and error path, so that the playground never leaks cameras, workers or GPU memory.

#### Acceptance Criteria

1. THE Playground SHALL provide a disposal path for every Resource.
2. WHEN the camera stops or the playground view unmounts, THE Playground SHALL cancel animation frames, remove event listeners, close every MediaPipe task instance and dispose GPU objects owned by the affected component, and WHEN the Effect changes, THE Playground SHALL close only the MediaPipe task instances that the newly selected Effect does not require and SHALL dispose the GPU objects of the previous Effect.
3. WHEN the camera is stopped, THE Playground SHALL leave no active camera track, animation frame or MediaPipe task instance.
4. IF an unhandled error occurs in the tracking or render loop, THEN THE Playground SHALL stop the loop, show an explicit error state and keep the Fallback_Controls that do not depend on the failed component usable.
5. WHEN the user starts the camera again after stopping it, THE Playground SHALL reach the "active" state without a page reload and with all Effect state in neutral.
6. THE Playground SHALL run MediaPipe inference on the main thread at the start of M1, and MAY adopt a Web Worker only if the recorded Requirement 16 spike measurements justify the change, with feature detection, a controlled fallback to main-thread inference, a disposal and termination path, and an error path for every adopted worker.
7. WHEN a camera, model or render initialization completes after disposal, Effect change or camera stop, THE Playground SHALL release the resulting Resource immediately and SHALL NOT register the Resource.
8. WHEN the camera stops, THE Playground SHALL invalidate every outstanding Request_Token.

### Requirement 16: Worker compatibility spike

**User Story:** As a developer, I want a recorded worker spike, so that the main-thread decision is based on measurements.

#### Acceptance Criteria

1. THE Playground project SHALL contain a documented spike that evaluates running MediaPipe in a Web Worker, covering module and classic workers, WASM loading and the GPU delegate.
2. THE spike SHALL compare main-thread and worker measurements for inference time and render FPS on at least one real device, and SHALL record the device and browser version.
3. THE spike document SHALL state the decision (stay on main thread, or move to a worker) and the measurements that support it.
4. IF the spike was not run on a real device, THEN THE spike document SHALL state that it was not run, and SHALL contain no measurements.
5. THE spike code SHALL stay out of the production bundle unless and until the recorded decision adopts a worker.

### Requirement 17: Automated testing

**User Story:** As a developer, I want automated tests for the logic that matters, so that regressions in gestures and state machines are caught early.

#### Acceptance Criteria

1. THE Playground SHALL include Vitest unit tests for the Gesture_Engine pose classification and Hysteresis, the Fireball state machine, the Ghost toggle logic, the Shield logic and the Quality_Controller.
2. THE Playground SHALL include fast-check property tests only for the Fireball state machine invariants (Requirement 9.14), gesture Hysteresis (Requirement 5.5) and Quality_Controller stability (at most one stage change per cooldown period).
3. THE Playground SHALL include Vitest tests that replay recorded or synthetic landmark sequences through the Gesture_Engine and assert the gesture events.
4. THE Playground SHALL include Playwright end-to-end tests that use Chromium's fake media device flags for the camera, covering permission grant, permission denial, camera stop with released tracks, effect switching and Fallback_Controls.
5. THE test code SHALL label any mocked or fake input as such, and mocks SHALL appear only in tests.
6. WHEN `pnpm test` is run, THE Playground SHALL run the unit and property tests, and the run SHALL fail if any test fails.
7. WHEN `pnpm typecheck` is run, THE Playground SHALL report no TypeScript errors under strict mode.
8. THE Playground SHALL NOT claim in tests or documentation that fake-camera tests verify real tracking quality.
9. THE Playground SHALL include Vitest tests, using fakes labelled as mocks, that verify a `getUserMedia` stream resolving after cancellation, stop, disposal or navigation away has every track stopped and is never attached or reported as "active" (Requirement 2.13).
10. THE Playground SHALL include Vitest tests, using fakes labelled as mocks, that verify a MediaPipe task creation or WASM load resolving after disposal, Effect change or camera stop closes the task instance and registers no Resource (Requirement 4.13).
11. WHERE the Chromium fake media device flags allow, THE Playground SHALL include a Playwright test that stops the camera or leaves the playground view while the permission request is pending and verifies that no track stays live.
12. THE Playground SHALL include Vitest tests that verify the Locked_Hand rules, including a second hand that the selection policy ranks higher failing to take over a Fireball sequence (Requirements 5.13 to 5.17).
13. THE Playground SHALL include Vitest tests that verify the Shield and Fireball mutual-exclusion and precedence rules (Requirements 10.7 to 10.10).
14. THE Playground SHALL include Vitest tests that verify Action_Reducer ordering, rejection, gesture-end handling and non-retrigger after a manual action (Requirements 11.7 to 11.12), and a Playwright test of Fallback_Controls with gestures unavailable.
15. THE Playground SHALL include Vitest tests that verify the Timing_Baseline reset, the delta-time clamp and the absence of gesture or Quality_Controller changes after a simulated pause (Requirements 6.11 to 6.13).
16. THE Playground SHALL include Vitest tests that verify the Composite_Canvas internal size is a function of the camera frame size and Render_Scale only (Requirements 3.6, 13.11), and that a Preview container resize or devicePixelRatio change leaves the internal size unchanged and changes only CSS display dimensions (Requirement 6.5).
17. THE Playground SHALL include Vitest tests, using fakes labelled as mocks, that verify a Manual_Sequence survives hand Tracking_Loss longer than the loss grace period, stays operable through the Fallback_Controls at the Fallback_Anchor, and that a Gesture_Driven_Sequence is cancelled under the same condition (Requirements 9.10, 9.17 to 9.19).
18. THE Playground SHALL include Vitest tests that verify the Gesture_Engine does not change its selected hand during an active Fireball sequence when the selection policy ranks another hand higher, and applies the selection policy only when no sequence is active (Requirements 5.8, 5.13 to 5.16).
19. THE Playground SHALL include Vitest tests, using fakes labelled as mocks, that verify an Effect switch from Ghost to Spell keeps the already loaded hand model without reloading it, releases the face model, and that a switch away from Spell releases the hand model only when the new Effect does not require it (Requirements 4.3, 7.3, 15.2).
20. THE Playground SHALL include Vitest tests that verify the Gesture_Engine classifies the Shield_Pose as a pose distinct from Open_Palm, Fist and Victory_Gesture, and ignores Fireball gestures during a Manual_Sequence (Requirements 5.1, 5.19).

### Requirement 18: Real-device verification and honest documentation

**User Story:** As a product owner, I want recorded manual verification on real devices, so that I know what really works.

#### Acceptance Criteria

1. THE repository SHALL contain a manual verification procedure for M1 that covers desktop Chrome and Android Chrome with real cameras.
2. THE procedure SHALL cover permission denied, no hand or face in frame, camera stop, effect switching, each Fallback_Control, gesture tuning for Victory_Gesture, Fireball and Shield, and backgrounding the tab.
3. THE procedure SHALL describe how to reach the dev server from a phone through an HTTPS tunnel to the web dev server only, with allowed hosts restricted.
4. THE repository SHALL contain a results record in which each entry states the device, browser version, date, the check performed and pass or fail.
5. THE results record SHALL leave unverified checks marked "not verified", and SHALL contain only measurements from real runs.
6. WHERE iOS Safari is tested, THE results record SHALL label it best-effort.
7. THE documentation SHALL NOT claim a feature works until a recorded result exists for it.
8. THE verification procedure SHALL contain a Visual_Quality_Checklist for Ghost, Fireball and Shield that is completed on desktop Chrome and Android Chrome with real cameras.
9. THE Visual_Quality_Checklist SHALL rate each Effect on the criteria of Requirement 19, including its appearance at lowered Quality_Tiers and under Reduced_Motion, with a pass or fail result and notes per entry.
10. THE Visual_Quality_Checklist SHALL leave entries "not verified" until a real run is recorded, and SHALL contain no invented ratings.
11. THE M1 exit documentation SHALL record actual FPS and inference timings from the Diagnostics_Panel export, the worker spike result and the confirmed absence of orphan workers and animation loops after the camera stops.

### Requirement 19: Visual quality

**User Story:** As a user, I want polished, original effects, so that the interaction feels convincing and distinctive.

#### Acceptance Criteria

1. THE Render_Engine SHALL render Ghost as a face-anchored transformation with an animated spectral aura and smooth transitions between neutral and transformed.
2. THE Render_Engine SHALL render Fireball with an animated flame core, visible energy accumulation during charging, embers, and a projectile trail during flight.
3. THE Render_Engine SHALL render Shield as a translucent energy field with animated surface detail and smooth activation and deactivation transitions.
4. THE Render_Engine SHALL author each Effect visual from original procedural geometry and GLSL shaders.
5. THE Render_Engine SHALL use no placeholder visuals, generic glowing circles, emoji or stock or copied assets as a final Effect visual.
6. WHILE the Quality_Tier is lowered, THE Render_Engine SHALL keep each Effect recognisable by reducing particle counts, shader complexity or trail length rather than removing the Effect.
7. WHILE Reduced_Motion is set, THE Render_Engine SHALL keep each Effect recognisable with reduced motion, as defined in Requirement 14.6.
8. THE Render_Engine SHALL reuse geometries, materials and particle buffers for every Effect visual, as defined in Requirement 6.4.
