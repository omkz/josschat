# Implementation Plan: M1 Local AR Playground

## Overview

This plan builds `apps/web` in thin vertical slices, each adding behavior, errors, tests and manual verification notes per `structure.md`. Order: workspace bootstrap, shared engine utilities, camera, tracking, orchestrator scheduling, gestures, effect reducers, quality controller, render engine, effect visuals, orchestrator wiring, fallback controls, diagnostics, responsive/accessible UI, error-handling pass, worker spike, Playwright e2e, and documentation/manual-verification templates. Property tests are scoped exactly to the three areas the design's Correctness Properties section defines (Fireball invariant, gesture hysteresis, Quality_Controller stability); everything else uses Vitest unit/integration tests. All code is TypeScript (per `tech.md`); no language selection is needed since the design already specifies TypeScript throughout.

## Tasks

- [x] 1. Set up workspace and application bootstrap
  - [x] 1.1 Create root workspace files
    - Add/confirm `pnpm-workspace.yaml`, root `package.json`, `.env.example`, root tsconfig/lint config per `structure.md`
    - _Requirements: 1.1, 1.3, 1.8_
  - [x] 1.2 Scaffold `apps/web` as Svelte 5 + Vite strict-TypeScript app (no SvelteKit)
    - Create `apps/web/src/main.ts`, `App.svelte`, strict `tsconfig.json`, Vite config; empty `engines/`, `features/`, `shared/` folders per `structure.md`
    - _Requirements: 1.1, 1.4, 1.5_
  - [x] 1.3 Add pathname-based view switch
    - `main.ts` reads `location.pathname` and mounts a `Landing.svelte` stub or `Playground.svelte` stub, no router dependency
    - _Requirements: 1.9_
  - [x] 1.4 Document real setup commands
    - README section with install, `pnpm dev`, unit test, typecheck and e2e commands
    - _Requirements: 1.2, 1.6_

- [x] 2. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 3. Implement shared engine utilities
  - [x] 3.1 Implement `Lifecycle` interface and `withRequestToken` helper in `engines/shared/`
    - Generic Request_Token wrapper used by Camera_Controller and Tracking_Engine; discards stale results and releases any acquired resource immediately
    - _Requirements: 2.12, 2.13, 2.14, 4.13, 4.14_
  - [x] 3.2 Write unit tests for `withRequestToken`
    - Stale resolve/reject is discarded without side effects; current-token resolve proceeds normally
    - _Requirements: 2.13, 2.14, 4.13, 4.14_

- [x] 4. Implement camera lifecycle
  - [x] 4.1 Implement `CameraController` states and guarded start
    - `idle/requesting/active/denied/unavailable/lost/stopped`, video-only 480p-ideal request, no mic, single-flight start guard
    - _Requirements: 2.1, 2.2, 2.11_
  - [x] 4.2 Wire Request_Token and clean-restart guarantee into `CameraController`
    - `start()`/`stop()` use `withRequestToken`; `stop()` stops all tracks, clears `srcObject`, invalidates the token even with no pending request; `track.onended` reports `lost`
    - _Requirements: 2.7, 2.9, 2.12, 2.13, 2.14, 2.15, 15.5, 15.8_
  - [x] 4.3 Wire camera UI into the Playground feature
    - State display (idle/requesting/active/denied/unavailable/lost/stopped), named error messages (denied/no-device/busy/insecure-origin) with retry controls, live-region announcement
    - _Requirements: 2.3, 2.4, 2.5, 2.6, 2.10, 14.8_
  - [x] 4.4 Write unit tests for `CameraController`
    - Permission denied/no device/busy/insecure-origin paths, track-ended→lost, single-flight start ignored while pending, stale resolve/reject discarded and never attached/reported active (mocked `getUserMedia`, labelled as mocks)
    - _Requirements: 2.3, 2.4, 2.5, 2.6, 2.9, 2.11, 2.13, 2.14, 17.5, 17.9_

- [x] 5. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. Implement tracking engine
  - [x] 6.1 Implement `TrackingEngine` model loading
    - `FilesetResolver.forVisionTasks` + `HandLandmarker`/`FaceLandmarker.createFromOptions` from same-origin `/models/`, GPU delegate with one CPU retry on failure, `setActiveModels` Request_Token-guarded, `getDelegate`
    - _Requirements: 4.1, 4.2, 4.10, 4.13, 4.14_
  - [x] 6.2 Implement hand-identity resolution
    - Palm-centre nearest-match with time-scaled max displacement, handedness/score tie-break, deterministic ascending-id assignment, unmatched-since timer and id expiry after `LOSS_GRACE_MS`
    - _Requirements: 5.8, 5.13, 5.14, 5.17_
  - [x] 6.3 Implement per-hand/face smoothing filter
    - Independent filter state per `TrackedHandId` and for the tracked face; created on id assignment, discarded on expiry
    - _Requirements: 4.8_
  - [x] 6.4 Implement `processFrame`/`getLatestHands`/`getLatestFace`/pause/resume/dispose
    - Synchronous `detectForVideo` wrapper, drop-not-queue on overlapping frames, reused typed-array buffers, `dispose()` closes every loaded task instance
    - _Requirements: 4.4, 4.6, 4.7, 4.11, 4.12_
  - [x] 6.5 Write unit tests for `TrackingEngine`
    - Hand-identity continuity under small displacement, new-id assignment, id expiry after loss grace, deterministic tie-break order; model-load failure + retry; GPU→CPU fallback reporting; Request_Token stale create/WASM-load discarded and instance closed, never registered; dispose closes every task instance
    - _Requirements: 4.9, 4.10, 4.13, 4.14, 17.10_

- [x] 7. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 8. Implement orchestrator frame scheduler
  - [x] 8.1 Implement due-model scheduling with starvation-safe budget
    - Per-model cadence due-check, per-tick `FRAME_INFERENCE_BUDGET_MS` budget, `consecutiveSkips` counter with `MAX_CONSECUTIVE_MODEL_SKIPS` forced-run pre-emption, strictly-increasing per-instance timestamps
    - _Requirements: 4.5, 4.6, 6.12_
  - [x] 8.2 Write unit tests for the frame scheduler
    - A model due but repeatedly budget-skipped is forced to run within the starvation bound; skipped model's `lastRunAt` is not advanced; two same-tick calls never share a timestamp
    - _Requirements: 4.5, 4.6_

- [x] 9. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 10. Implement gesture engine
  - [x] 10.1 Implement pose classification and per-hand hysteresis
    - Open_Palm/Fist/Victory/Shield_Pose/none classification from landmarks; independent `poseHold` hysteresis per `TrackedHandId` with named enter/exit thresholds and min hold/exit-hold durations; pure `step(state, input, now)`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.10, 5.11_
  - [x] 10.2 Write property test for gesture hysteresis
    - **Property 2: Gesture hysteresis emits at most one start per hold period under oscillation, independent per hand**
    - **Validates: Requirements 5.5, 5.2**
  - [x] 10.3 Implement loss grace, hand-lost events, candidate selection and Shield/Fireball precedence
    - `gesture-end` + `hand-lost` on expiry; deterministic candidate selection (locked-hand-recency → palm area → centre proximity → lowest id) applied only when `fireballLock` is null; same-frame Shield_Pose+Open_Palm precedence emits only the Fireball-eligible event when idle/unlocked
    - _Requirements: 5.6, 5.7, 5.8, 5.9, 5.13, 5.15, 5.16, 5.18, 5.19, 10.7, 10.8, 10.9, 10.10_
  - [x] 10.4 Write unit tests for the gesture engine
    - Classification fixtures for all five poses incl. Shield_Pose distinctness from the other three (10.7); replay of recorded/synthetic sequences twice yields identical events (determinism, 5.12); candidate selection policy applies only with no active sequence and a higher-ranked second hand never takes over an active sequence; Shield/Fireball precedence fixtures
    - _Requirements: 5.12, 5.13, 5.14, 5.16, 5.17, 10.7, 17.3, 17.12, 17.18, 17.20_

- [x] 11. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 12. Implement effect reducers
  - [x] 12.1 Implement Fireball reducer and transition table
    - `idle/summoned/charging/released/cooldown`, `lockedHandId`/`sequenceKind` ownership, Locked_Hand-only gesture acceptance, gesture→manual takeover conversion (one-way), handLost rules distinguishing Gesture_Driven_Sequence vs Manual_Sequence
    - _Requirements: 9.1-9.9, 9.11-9.13, 9.16, 9.17, 9.22, 11.7, 11.9_
  - [x] 12.3 Implement Ghost reducer
    - `neutral/transformed` toggle with cooldown, held-pose non-retrigger, return-to-neutral regardless of tracking, reset on deactivate/camera-stop
    - _Requirements: 8.1, 8.4, 8.5, 8.6, 8.9, 11.9, 11.11_
  - [x] 12.4 Implement Shield reducer
    - `lowered/raised`, `raisedBy`/`raisedByHandId` sole ownership, originating-hand-only lowering for a gesture-raised Shield, manual-raise immune to any pose end, reset on deactivate/camera-stop
    - _Requirements: 10.1, 10.2, 10.5, 10.6, 11.9, 11.12_
  - [x] 12.2 Write property test for the Fireball invariant
    - **Property 1: Fireball ends in a defined state with at most one release per summon, the lock is consistent with sequence kind, and a manual takeover is irreversible and un-cancellable by hand loss**
    - **Validates: Requirements 9.14, 5.14, 5.17, 9.22**
  - [x] 12.5 Write unit tests for all three reducers
    - Invalid-action rejection leaves state unchanged (11.9); actions processed one at a time in arrival order (11.8); Manual_Sequence survives Tracking_Loss while Gesture_Driven_Sequence cancels under the same loss (9.10, 9.17-9.19); Shield originating-hand accept/reject fixtures incl. manually-raised Shield keeping `raisedByHandId === null` for its lifetime (10.1-10.6, 11.12)
    - _Requirements: 9.10, 9.17, 9.18, 9.19, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 11.8, 11.9, 11.10, 11.11, 11.12, 17.13, 17.14, 17.17_

- [x] 13. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 14. Implement quality controller
  - [x] 14.1 Implement `QualityController.step` and the five-stage tier table
    - Pure `(state, measurement) -> state`; `QUALITY_TIERS` table; degrade on below-threshold window, recover on above-threshold window longer than degrade window; one stage per `STAGE_COOLDOWN_MS`; manual-override mode halts auto changes
    - _Requirements: 13.1, 13.2, 13.4, 13.7, 13.8, 13.9, 13.10_
  - [x] 14.2 Write property test for Quality_Controller stability
    - **Property 3: Quality_Controller changes at most one stage per cooldown period**
    - **Validates: Requirements 13.2, 13.3, 13.4**
  - [x] 14.3 Write unit tests for `QualityController`
    - Manual override holds the selected tier until automatic mode is reselected; lowest-tier-and-still-below-threshold flag is exposed for the struggling-device notice
    - _Requirements: 13.6, 13.7_

- [x] 15. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 16. Implement render engine core
  - [x] 16.1 Implement `RenderEngine.init`/scene setup/coordinate spaces
    - `WebGLRenderer`, orthographic camera matching composite-canvas pixel space, video-background `PlaneGeometry` + `VideoTexture` bound once, unmirrored drawing, feature-detect WebGL
    - _Requirements: 3.2, 3.3, 3.4, 3.7, 6.1, 6.10_
  - [x] 16.2 Implement `computeCompositeSize`, `setRenderScale`, `setQualityTier`
    - Internal resolution derived only from camera frame size × `Render_Scale`, never from container size or devicePixelRatio; resize keeps camera aspect ratio
    - _Requirements: 3.6, 13.10, 13.11, 13.12_
  - [x] 16.3 Implement GPU resource lifecycle and context loss handling
    - `render(input, deltaMs)` with `MAX_DELTA_MS` clamp, reused geometries/materials/particle buffers, `webglcontextlost`/`webglcontextrestored` recreate GPU objects from held descriptions, full `dispose()`
    - _Requirements: 6.2, 6.4, 6.8, 6.9, 6.12_
  - [x] 16.4 Write unit tests for render-engine core
    - `computeCompositeSize` depends only on frame size and scale, unaffected by container resize or devicePixelRatio (3.6, 13.11, 6.5); context-loss/restore transitions stop then resume GL calls without losing CPU-side descriptions
    - _Requirements: 3.6, 6.5, 6.8, 13.11, 17.16_

- [x] 17. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 18. Implement effect visuals
  - [x] 18.1 Implement Ghost rendering
    - Face mesh `BufferGeometry` built once from `FACE_LANDMARKS_TESSELATION` (wireframe + reconstructed triangle index), spectral `ShaderMaterial` with `uTransition`, aura ribbons scaled by quality tier and Reduced_Motion, `Ghost_Fallback_Grade` full-screen quad, fade in/out on face Tracking_Loss
    - _Requirements: 8.2, 8.3, 8.7, 8.8, 8.10, 8.11, 8.12, 19.1, 19.4, 19.6, 19.7_
  - [x] 18.2 Implement Fireball rendering
    - Billboarded flame-core shader, preallocated embers `Points` buffer, projectile-trail ring buffer, Landmark_Anchor/Fallback_Anchor selection with `Anchor_Transition` (bounded per-frame displacement), release/flight animation
    - _Requirements: 9.3, 9.18, 9.19, 9.20, 9.21, 19.2, 19.6_
  - [x] 18.3 Implement Shield rendering
    - Procedural hex-cell `ShaderMaterial` with fresnel rim, `uActivation` dissolve for raise/lower, Landmark_Anchor/Fallback_Anchor with `Anchor_Transition`
    - _Requirements: 10.3, 10.11, 10.12, 10.13, 19.3, 19.6_
  - [x] 18.4 Write unit tests for effect visuals
    - Anchor-transition displacement never exceeds the per-frame cap on a source switch; `Ghost_Fallback_Grade` renders no face-anchored geometry at a stale position; ember/trail buffer size stays constant across quality-tier changes (only active-slot count changes)
    - _Requirements: 6.4, 8.11, 9.20, 10.13, 19.8_

- [x] 19. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 20. Wire the Playground orchestrator
  - [x] 20.1 Implement the single `requestAnimationFrame` loop and visibility fan-out
    - `Playground.svelte` owns the only rAF registration and the single `visibilitychange` listener; pauses/resumes Tracking_Engine and Render_Engine only (never Camera_Controller); Paused_State vs Stopped_State shown with distinct wording
    - _Requirements: 6.6, 6.7, 6.14, 6.15, 6.16_
  - [x] 20.2 Implement Timing_Baseline reset on resume
    - Reset frame-delta clock, FPS windows, effect animation/particle deltas, gesture hold timers, Quality_Controller windows on resume; no gesture-start or quality-stage change attributable to paused time
    - _Requirements: 6.11, 6.13_
  - [x] 20.3 Implement effect selection and model retention
    - Effect picker; exactly one Active_Effect; switching resets the previous effect to neutral and clears its visuals before activating the new one; releases only models the new effect does not need; shared hand model stays loaded across Ghost↔Spell
    - _Requirements: 4.3, 7.1, 7.2, 7.3, 7.5, 15.2_
  - [x] 20.4 Wire `dispose()` across every engine on stop/unmount/`beforeunload`
    - Cancel frames/timers, remove listeners, stop tracks, close MediaPipe tasks, dispose GPU objects; restart after stop reaches `active` with no reload and all effect state neutral
    - _Requirements: 2.8, 15.1, 15.3, 15.4, 15.5, 15.7, 15.8_
  - [x] 20.5 Write unit tests for orchestrator wiring
    - Simulated large `deltaMs` after resume produces no spurious gesture-start or quality-tier change (6.11-6.13); Ghost→Spell keeps the hand model loaded without reload and releases the face model; switch away from Spell releases the hand model only when the new effect does not need it (4.3, 7.3, 15.2)
    - _Requirements: 4.3, 6.11, 6.12, 6.13, 7.3, 15.2, 17.15, 17.19_

- [x] 21. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 22. Implement fallback controls and gesture hints
  - [x] 22.1 Implement `FallbackControls`
    - One control per gesture-driven action (Ghost toggle, return-to-neutral, Fireball summon/charge/release/cancel, Shield toggle), all submitting through the same `reduce` entry point as gestures; 44×44 CSS px touch target; disabled with a stated reason when camera is not active or the action is invalid for the current state
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7_
  - [x] 22.2 Implement `GestureHint`
    - Lists each gesture and its Fallback_Control for the Active_Effect
    - _Requirements: 7.4_
  - [x] 22.3 Write tests for fallback controls
    - Controls disable/enable correctly per camera state and current effect state; keyboard/pointer/touch operability; fallback actions still work when tracking models are unavailable
    - _Requirements: 11.3, 11.4, 11.5, 11.6, 17.14_

- [x] 23. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 24. Implement diagnostics panel
  - [x] 24.1 Implement rolling-window measurement collection
    - FPS, per-model tracking rate/inference time, dropped frames, camera resolution, delegate, Quality_Tier, collected continuously regardless of panel visibility, over a ≥1s window
    - _Requirements: 12.1, 12.2, 12.4, 12.7_
  - [x] 24.2 Implement `DiagnosticsPanel` UI
    - Default-hidden toggle; throttled publish ≤4 Hz; "not measured" instead of placeholder numbers
    - _Requirements: 12.3, 12.6, 12.8_
  - [x] 24.3 Implement JSON export
    - `DiagnosticsExport` shape: measurements, user agent, quality-tier history, saved as a local file
    - _Requirements: 12.5_
  - [x] 24.4 Write unit tests for diagnostics
    - Unmeasured values render "not measured"; publish rate never exceeds 4 Hz; export JSON matches the documented shape
    - _Requirements: 12.3, 12.5, 12.6, 12.8_

- [x] 25. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 26. Implement responsive and accessible UI
  - [x] 26.1 Implement responsive layout and design tokens
    - Side-by-side ≥1024px, stacked below that with full Preview visible without scrolling in portrait; dark theme with restrained supernatural accent tokens
    - _Requirements: 14.1, 14.2, 14.3_
  - [x] 26.2 Wire Reduced_Motion and live-region announcements
    - Disable decorative UI animation and reduce effect motion under `prefers-reduced-motion`; live region announces camera/error/tracking-state changes
    - _Requirements: 14.6, 14.8_
  - [x] 26.3 Implement focus indicators, accessible names and contrast
    - Visible focus rings, accessible names on every control, keyboard-operable effect picker, 4.5:1 text / 3:1 non-text contrast tokens; layout adapts to orientation/viewport change without restarting the camera
    - _Requirements: 7.6, 14.7, 14.9, 14.10, 14.11_
  - [x] 26.4 Write tests for responsive/accessible UI
    - Accessible-name assertions per control; live-region text updates on simulated state changes; Reduced_Motion flag toggles the reduced-motion code path
    - _Requirements: 7.6, 14.6, 14.7, 14.8_

- [x] 27. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 28. Implement remaining error-handling and disposal paths
  - [x] 28.1 Wire remaining error states from the design's Error Handling table
    - Named model-load error with retry (Fallback_Controls stay usable); "WebGL not supported" message; unhandled tracking/render-loop error stops the loop, shows an explicit error state, keeps unaffected Fallback_Controls usable
    - _Requirements: 4.9, 6.10, 15.4_
  - [x] 28.2 Write unit tests for the remaining error/disposal paths
    - Model-load failure surfaces the named error and leaves Fallback_Controls operable; simulated unhandled loop error stops the loop without crashing unrelated controls; after camera stop, no active track, animation frame or MediaPipe task instance remains
    - _Requirements: 4.9, 15.3, 15.4_

- [x] 29. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 30. Implement worker compatibility spike harness
  - [x] 30.1 Implement the spike module
    - Evaluate module vs. classic worker, WASM loading and the GPU delegate inside a worker; feature-detected, kept out of the production bundle unless a recorded decision adopts it
    - _Requirements: 15.6, 16.1, 16.5_
  - [x] 30.2 Create the spike decision record template
    - Document structure for device/browser version, main-thread vs. worker measurements, and the decision field; left stating "not run" with no measurements until a real run is recorded
    - _Requirements: 16.2, 16.3, 16.4_

- [x] 31. Implement Playwright end-to-end tests
  - [x] 31.1 Set up Playwright with Chromium fake media device flags
    - Test harness/fixtures for fake camera devices, labelled as fakes
    - _Requirements: 17.4, 17.8_
  - [x] 31.2 Write e2e tests for camera permission and stop
    - Permission grant, permission denial, camera stop with every track verified released
    - _Requirements: 17.4_
  - [x] 31.3 Write e2e tests for effect switching and fallback controls
    - Effect switching, every Fallback_Control, and Fallback_Controls operating with gestures/tracking unavailable
    - _Requirements: 17.4, 17.14_
  - [x] 31.4 Write e2e test for stop/leave during a pending permission request
    - Stops or leaves the playground view while the request is pending and verifies no track stays live, where the fake-device flags allow it
    - _Requirements: 17.11_

- [x] 32. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 33. Write documentation and manual-verification templates
  - [x] 33.1 Finalize setup/command documentation
    - Confirm install, `pnpm dev`, `pnpm test`, `pnpm typecheck`, and e2e commands in the README are accurate for the completed app
    - _Requirements: 1.6, 17.6, 17.7_
  - [x] 33.2 Create the manual verification procedure and results record template
    - Desktop Chrome / Android Chrome procedure covering permission denied, no hand/face in frame, camera stop, effect switching, each Fallback_Control, gesture tuning, backgrounding the tab; results table with device/browser/date/check/pass-fail columns, all rows "not verified"; Visual_Quality_Checklist template for Ghost/Fireball/Shield across Quality_Tiers and Reduced_Motion, all rows "not verified"; iOS Safari rows labelled best-effort
    - _Requirements: 18.1, 18.2, 18.3, 18.4, 18.5, 18.6, 18.8, 18.9, 18.10_
  - [x] 33.3 Add the HTTPS-tunnel mobile-testing note and honesty constraints
    - Document reaching the dev server from a phone via an HTTPS tunnel to the web dev server only, with allowed hosts restricted; a note that no feature is documented as working until a recorded real-run result exists
    - _Requirements: 18.3, 18.7_

- [x] 34. Close remaining M1 UI requirement gaps
  - [x] 34.1 Show the device-struggling notice
    - Surface the Quality_Controller's existing lowest-tier-and-still-below-threshold flag through the orchestrator snapshot to a visible, accessible notice in the Playground (polite live-region announcement, dismissible or auto-clearing when the condition ends); no change to the controller's pure logic
    - _Requirements: 13.6_
  - [x] 34.2 Add the manual quality selector with return to automatic mode
    - Accessible control (e.g. in the Diagnostics panel) listing every `QUALITY_TIERS` entry plus "Automatic"; selecting a tier calls the controller's existing manual-override mode and holds it; selecting Automatic resumes automatic changes; the camera and gesture state continue without interruption; reflected in diagnostics and the export's tier history
    - _Requirements: 13.7, 13.5_
  - [x] 34.3 Show a visible recovery status during WebGL context loss
    - While the Render_Engine waits for context restore, show an explicit rendering-error status that says recovery is in progress (visible and announced); clear it on restore; on restore timeout keep the existing "Rendering failed" error path, and add the retry control Requirement 6.8 requires if that path has none
    - _Requirements: 6.8_
  - [x] 34.4 Write focused regression tests for 34.1–34.3
    - Unit/component tests: notice appears only at the lowest tier while below threshold and clears when the condition ends; manual tier holds against measurements that would otherwise change tier, and Automatic resumes changes; context-loss shows recovering status then clears on restore, or falls through to the error with its retry control on timeout; accessible names on the new controls. Add a Playwright check for the quality selector if it is stable under the fake camera with /models/** blocked
    - _Requirements: 6.8, 13.6, 13.7_

- [x] 35. Final checkpoint - Ensure all tests pass
  - Run `pnpm typecheck`, `pnpm test`, `pnpm test:e2e` and `pnpm build`; ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional test tasks and can be skipped for a faster path through the plan; core implementation tasks are never marked optional.
- Property tests are scoped to exactly the three areas in the design's Correctness Properties section (Fireball invariant, gesture hysteresis, Quality_Controller stability); all other behavior is covered by Vitest unit/integration tests and Playwright e2e tests.
- Manual, real-device verification (Requirement 18) and the worker-spike measurement run (Requirement 16) are not coding tasks; this plan only creates the templates/harness. Recording actual results happens outside this task list, on real devices, and no document claims a measurement until that happens.
- Checkpoints ensure incremental validation; ask the user before proceeding past a checkpoint if something looks wrong.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["1.3", "1.4"] },
    { "id": 3, "tasks": ["2"] },
    { "id": 4, "tasks": ["3.1"] },
    { "id": 5, "tasks": ["3.2"] },
    { "id": 6, "tasks": ["4.1", "6.1", "14.1", "16.1", "12.1", "12.3", "12.4"] },
    { "id": 7, "tasks": ["4.2", "6.2", "14.2", "14.3", "16.2", "12.2", "12.5"] },
    { "id": 8, "tasks": ["4.3", "6.3", "16.3"] },
    { "id": 9, "tasks": ["4.4", "6.4", "16.4"] },
    { "id": 10, "tasks": ["6.5"] },
    { "id": 11, "tasks": ["5", "13", "15", "17"] },
    { "id": 12, "tasks": ["8.1", "10.1", "18.1", "18.2", "18.3"] },
    { "id": 13, "tasks": ["8.2", "10.2", "18.4"] },
    { "id": 14, "tasks": ["10.3"] },
    { "id": 15, "tasks": ["10.4"] },
    { "id": 16, "tasks": ["7", "9", "11", "19"] },
    { "id": 17, "tasks": ["20.1"] },
    { "id": 18, "tasks": ["20.2", "20.3"] },
    { "id": 19, "tasks": ["20.4"] },
    { "id": 20, "tasks": ["20.5"] },
    { "id": 21, "tasks": ["21"] },
    { "id": 22, "tasks": ["22.1", "24.1", "26.1"] },
    { "id": 23, "tasks": ["22.2", "24.2", "26.2"] },
    { "id": 24, "tasks": ["24.3", "26.3"] },
    { "id": 25, "tasks": ["22.3", "24.4", "26.4"] },
    { "id": 26, "tasks": ["23", "25", "27"] },
    { "id": 27, "tasks": ["28.1"] },
    { "id": 28, "tasks": ["28.2"] },
    { "id": 29, "tasks": ["29"] },
    { "id": 30, "tasks": ["30.1", "31.1"] },
    { "id": 31, "tasks": ["30.2", "31.2", "31.3", "31.4"] },
    { "id": 32, "tasks": ["32"] },
    { "id": 33, "tasks": ["33.1", "33.2", "33.3"] },
    { "id": 34, "tasks": ["34.1", "34.2", "34.3"] },
    { "id": 35, "tasks": ["34.4"] },
    { "id": 36, "tasks": ["35"] }
  ]
}
```
