# Design Document

## Overview

M1 delivers `apps/web`, a single-page Svelte 5 + Vite application (no SvelteKit) that turns the local webcam into an interaction surface. A guest starts the camera, picks one Active_Effect (Ghost or Spell), and drives it with gestures or Fallback_Controls. All tracking (MediaPipe Tasks Vision) and rendering (Three.js + GLSL) run on-device; nothing is transmitted. The Composite_Canvas is built unmirrored so a later milestone can call `captureStream()` on it; only the on-screen Preview is mirrored.

The design follows `structure.md`: framework-independent logic lives in `engines/` (`tracking/`, `gestures/`, `render/`), UI lives in `features/` and `shared/`, and `engines/` never imports Svelte. State machines (Fireball, Ghost, Shield, Quality_Controller) are pure functions driven by a single Action_Reducer per effect so gestures and Fallback_Controls share one code path (Requirement 11.7).

Everything is M1-only: a pathname-based view switch (landing vs. playground), no auth, no network, no `apps/api`, no `packages/shared`.

### Verified MediaPipe Tasks Vision contract

The `@mediapipe/tasks-vision` Web API shapes below were confirmed against the official Google AI Edge documentation and source, not assumed from memory:

- `FilesetResolver.forVisionTasks(wasmPath)` resolves the Wasm fileset; `HandLandmarker.createFromOptions(vision, options)` and `FaceLandmarker.createFromOptions(vision, options)` are the async constructors. Options include `baseOptions: { modelAssetPath, delegate: "GPU" | "CPU" }` and `runningMode: "VIDEO"` for a live camera paired with `requestAnimationFrame` ([Hand Landmarker Web guide](https://developers.google.com/edge/mediapipe/solutions/vision/hand_landmarker/web_js), [Face Landmarker Web guide](https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker/web_js)).
- `HandLandmarker` options: `numHands` (default 1, set to 2 for M1), `minHandDetectionConfidence`, `minHandPresenceConfidence` (re-triggers palm detection below threshold in VIDEO mode), `minTrackingConfidence` (bounding-box IoU threshold between consecutive frames, VIDEO/LIVE_STREAM only). **MediaPipe exposes no persistent per-hand tracking identity and no per-hand "tracking confidence" score usable for ranking hands** — `minTrackingConfidence` is an internal re-detection trigger, not a per-result field.
- `detectForVideo(videoFrame, timestamp, imageProcessingOptions?)` is synchronous and returns the result directly (not a Promise) for both `HandLandmarker` and `FaceLandmarker`; it must only be called in `VIDEO` running mode.
- `HandLandmarkerResult` fields: `landmarks: NormalizedLandmark[][]` (21 points per hand), `worldLandmarks: Landmark[][]` (21 points per hand, meters, origin at hand center), `handedness: Category[][]` where each `Category` has `score`, `categoryName` (`"Left" | "Right"`), `index`. **Handedness is classified from the image's perspective as given to the model; because the Playground feeds the unmirrored camera frame, handedness labels are already correct for that unmirrored frame and must not be flipped again for tracking logic** (only the on-screen Preview is mirrored, via CSS, per Requirement 3).
- `FaceLandmarkerResult.faceLandmarks: NormalizedLandmark[][]` is 478 3D points per face. `FaceLandmarker.FACE_LANDMARKS_TESSELATION` (plus `FACE_LANDMARKS_RIGHT_EYE`, `FACE_LANDMARKS_LEFT_EYE`, `FACE_LANDMARKS_FACE_OVAL`) are static `Connection[]` arrays of index pairs exported by the library, used as the face mesh topology instead of authoring one by hand. `FaceLandmarker` options include `numFaces`, `outputFaceBlendshapes`, `outputFacialTransformationMatrixes` (M1 does not need blendshapes or transformation matrixes; Ghost derives head pose from raw landmarks, see Render_Engine below).
- Both task classes extend a `TaskRunner` base class whose `close(): void` method ("Closes and cleans up the resources held by this task") is the disposal API — confirmed from the `@mediapipe/tasks-vision` [source](https://github.com/google/mediapipe/blob/master/mediapipe/tasks/web/core/task_runner.ts). `TrackingEngine.dispose()` calls `close()` on every live task instance.

These facts drive the multi-hand tracking, hand-identity and rendering corrections below.

## Architecture

```mermaid
flowchart TB
    subgraph UI["features/ (Svelte, reactive state)"]
        Landing[Landing view]
        Playground[Playground view]
        Picker[Effect picker]
        Controls[Fallback controls]
        Diag[Diagnostics panel]
    end

    subgraph Engines["engines/ (framework-independent, no Svelte)"]
        Camera[Camera_Controller]
        Tracking[Tracking_Engine]
        Gesture[Gesture_Engine]
        Render[Render_Engine]
        Quality[Quality_Controller]
        Reducers[Action_Reducers: Fireball, Ghost, Shield]
    end

    Camera -->|MediaStream frames| Tracking
    Tracking -->|smoothed per-hand + face landmarks| Gesture
    Gesture -->|per-hand gesture-start / gesture-end events| Reducers
    Reducers -->|read-only lockedHandId / sequenceKind snapshot| Gesture
    Controls -->|fallback actions| Reducers
    Reducers -->|state| Render
    Tracking -->|landmarks| Render
    Camera -->|video frame| Render
    Render -->|Composite_Canvas| Playground
    Quality -->|tier| Tracking
    Quality -->|Render_Scale, Effect quality| Render
    Diag -->|reads measurements from| Camera & Tracking & Render & Quality

    Playground --> Picker
    Playground --> Controls
    Playground --> Diag
```

### Runtime loop ownership

There is exactly **one** `requestAnimationFrame` registration in the whole application, owned by `features/playground/Playground.svelte` (the orchestrator). No engine module calls `requestAnimationFrame` itself. `Render_Engine.render(frameState, deltaMs)` is a plain synchronous method invoked once per tick by the orchestrator; it never schedules its own frame. This resolves the earlier design, which stated the loop was "owned by the Render_Engine" while also describing a single shared loop — that was a contradiction; the orchestrator is now the single, explicit owner, matching the pause/resume and visibility contracts in Requirement 6.

Each orchestrator tick does, in order:

1. **Read the frame.** Check `video.currentTime` and `video.readyState >= HAVE_CURRENT_DATA` against the last-seen values. If unchanged, there is no new camera frame; tracking is skipped for this tick but rendering still runs (Requirement 4.6, using `video.currentTime` as the "new frame" signal since `requestVideoFrameCallback` is not required for M1).
2. **Decide which models are due.** The orchestrator keeps a last-run timestamp per model (`lastFaceInferenceAt`, `lastHandInferenceAt`) and a target interval derived from the current Quality_Tier's cadence (Requirement 4.5, 13.1). A model is due when `now - lastRunAt >= 1000 / cadenceHz`.
3. **Run inference within budget, never concurrently.** `detectForVideo` is synchronous and blocks the main thread, so the orchestrator measures each call's wall-clock duration and feeds it to the Diagnostics_Panel (Requirement 12.1). Only one model's `detectForVideo` runs per tick at a time (no overlapping calls — the API is synchronous so true concurrency is impossible, but the orchestrator still gates on a per-model `inFlight` flag in case a future change makes a model's wrapper async). If both face and hand are due in the same tick:
   - Hand runs first (Spell is the gesture-interaction-critical effect; Ghost's toggle is a single held pose with a longer hold duration and tolerates one tick of extra latency).
   - After hand inference returns, the orchestrator checks elapsed time against a per-tick inference budget (`FRAME_INFERENCE_BUDGET_MS`, PROVISIONAL, see Data Models). If the budget is already exceeded, face inference is skipped for this tick and remains due on the next tick (its `lastRunAt` is not updated), so it runs as soon as budget allows. This keeps a single tick from running both models when that would blow the frame budget, without starving either model indefinitely (Requirement 4.5/4.6 and the loop-budget constraint of this task).
   - Only the Active_Effect's required models are ever due (Ghost: face + hand for Victory_Gesture; Spell: hand only), so in practice at most one model runs per tick for Spell, and both only compete for Ghost.
   - **Starvation bound.** Running hand first means a slow hand inference (two hands cost more than one) could repeatedly exhaust the budget before face ever runs. The orchestrator tracks a per-model `consecutiveSkips` counter, incremented each tick that model was due but was skipped for budget reasons, and reset to `0` the tick it actually runs. If a model's `consecutiveSkips` reaches `RENDER.MAX_CONSECUTIVE_MODEL_SKIPS` (named constant, PROVISIONAL, see Data Models), that model is forced to run on its next due tick regardless of the per-tick budget check — it pre-empts the other model, which is skipped instead (and accumulates its own `consecutiveSkips`, subject to the same cap). Because the cap applies symmetrically to both models, neither can be starved for more than `MAX_CONSECUTIVE_MODEL_SKIPS` consecutive due-ticks of itself; combined with each model's own cadence interval (Requirement 4.5), this bounds the worst-case extra latency for a due-but-skipped model to `MAX_CONSECUTIVE_MODEL_SKIPS * (1000 / cadenceHz)` on top of its normal cadence, rather than an unbounded wait.
4. **Timestamps passed to `detectForVideo` must be strictly increasing** within a single `HandLandmarker`/`FaceLandmarker` instance (the underlying graph rejects non-increasing timestamps). The orchestrator uses a single monotonic `performance.now()`-derived clock per task instance and guards against two calls in the same tick ever using an equal timestamp (the second call, if any, uses `getSyntheticTimestamp`-style `lastTimestamp + 1`-style bump kept in the orchestrator, not inside `Tracking_Engine`, so `Tracking_Engine.processFrame` stays a pure wrapper over `detectForVideo`).
5. **Not-due models publish their last smoothed result unchanged.** `Tracking_Engine.getLatestHands()`/`getLatestFace()` always return the most recent smoothed landmarks for each model, timestamped with when they were actually produced; they do not fabricate motion for a model that did not run this tick, and Gesture_Engine's hold-duration math uses the landmark's own timestamp rather than "now" so a stale-but-reused result never falsely advances a hysteresis timer (Requirement 5.10).
6. **Gesture_Engine** converts the latest per-hand and face observations into actions for the Active_Effect's Action_Reducer (data flow detailed below).
7. **Quality_Controller** reads rolling-window measurements and may change tier (Requirement 13.2/13.3).
8. **Render_Engine.render(frameState, deltaMs)** draws the camera frame + Active_Effect visuals into the Composite_Canvas at the current Render_Scale; `deltaMs` is clamped by the orchestrator before being passed in (Requirement 6.12).
9. **Diagnostics_Panel** is updated at a throttled rate (Requirement 12.8), independent of the render tick.

All loop state (video frame reference, landmarks, particle buffers, FSM state, Timing_Baseline) lives in plain module-level objects/classes in `engines/`, not in Svelte stores (Requirement 4.12, 6.2). Svelte state is updated only for UI-meaningful facts: camera state, Active_Effect id, tracking tracked/lost, Quality_Tier name, and throttled diagnostics numbers.

### Lifecycle interfaces

Every engine that owns a disposable resource exposes the same lifecycle shape, so the orchestrator can treat them uniformly:

```ts
interface Lifecycle {
  init(...args: unknown[]): Promise<void> | void; // acquire resources, no-op if already initialized
  start(): void;       // begin producing output (camera: begin tracks already active; render: no-op, rAF is external)
  pause(): void;       // stop doing work, keep resources warm (camera stays live; tracking/render stop ticking)
  resume(): void;      // resume work, reset any internal clocks/windows it owns
  stop(): void;        // user-visible stop (camera: stop all tracks); distinct from pause
  dispose(): void;     // release every resource unconditionally; safe to call from any state
}
```

- **Camera_Controller**: `init` is a no-op (nothing to acquire until `start()`); `start()` performs the guarded `getUserMedia` call; `pause()`/`resume()` are no-ops per Requirement 6.6 (camera tracks stay live through a tab-hide pause); `stop()` stops every track, invalidates the current Request_Token (Requirement 2.15), clears the stream reference and the managed `<video>` element's `srcObject`, and reports `"stopped"` — a state from which `start()` works again immediately, with no page reload (Requirement 15.5); `dispose()` is `stop()` plus listener teardown, safe to call while a request is pending.
- **Tracking_Engine**: `init()` is `setActiveModels([])` (no model loaded yet); `pause()` stops calling `detectForVideo` but keeps loaded task instances (so resume is instant, no re-fetch of Model_Assets); `resume()` resets its own cadence timers' `lastRunAt` to "due now"; `stop()` is not meaningful on its own (Tracking_Engine has no camera dependency to stop) and is a no-op that pauses; `dispose()` calls `close()` on every loaded task instance (Requirement 4.11) and is Request_Token-guarded against in-flight `createFromOptions` calls (Requirement 4.13).
- **Render_Engine**: `init(canvas)` creates the `WebGLRenderer`, scene, and per-effect materials/geometries once; `start()`/`resume()` are no-ops (the orchestrator drives ticks, not Render_Engine); `pause()` is also a no-op for GPU state (nothing to tear down — the orchestrator simply stops calling `render()`); `dispose()` disposes every GPU object and the renderer (Requirement 6.9), and handles `webglcontextlost`/`webglcontextrestored` by entering an error state and, on restore, recreating GPU objects from the same already-held geometry/material descriptions (Requirement 6.8).
- **Orchestrator** (`Playground.svelte`): `init()` wires the engines per the Architecture diagram; `start()` starts the camera and begins the rAF loop once the camera reaches `"active"`; `pause()`/`resume()` are invoked by the single `visibilitychange` listener and fan out to Tracking_Engine and Render_Engine only (never to Camera_Controller, Requirement 6.6); `stop()` stops the camera, cancels the rAF handle, closes every MediaPipe task instance via `Tracking_Engine.setActiveModels([])` (Requirement 15.3), and resets every effect reducer to neutral (Requirement 15.5); `dispose()` is called on `beforeunload`/component destroy and calls `dispose()` on every engine.

This table closes the gaps the review identified: stale-async-init is handled by the Request_Token pattern below in every `init`/`start` that is async; effect-change model release/reuse is `Tracking_Engine.setActiveModels`; delegate fallback is surfaced via `getDelegate()`; context loss/restore is explicit in Render_Engine's `pause`/`dispose`-adjacent handling above.

### Visibility and lifecycle

A single `visibilitychange` listener, owned by the Playground feature, calls `pause()`/`resume()` on the Render_Engine and Tracking_Engine (Requirement 6.6) and resets every Timing_Baseline on resume (Requirement 6.11). The Camera_Controller is untouched by visibility changes; it is only stopped by explicit user action or page unload (Requirement 6.15, 2.7, 2.8).

### Request_Token pattern

Camera start, MediaPipe task/WASM creation, and any other async initialization accept a `Request_Token` (a monotonically increasing integer held per resource type). Each async call captures the token value at call time; on resolution/rejection it compares against the current token. If stale, the result is discarded and any acquired resource (stream, task instance) is released immediately without being registered (Requirements 2.12-2.15, 4.13-4.14, 15.7-15.8). This is implemented once as a small generic helper (`withRequestToken`) in `engines/shared/` and reused by Camera_Controller and Tracking_Engine — not duplicated per caller.

### Hand identity and candidate selection

MediaPipe's `HandLandmarkerResult` gives, per `detectForVideo` call, an unordered-ish array of `landmarks`/`worldLandmarks`/`handedness`, with no persistent id and no per-hand tracking-confidence score (confirmed above). The Playground needs a stable `TrackedHandId` across frames for Locked_Hand (Requirement 5.14-5.17) and per-hand smoothing/hysteresis state. This identity is computed entirely in application code, inside `Tracking_Engine`, immediately after each `detectForVideo(video, timestampMs)` call and before landmarks are published:

1. For each raw hand in the new result, compute its palm-centre (mean of wrist + middle-finger MCP landmarks, in normalized unmirrored space) and its `handedness[i][0].categoryName`/`score`.
2. Match each new observation against the set of currently-tracked hands (those not yet expired) by nearest palm-centre distance, but only within a maximum displacement that scales with elapsed time since that tracked hand's last update (`MAX_HAND_DISPLACEMENT_PER_MS`, PROVISIONAL) — a candidate farther than this is not eligible, regardless of distance ranking.
3. Among eligible candidates for a given tracked hand, break ties by matching `handedness.categoryName` (same label preferred) and smaller `|score_new - score_tracked|` as a secondary penalty — handedness/score is a tie-break only, never the primary match signal, because it is a per-frame classification, not an identity.
4. Assignment is resolved deterministically: process tracked hands in ascending `TrackedHandId` order, greedily assigning each the best remaining eligible observation; an observation already claimed by an earlier (lower-id) tracked hand is unavailable to later ones.
5. Unmatched new observations are assigned a new `TrackedHandId` (next unused integer, monotonically increasing, never reused).
6. A tracked hand with no matching observation in the current result is not immediately dropped: it is marked unmatched-since-`now`. If unmatched continuously for longer than `GESTURE.LOSS_GRACE_MS`, its id expires — its smoothing and hysteresis state is discarded (Requirement 5.7), and if it was the Locked_Hand, the Fireball reducer is notified via a `handLost` action (see State ownership below).

This is the one "application-level identity" component this task requires; it is not a speculative abstraction layered on top of a real MediaPipe id — MediaPipe provides no such id, so this logic is necessary for Locked_Hand (Requirement 5) to mean anything across frames.

**Candidate selection policy** (Requirement 5.8, 5.13 — used only to pick which hand may *start* a new Fireball sequence when no sequence is active and more than one hand is visible; once a sequence is active, the Locked_Hand is used unconditionally per Requirement 5.15-5.16 and no selection policy runs). Ordered, deterministic rules, applied top to bottom until one hand remains:

1. Prefer the hand matching the `TrackedHandId` that was the Locked_Hand most recently (within `GESTURE.LOSS_GRACE_MS`), if any such hand is currently visible — this avoids visibly reassigning a sequence the user just released.
2. Otherwise, prefer the hand with the larger palm area (distance between wrist and middle-finger MCP landmarks, squared, as a cheap proxy for "closer to camera" / "more prominent"), since a larger, closer hand is more likely the user's intentional gesture hand.
3. Otherwise, prefer the hand closer to the frame's horizontal centre (smaller `|x - 0.5|` in normalized unmirrored space).
4. Otherwise (exact tie), prefer the lower `TrackedHandId` (stable, arbitrary but deterministic final tie-break).

`handedness[i][0].score` is deliberately not a ranking criterion on its own: it is confidence in *left-vs-right classification*, not in tracking quality, and using it to rank "which hand to drive gestures with" would conflate the two (per this task's instruction).

### State ownership and data flow (lock and sequence kind)

`lockedHandId` and `sequenceKind` ("none" | "gesture" | "manual") for Fireball are owned **only** by the Fireball `FireballContext` (inside the Fireball Action_Reducer's state) — not duplicated in `GestureState`. Data flows one way per tick:

```
Tracking_Engine            Gesture_Engine                     Fireball reducer (owns lock)
 (per-hand landmarks,  →    step(state, input, now)       →    reduce(context, action)
  handedness, ids)          input includes a read-only          holds lockedHandId,
                             `fireballLock: { lockedHandId,      sequenceKind, FSM state
                             sequenceKind } | null` field
                             copied from the orchestrator's
                             last-read Fireball context          ──┐
                                                                    │ emits FireballAction
                             emits per-hand pose events             │ (gesture/fallback/
                             (gesture-start/-end with handId) ──────┘  handLost/tick)
                             for every visible hand, unfiltered
                                                                     orchestrator reads
                                                                     Fireball events,
                                                                     dispatches next tick's
                                                                     `fireballLock` input
```

Concretely: `GestureEngine.step` takes the current Fireball lock state as a plain read-only input (passed in by the orchestrator, which reads it from the previous tick's reducer output) and uses it only to decide, per Requirement 5.15-5.16 and 10.8-10.9, whether a given hand's pose events should be eligible to reach the reducer as Fireball-relevant at all — but `GestureEngine` itself emits pose-start/-end events for every visible hand's classified pose (so Shield, which is unaffected by the lock, still gets its events); it is the **Fireball reducer**, receiving every hand's `gesture`-typed action, that decides (via its own stored `lockedHandId`) which hand's actions it accepts, consistent with "the GestureEngine receives a read-only input of the current lock/sequence kind ... that the orchestrator/reducer filters." The reducer, not the engine, is authoritative and sole owner of the lock; `GestureEngine`'s `GestureState` therefore no longer contains `lockedHandId` or `sequenceKind` (removed from the shape shown below) — only per-hand pose-hysteresis state remains there.

The reducer's sole ownership also covers converting a sequence from gesture-driven to manual mid-flight: when a valid Fallback_Control action (`charge`/`release`) is accepted while `sequenceKind === "gesture"` and the Fireball is `summoned` or `charging`, the reducer clears `lockedHandId` and sets `sequenceKind := "manual"` in the same transition (see the Fireball transition table below). From that point the sequence is a Manual_Sequence per the glossary definition ("a sequence becomes a Manual_Sequence at the first accepted Fallback_Control action and stays one until it ends") — it is no longer cancellable by hand loss and uses the Fallback_Anchor from then on. The conversion is one-directional: once `sequenceKind` is `"manual"`, no later gesture action can set it back to `"gesture"` or re-populate `lockedHandId`, because the glossary defines a Manual_Sequence as having no Locked_Hand for its remaining lifetime; a gesture-typed action arriving for a `sequenceKind === "manual"` sequence is simply rejected by the guards in the transition table below (the same as any other invalid action for the current state, Requirement 11.9).

## Components and Interfaces

### `engines/camera/cameraController.ts`

```ts
type CameraState = "idle" | "requesting" | "active" | "denied" | "unavailable" | "lost" | "stopped";

interface CameraController {
  readonly state: CameraState; // plain getter, not a Svelte store
  subscribe(listener: (state: CameraState) => void): () => void;
  start(): Promise<void>;   // requests video-only, 480p ideal, no mic
  stop(): void;             // stops all tracks, invalidates Request_Token
  getStream(): MediaStream | null;
  dispose(): void;          // for unmount/navigation
}
```

- Enforces single-flight start (Requirement 2.11) via an internal `pending` flag.
- Emits `lost` when a track's `ended` event fires outside an explicit `stop()` (Requirement 2.9).
- `apps/web/features/playground` subscribes and mirrors `state` into a Svelte store for display only.
- **Clean restart guarantee**: `stop()` always increments the Request_Token (even if no request is currently pending), stops every track of the held `MediaStream`, clears the controller's internal stream reference, and clears the `<video>` element's `srcObject` it manages (not just its `src`) so the next `start()` attaches a genuinely new stream rather than a frozen last frame left over from the old one. `stop()` leaves the controller in the `"stopped"` state, from which calling `start()` again performs a normal guarded `getUserMedia` request with no page reload and no leftover Resource from the previous session (Requirement 15.5). `stop()` does not call `dispose()` on Tracking_Engine or Render_Engine. The Playground's camera stop releases every MediaPipe task instance through `setActiveModels([])` (Requirement 15.3), and a restart creates the Active_Effect's task instances again; the WASM fileset stays cached in the Tracking_Engine and the Render_Engine keeps its GPU objects, so a restart does not recreate GPU objects.

### `engines/tracking/trackingEngine.ts`

```ts
type Delegate = "gpu" | "cpu" | "unknown";

interface TrackingEngine {
  // Loads the models the Active_Effect needs, releases the rest; Request_Token-guarded.
  setActiveModels(models: ("face" | "hand")[]): Promise<void>;
  // Calls detectForVideo for a single due model; no-op if that model is not due this tick
  // or inference for it is already in flight. `model` lets the orchestrator stagger
  // face/hand within its per-tick budget (see Runtime loop ownership).
  processFrame(model: "face" | "hand", videoFrame: HTMLVideoElement, timestampMs: number): void;
  // Always returns the latest available smoothed result per model, with the timestamp it
  // was produced at; does not re-run inference and does not fabricate motion when a model
  // was not due this tick.
  getLatestHands(): { hands: TrackedHandObservation[]; producedAt: number };
  getLatestFace(): { face: FaceLandmarks | null; producedAt: number };
  getDelegate(model: "face" | "hand"): Delegate;
  pause(): void;   // stop inference, keep task instances loaded
  resume(): void;  // mark all models due immediately
  dispose(): void; // close() every loaded task instance
}

// One entry per currently-tracked hand, identity-resolved per "Hand identity and candidate
// selection" above. `landmarks`/`handedness` are the raw MediaPipe fields for that hand;
// `smoothed` is the filtered landmark set actually published to Gesture_Engine/Render_Engine.
interface TrackedHandObservation {
  handId: TrackedHandId;             // application-assigned, stable across frames
  landmarks: NormalizedPoint[];       // 21 points, raw from HandLandmarkerResult.landmarks[i]
  smoothed: NormalizedPoint[];        // 21 points, after per-hand smoothing filter
  handedness: { categoryName: "Left" | "Right"; score: number }; // handedness[i][0]
  lastSeenAt: number;                 // timestamp of the detectForVideo call that produced it
}

type TrackedHandId = number;
```

- Wraps `@mediapipe/tasks-vision` `HandLandmarker` (`numHands: 2`, `minHandDetectionConfidence`, `minHandPresenceConfidence`, `minTrackingConfidence` all named constants, `runningMode: "VIDEO"`) and `FaceLandmarker` (`numFaces: 1`, `runningMode: "VIDEO"`, `outputFaceBlendshapes: false`, `outputFacialTransformationMatrixes: false` — M1 needs neither), both created via `FilesetResolver.forVisionTasks(...)` then `createFromOptions`, loaded from `/models/` (same-origin, Requirement 4.1). `baseOptions.delegate` is requested as `"GPU"`; if creation with the GPU delegate throws, `TrackingEngine` retries once with `"CPU"` and records the resulting delegate per model for `getDelegate()` (Requirement 4.10).
- `detectForVideo(videoFrame, timestampMs)` is synchronous (confirmed above), so `processFrame` runs it directly and returns once results are available — there is no async boundary to race here; staleness only applies to the async `createFromOptions`/`setActiveModels` calls, guarded by Request_Token.
- Runs on the main thread in M1 (Requirement 4.4); the worker path is a separate spike artifact, not wired into this interface.
- Hand-identity resolution (assigning/expiring `TrackedHandId`, matching new `HandLandmarkerResult` entries to tracked hands) happens inside `TrackingEngine`, immediately after each `detectForVideo` hand call, per "Hand identity and candidate selection" above.
- Applies a one-euro-style exponential smoothing filter to landmark positions, with **one independent filter state per `TrackedHandId`** (and one for the single tracked face), before publishing `smoothed` (Requirement 4.8). A hand's filter state is created when its id is first assigned and discarded when its id expires (Requirement 5.7), so a new hand never inherits stale velocity/position history from a different physical hand that happened to reuse low-order ids.
- `setActiveModels` is itself a `withRequestToken`-guarded async operation so a rapid effect switch cannot leave a stale task registered (Requirement 4.13).

### `engines/gestures/gestureEngine.ts`

```ts
type Pose = "openPalm" | "fist" | "victory" | "shieldPose" | "none";

interface GestureEngine {
  // pure function: (previous state, current input, now) -> (new state, emitted events)
  step(state: GestureState, input: GestureInput, now: number): { state: GestureState; events: GestureEvent[] };
}

// Per-hand pose hysteresis only. No lock/sequence ownership here (see State ownership
// and data flow above) — that lives solely in the Fireball reducer's FireballContext.
interface GestureState {
  perHand: Record<TrackedHandId, { poseHold: Record<Pose, { active: boolean; since: number }> }>;
  faceHold: { victory: never } | Record<never, never>; // victory is a hand pose even for Ghost
  lastLossSeenPerHand: Record<TrackedHandId, number | null>;
  faceLossSeenAt: number | null;
}

interface GestureInput {
  hands: TrackedHandObservation[];      // this tick's tracked hands, 0-2, from Tracking_Engine
  face: FaceLandmarks | null;
  activeEffect: "ghost" | "spell" | null;
  // Read-only snapshot of the Fireball reducer's current lock, supplied by the orchestrator
  // from the previous tick's reducer output. Used only to decide which hand's events are
  // eligible to be treated as Fireball-relevant and to apply Shield/Fireball precedence
  // (Requirement 10.8-10.10); never written to by GestureEngine.
  fireballLock: { lockedHandId: TrackedHandId; sequenceKind: "gesture" | "manual" } | null;
}

type GestureEvent =
  | { type: "gesture-start"; pose: Pose; handId: TrackedHandId | "face"; now: number }
  | { type: "gesture-end"; pose: Pose; handId: TrackedHandId | "face"; now: number }
  | { type: "hand-lost"; handId: TrackedHandId; now: number }; // id expired per loss grace
```

- `step` is a pure function of `(state, input, now)` with no internal clock reads, satisfying Requirement 5.11 and enabling deterministic replay (5.12) and the hysteresis property test (5.5/17.2). `now` is always supplied by the orchestrator's single monotonic clock (Requirement 5.10 and the "every time-dependent action carries a timestamp" rule).
- Pose classification and Hysteresis (enter/exit thresholds, min hold, Requirement 5.1-5.7) run **per hand id**, each with its own `poseHold` record, so two visible hands hold independent hysteresis timers; a hand's record is dropped when `GestureState.lastLossSeenPerHand[handId]` exceeds `LOSS_GRACE_MS` (hand-id expiry, driven by Tracking_Engine no longer reporting that id) or when `Tracking_Engine` reports the id expired via a `hand-lost` style signal that `step` folds into one `gesture-end` per active pose for that hand plus a `hand-lost` event (Requirement 5.7).
- `GestureEngine` emits pose-start/-end events for **every visible hand**, unfiltered by the lock — it does not decide who "owns" Fireball. The **candidate selection policy** (Requirement 5.8/5.13, defined in Architecture above — not "highest confidence", which MediaPipe does not expose) is applied only to decide which hand's `openPalm` start is allowed to be forwarded as a Fireball *summon-eligible* action when `input.fireballLock` is `null` (no active sequence); while `input.fireballLock` is non-null, every hand's events are still emitted, but the orchestrator/reducer (not `GestureEngine`) ignores any hand whose id does not match `lockedHandId` for Fireball purposes (Requirement 5.15-5.16) — this is the "orchestrator/reducer filters" data flow from the prompt.
- Shield/Fireball precedence (Requirement 10.7-10.10) is resolved inside `step` before events are emitted: if a hand's landmarks classify as both `shieldPose` and `openPalm` in the same frame, `step` emits only the Fireball-relevant `openPalm` event when Fireball is idle and unlocked, and emits no `shieldPose` event for that hand that frame, guaranteeing at most one transition-triggering event per hand per frame (5.18).

### `engines/effects/fireball.ts`, `ghost.ts`, `shield.ts` — Action_Reducers

```ts
type FireballState = "idle" | "summoned" | "charging" | "released" | "cooldown";
type FireballAction =
  | { type: "gesture"; pose: "openPalm" | "fist"; handId: TrackedHandId; phase: "start" | "end"; now: number }
  | { type: "fallback"; action: "summon" | "charge" | "release" | "cancel"; now: number }
  | { type: "handLost"; handId: TrackedHandId; now: number }
  | { type: "tick"; now: number }; // drives flight-duration and cooldown timers

// FireballContext is the SOLE owner of lockedHandId and sequenceKind (see "State ownership
// and data flow" in Architecture). GestureEngine never stores or mutates these fields.
interface FireballContext {
  state: FireballState;
  lockedHandId: TrackedHandId | null;         // set on gesture-driven summon, cleared on end
  sequenceKind: "none" | "gesture" | "manual"; // "manual" once any Fallback_Control acts
  enteredAt: number;                           // timestamp of last state entry, for timers
}

interface FireballReducer {
  reduce(context: FireballContext, action: FireballAction): { context: FireballContext; accepted: boolean };
}
```

- One reducer function per effect is the single Action_Reducer entry point (Requirement 11.7); both the orchestrator (translating `GestureEvent`s into `FireballAction`s) and the Fallback_Control click handler call the same `reduce`. The orchestrator is responsible for the filtering described in "State ownership and data flow": it only turns a `gesture-start`/`gesture-end` `GestureEvent` into a `gesture` `FireballAction` when `context.lockedHandId` is `null` (any hand, candidate-selection-eligible) or equals that event's `handId` (the Locked_Hand) — events from other hands during an active sequence are dropped before they reach `reduce`, which is how Requirement 5.15-5.16 is enforced without `GestureEngine` knowing about the lock.
- Rejections leave state unchanged and return `accepted: false` (Requirement 11.9) so the UI can show no-op feedback if desired.
- Ghost and Shield reducers follow the same shape with their own smaller state sets (`neutral|transformed`, `lowered|raised`, each tagged `manual` once a Fallback_Control acts, per Requirement 11.12).

```ts
type ShieldState = "lowered" | "raised";
type ShieldAction =
  | { type: "gesture"; pose: "shieldPose"; handId: TrackedHandId; phase: "start" | "end"; now: number }
  | { type: "fallback"; action: "toggle"; now: number }
  | { type: "handLost"; handId: TrackedHandId; now: number };

interface ShieldContext {
  state: ShieldState;
  raisedBy: "gesture" | "manual" | null;      // who raised it; null when lowered
  // Set to the handId whose shieldPose raised the Shield; null for a manual raise or
  // when lowered. The SOLE owner of hand-originated Shield identity (Requirement 10.4-10.9).
  raisedByHandId: TrackedHandId | null;
  enteredAt: number;
}
```

- Shield's context tracks `raisedBy: "gesture" | "manual" | null` so a `shieldPose` end never lowers a manually-raised Shield (Requirement 11.12), and additionally tracks `raisedByHandId: TrackedHandId | null` — the hand whose `shieldPose` raised a gesture-raised Shield. Only that same hand's `shieldPose` end, or that hand's loss beyond the loss grace period, lowers a gesture-raised Shield; a `shieldPose` end or loss event for any other `handId` is rejected (`accepted: false`) and leaves the Shield raised, so one hand's unrelated pose changes never affect a Shield another hand raised. A manually-raised Shield (`raisedBy === "manual"`) has `raisedByHandId === null` for its whole lifetime (manual sequences have no originating hand, mirroring the Fireball Manual_Sequence rule) and is lowered only by a Fallback_Control toggle or by effect deactivation/camera stop (Requirements 10.5, 11.12).

#### Fireball transition table

| State | Event/Action | Guard | Next state | Side effects |
|---|---|---|---|---|
| `idle` | `gesture` openPalm start | not locked by another sequence; hand passes candidate selection if >1 hand visible | `summoned` | `lockedHandId := handId`, `sequenceKind := "gesture"`, `enteredAt := now` |
| `idle` | `fallback` summon | — | `summoned` | `lockedHandId := null`, `sequenceKind := "manual"`, `enteredAt := now` |
| `idle` | anything else | — | `idle` | rejected (`accepted: false`) |
| `summoned` | `gesture` fist start | `handId === lockedHandId` (when `sequenceKind === "gesture"`) | `charging` | `enteredAt := now` |
| `summoned` | `fallback` charge | `sequenceKind === "manual"` | `charging` | `enteredAt := now` |
| `summoned` | `fallback` charge | `sequenceKind === "gesture"` (manual takeover mid-sequence) | `charging` | `lockedHandId := null`, `sequenceKind := "manual"`, `enteredAt := now` — converts the Gesture_Driven_Sequence to a Manual_Sequence per the glossary; irreversible for the rest of this sequence |
| `summoned` | `fallback` cancel | — | `idle` | `lockedHandId := null`, `sequenceKind := "none"` |
| `summoned` | `handLost` matching `lockedHandId` | `sequenceKind === "gesture"` | `idle` | fade-out side effect for Render_Engine; lock cleared (Requirement 9.10, 9.17) |
| `summoned` | `handLost` | `sequenceKind === "manual"` | `summoned` (unchanged) | no effect — a Manual_Sequence has no Locked_Hand to lose (Requirement 9.22) |
| `summoned` | `tick` | `sequenceKind === "manual"` and hand lost | never cancels (Requirement 9.22) | none |
| `charging` | `gesture` openPalm start | `handId === lockedHandId` | `released` | launch toward upper-centre; `enteredAt := now` |
| `charging` | `fallback` release | `sequenceKind === "manual"` | `released` | launch from current (Fallback_Anchor) position |
| `charging` | `fallback` release | `sequenceKind === "gesture"` (manual takeover mid-sequence) | `released` | `lockedHandId := null`, `sequenceKind := "manual"`, launch from the current anchor (which switches to the Fallback_Anchor via the normal Anchor_Transition, Requirement 9.20) |
| `charging` | `fallback` cancel | — | `idle` | lock cleared |
| `charging` | `handLost` matching `lockedHandId` | `sequenceKind === "gesture"` | `idle` | same as `summoned` cancel |
| `charging` | `handLost` | `sequenceKind === "manual"` | `charging` (unchanged) | no effect, same reasoning as `summoned` above |
| `released` | `tick`, flight duration elapsed | — | `cooldown` | stop projectile animation |
| `released` | any gesture/fallback | — | `released` | rejected (Requirement 9.7) |
| `cooldown` | `tick`, cooldown elapsed | — | `idle` | `lockedHandId := null`, `sequenceKind := "none"` |
| `cooldown` | any gesture/fallback | — | `cooldown` | rejected (Requirement 9.7) |

#### Ghost transition table

| State | Event/Action | Guard | Next state | Side effects |
|---|---|---|---|---|
| `neutral` | `gesture` victory start, held `MIN_HOLD_MS` | toggle cooldown elapsed | `transformed` | start animated transition (or instant under Reduced_Motion) |
| `neutral` | `fallback` toggle | toggle cooldown elapsed | `transformed` | same |
| `transformed` | `gesture` victory start, held `MIN_HOLD_MS` | pose ended since last toggle, toggle cooldown elapsed | `neutral` | reverse transition |
| `transformed` | `fallback` toggle | toggle cooldown elapsed | `neutral` | reverse transition |
| `transformed` | `fallback` return-to-neutral | — | `neutral` | immediate, regardless of tracking (Requirement 8.6) |
| `transformed` | `faceLost` beyond loss grace | — | `transformed` (unchanged FSM state) | Render_Engine fades face-anchored parts, shows Ghost_Fallback_Grade (Requirement 8.7/8.10) — this is a render-layer effect, not an FSM transition |
| any | effect deactivated / camera stopped | — | `neutral` | reset (Requirement 8.9) |

#### Shield transition table

| State | Event/Action | Guard | Next state | Side effects |
|---|---|---|---|---|
| `lowered` | `gesture` shieldPose start, held `MIN_HOLD_MS` | Fireball not summoned/charging on this hand (Requirement 10.8); hand not the Locked_Hand while Fireball active | `raised` | `raisedBy := "gesture"`, `raisedByHandId := handId` |
| `lowered` | `fallback` toggle | — | `raised` | `raisedBy := "manual"`, `raisedByHandId := null` |
| `raised`, `raisedBy === "gesture"` | `gesture` shieldPose end, past exit hold | `handId === raisedByHandId` | `lowered` | `raisedBy := null`, `raisedByHandId := null` |
| `raised`, `raisedBy === "gesture"` | `gesture` shieldPose event from a different hand | `handId !== raisedByHandId` | `raised` (unchanged) | rejected — an unrelated hand's pose change never lowers a Shield it did not raise |
| `raised`, `raisedBy === "manual"` | `gesture` shieldPose end | — | `raised` (unchanged) | manually-raised Shield ignores pose end regardless of hand (Requirement 11.12) |
| `raised`, any `raisedBy` | `fallback` toggle | — | `lowered` | `raisedBy := null`, `raisedByHandId := null` |
| `raised`, `raisedBy === "gesture"` | hand lost beyond loss grace | `handId === raisedByHandId` | `lowered` | `raisedBy := null`, `raisedByHandId := null` (Requirement 10.5) |
| `raised`, `raisedBy === "gesture"` | hand lost beyond loss grace | `handId !== raisedByHandId` | `raised` (unchanged) | a different hand's loss does not affect the Shield |
| any | effect deactivated / camera stopped | — | `lowered` | reset, `raisedByHandId := null` (Requirement 10.6) |

### `engines/render/renderEngine.ts`

```ts
interface RenderEngine {
  init(canvas: HTMLCanvasElement): void;          // creates renderer, scene, all GPU resources once
  setRenderScale(scale: number): void;            // from Quality_Controller, resizes canvas + render targets
  setQualityTier(tier: QualityTierName): void;    // adjusts particle counts / shader complexity flags
  // Called once per orchestrator tick. Does not schedule its own frame (see Runtime loop
  // ownership) — the caller owns requestAnimationFrame.
  render(input: RenderInput, deltaMs: number): void;
  pause(): void; resume(): void;                  // GPU-state no-ops; Timing_Baseline reset done by caller
  dispose(): void;                                 // disposes every geometry/material/texture/target + renderer
}

interface RenderInput {
  videoFrame: HTMLVideoElement;        // source for the camera-frame texture upload
  activeEffect: "ghost" | "spell" | null;
  ghost: GhostContext;
  fireball: FireballContext;           // includes lockedHandId, used to pick the anchor hand
  shield: ShieldContext;
  hands: TrackedHandObservation[];     // 0-2 tracked hands, smoothed landmarks, this tick
  face: FaceLandmarks | null;
  qualityTier: QualityTierName;
  reducedMotion: boolean;
}
```

- Owns the Three.js `WebGLRenderer`, scene graph, and per-effect shader materials; geometries/materials/particle buffers are created once in `init` and reused (Requirement 6.4, 19.8). See GPU resource ownership below for exactly which class owns which object.
- Internal canvas resolution = `cameraFrameSize * QUALITY_TIERS[tierIndex].renderScale`, recomputed only when the camera frame size or tier changes (Requirement 3.6, 13.10-13.12); CSS sizing for the Preview container is handled entirely by `features/playground` with `object-fit: contain` (Requirement 3.5).
- Computes Landmark_Anchor vs. Fallback_Anchor per effect — Fireball's anchor hand is `fireball.lockedHandId` when `sequenceKind === "gesture"`, otherwise the Fallback_Anchor (Requirement 9.18-9.19) — and runs the Anchor_Transition tween (Requirement 9.20, 10.13) internally from `RenderInput`.
- Clamps `deltaMs` to `RENDER.MAX_DELTA_MS` before using it for any animation (Requirement 6.12).

#### Coordinate spaces

| Space | Units/origin | Produced/consumed by |
|---|---|---|
| Video pixels | `videoWidth × videoHeight`, top-left origin, unmirrored (as captured) | `Camera_Controller` exposes the `<video>` element; `Tracking_Engine` feeds it directly to `detectForVideo`. |
| Normalized landmark space (unmirrored) | `[0,1] × [0,1]`, top-left origin, same orientation as the video frame (handedness labels are already correct in this space per the verified contract above) | `HandLandmarkerResult.landmarks` / `FaceLandmarkerResult.faceLandmarks`, smoothed by `Tracking_Engine`, consumed by `Render_Engine` and `Gesture_Engine`. |
| Composite canvas space | Pixels, `cameraFrameSize × QUALITY_TIERS[tierIndex].renderScale`, unmirrored, same aspect ratio as the camera frame (Requirement 3.7) | `Render_Engine`'s render target; a normalized point `(x, y)` maps to `(x * canvasWidth, y * canvasHeight)`. |
| Three.js scene units | An orthographic camera sized to match the composite canvas's aspect ratio 1:1 with pixel space (`left=0, right=canvasWidth, top=0, bottom=canvasHeight` or an equivalent normalized-unit camera with the same mapping), so landmark-to-mesh placement is a direct scale, no projection math | Scene graph built in `init`; per-frame placement just scales normalized coordinates into this camera's unit space. |
| CSS/Preview space | Browser layout pixels | `features/playground/Preview.svelte` only: `object-fit: contain` for aspect-correct scaling, `transform: scaleX(-1)` for mirroring (Requirement 3.1, 3.5, 3.8). `Render_Engine` never applies a mirror transform — mirroring is CSS-only, on the Preview element, never inside the Composite_Canvas content. |

#### Camera frame texture

`Render_Engine` uploads the current video frame as a `THREE.VideoTexture` bound once to the `<video>` element in `init` (Three.js re-samples it automatically each time the browser decodes a new frame, with no manual `texImage2D` call needed and no extra per-frame allocation). The texture's `colorSpace` is set to `THREE.SRGBColorSpace` to match the renderer's output color space. The video-background quad is a single reused `PlaneGeometry` sized to the camera aspect ratio, drawn first into the Composite_Canvas, with every Effect layer composited on top in the same scene using standard alpha/additive blending (no separate render target or multi-pass pipeline is needed for M1's two effects).

#### Ghost rendering

- **Face mesh geometry**: a single reused `BufferGeometry` whose index buffer is built once from `FaceLandmarker.FACE_LANDMARKS_TESSELATION` (confirmed above as a static array of `{ start, end }` landmark-index edge pairs, the same connection list `@mediapipe/tasks-vision` and the Python `solutions.face_mesh.FACEMESH_TESSELATION` table both expose for drawing the face mesh wireframe — not hand-authored), and whose position attribute is overwritten in place every tick from the current `faceLandmarks` (478 points, normalized → composite canvas space, same unmirrored space as every other landmark consumer per the coordinate-space table). Two index buffers are derived once from this one edge list and reused for the lifetime of the geometry (topology never changes, only positions do): a `THREE.LineSegments`-compatible edge index for the wireframe aura contribution (used directly, one draw per edge pair), and a triangle index for the solid shaded mesh built by grouping the tesselation's edges into their constituent triangles — every triangle of MediaPipe's fixed 478-point face mesh appears in the edge list as three mutual edges, so the triangle list is a deterministic reconstruction of the real, published face mesh triangulation, not an invented or arbitrary fan pattern.
- **Face-anchored shader material** (`ShaderMaterial`, GLSL): vertex shader passes world position and a fresnel term (view-dependent edge factor) to the fragment shader; fragment shader desaturates and shifts toward a spectral blue-green palette, adds a fresnel-weighted glow at silhouette edges, modulates per-pixel with an animated 3D noise function (classic Perlin/simplex, authored inline, no texture dependency) for a "spectral" shimmer, and brightens the eye region using a small per-vertex mask baked from known tesselation landmark-index ranges for the eyes. A single `uTransition` uniform (0 = neutral, 1 = fully transformed) drives opacity/intensity so the neutral↔transformed animation and the Reduced_Motion "snap to opacity" both reuse the same uniform, just with a tweened vs. stepped driver (Requirement 8.8).
- **Aura layer**: 2-3 reused additive-blended `PlaneGeometry` "ribbons" positioned behind/around the head bounding box (derived from the face landmark bounds each tick), each with the same animated-noise fragment shader at a different scroll offset/scale for a layered, non-repeating look, intensity reduced when `qualityTier !== "high"` (fewer ribbons, cheaper noise) and when `reducedMotion` is set (noise scroll speed near zero, no camera-facing billboarding jitter) — this keeps Ghost recognizable per Requirement 19.6/19.7 rather than disabling it.
- **No-face fallback** (`Ghost_Fallback_Grade`, Requirement 8.10-8.11): a full-frame post-process-style color grade implemented as a second, reused full-screen quad drawn over the video-background quad with a cheap GLSL grade (desaturate + blue-green tint + vignette via a fragment-shader radial falloff), at reduced intensity vs. the face-anchored look; it needs no landmarks, so it is driven purely by `uTransition`/elapsed time and is always available even if the face model never loaded.

#### Fireball rendering

- **Flame core**: a camera-facing billboarded `SphereGeometry` (low-poly, reused) with a `ShaderMaterial` whose fragment shader layers 2-3 octaves of animated simplex noise to fake turbulent flame, colour-ramped from white-hot core to orange/red edge, alpha-blended (additive) so it reads as glowing rather than solid. Uniforms `uSize`, `uIntensity`, `uSwirl` are driven by charge progress (`0` at summon, ramping to `1` at `CHARGE_MAX_MS`) and reset on each new summon.
- **Embers**: a single preallocated `THREE.Points` buffer (fixed max count sized for the `high` quality tier, e.g. 128 points) with per-particle position/velocity/age stored in `Float32Array`s updated in place each tick (no per-frame allocation); dead particles (age > lifetime) are respawned near the flame core rather than removed/re-created, so the buffer size and GPU object never change at runtime — only how many of the preallocated slots are "alive" changes with Quality_Tier (Requirement 19.6, 6.4).
- **Projectile trail**: a small ring buffer of the last N anchor positions (N fixed, e.g. 12) rendered as a reused `THREE.Line`/ribbon geometry whose vertex positions are rewritten from that ring buffer each tick during `released`; the trail fades via per-vertex alpha from a vertex-color attribute rather than recreating geometry.
- **Anchor**: palm-centre `Landmark_Anchor` of the Locked_Hand (Requirement 9.18) or the `FIREBALL.FALLBACK_ANCHOR` constant (Requirement 9.19), blended across `FIREBALL.ANCHOR_TRANSITION_MS` on a source switch (Requirement 9.20); release animates the same core/embers/trail objects along a fixed upward-arcing path toward the frame's upper-centre region over `FIREBALL.FLIGHT_DURATION_MS`.

#### Shield rendering

- **Energy field**: a reused `IcosahedronGeometry` or `SphereGeometry` (a hex/cell look is achieved in the fragment shader, not the mesh topology, to avoid authoring a custom cell mesh) with a `ShaderMaterial` whose fragment shader computes a procedural hexagonal cell pattern (standard axial-coordinate cell function) modulated by animated noise for surface detail, plus a fresnel rim term for edge brightening, alpha-blended translucent.
- **Activation/deactivation**: a single `uActivation` uniform (0 → 1 on raise, 1 → 0 on lower) drives a radial "dissolve" threshold against the same noise function used for surface detail (comparing noise value to a threshold derived from `uActivation` gives a growing/shrinking dissolve edge with no extra geometry or texture).
- **Anchor**: Landmark_Anchor of the Shield hand — `shieldContext.raisedByHandId` when `raisedBy === "gesture"` — or `SHIELD.FALLBACK_ANCHOR` when `raisedBy === "manual"` or that hand's landmarks are unavailable, with the same Anchor_Transition tween as Fireball (Requirement 10.11-10.13).

#### GPU resource ownership

| Resource | Owner | Created | Reallocated on | Disposed |
|---|---|---|---|---|
| `WebGLRenderer`, scene, cameras | `RenderEngine` | `init()` | context restore (recreate) | `dispose()` |
| Video-background `PlaneGeometry` + `VideoTexture` | `RenderEngine` | `init()` | camera frame aspect ratio change (geometry only; texture is bound once) | `dispose()` |
| Ghost face `BufferGeometry` (positions), tesselation index buffer, eye-mask attribute | Ghost render module (owned by `RenderEngine`, instantiated once Ghost is the Active_Effect; index/topology buffers are built once and kept even across an Effect switch away and back, since they depend only on the static tesselation table, not on tracking state) | first Ghost activation | never (topology fixed); positions overwritten per tick | `RenderEngine.dispose()` or Ghost module teardown on final unmount |
| Ghost/Fireball/Shield `ShaderMaterial`s | respective render module | first activation of that effect | quality-tier change may toggle a `#define` branch via `material.needsUpdate`, not recreate the material | `dispose()` |
| Fireball ember `Points` buffer, trail ring buffer | Fireball render module | first Spell activation, sized for `high` tier capacity | quality tier changes only how many preallocated slots are active, never the buffer size | `dispose()` |
| Aura/Shield reused geometries | respective render module | first activation | never | `dispose()` |

On `webglcontextlost`, `RenderEngine` stops calling any GL method until `webglcontextrestored`, then recreates every GPU object listed above from the same already-held CPU-side descriptions (geometry parameters, shader source, current uniform values) — no tracking or FSM state is lost, only GPU objects are rebuilt (Requirement 6.8).

### `engines/quality/qualityController.ts`

```ts
// Five stages; see the Quality stage table below for the full high→low breakdown.
type QualityTierName = "high" | "reducedCadence" | "reducedResolution" | "reducedEffects" | "low";

interface QualityMeasurement { fps: number; now: number; }

interface QualityController {
  // pure function: (state, measurement) -> new state
  step(state: QualityState, measurement: QualityMeasurement): QualityState;
}

interface QualityState {
  tierIndex: number;           // 0 = high
  mode: "auto" | "manual";
  belowSince: number | null;
  aboveSince: number | null;
  lastChangeAt: number | null;
}
```

- Pure function of `(state, measurement)`, so it is unit- and property-testable without a browser (Requirement 13.8).
- `step` enforces the single-stage-per-cooldown rule and the degrade order (tracking cadence → render resolution → effect quality) by mapping `tierIndex` to a fixed `QUALITY_TIERS` table; it never skips a stage.

#### Quality stage table

`tierIndex` is an ordered list of stages, high to low; each successive stage changes exactly one axis relative to the previous one, in the Requirement 13.2 order (tracking cadence, then render resolution, then effect quality), until the lowest stage. The orchestrator reads `faceHz`/`handHz` to decide which model is due (Runtime loop ownership above); `Render_Engine.setRenderScale`/`setQualityTier` apply the rest. All values are PROVISIONAL pending Requirement 18 real-device tuning; none are measurements.

| `tierIndex` | Name | Face cadence | Hand cadence | Render_Scale | Effect quality (embers / aura ribbons / noise octaves) | Axis changed from previous stage |
|---|---|---|---|---|---|---|
| 0 | `high` | 15 Hz | 30 Hz | 1.0 | 128 / 3 / 3 | — (top stage) |
| 1 | `reducedCadence` | 10 Hz | 20 Hz | 1.0 | 128 / 3 / 3 | tracking cadence |
| 2 | `reducedResolution` | 10 Hz | 20 Hz | 0.75 | 128 / 3 / 3 | render resolution |
| 3 | `reducedEffects` | 10 Hz | 20 Hz | 0.75 | 64 / 2 / 2 | effect quality |
| 4 | `low` | 8 Hz | 15 Hz | 0.5 | 24 / 1 / 1 | all three floor further together (lowest stage, Requirement 13.6 notice applies here) |

`QUALITY_TIERS` in code is this same five-row table (`QualityTierName` becomes `"high" | "reducedCadence" | "reducedResolution" | "reducedEffects" | "low"`, superseding the earlier three-name sketch); `Diagnostics_Panel` and the "struggling device" notice (Requirement 13.6) key off `tierIndex === QUALITY_TIERS.length - 1`.

**Manual quality selector (Requirement 13.7).** The Diagnostics_Panel contains a labelled native `<select>` ("Quality") with "Automatic" followed by every `QUALITY_TIERS` entry, using the Diagnostics tier labels. Selecting a tier calls `PlaygroundOrchestrator.setQualitySelection(tier)` → `setQualityManual`; selecting Automatic calls `setQualityAuto`, which resumes automatic changes from the held tier with fresh windows (the cooldown still counts from the last change, manual or automatic). Both go through the same `applyQualityTier` path as an automatic change, so Render_Scale and effect quality update, `diagnosticsCollector.recordQuality` adds a tier/mode history entry (exported in `qualityTierHistory`), and the snapshot publishes `qualityTier` and `qualityMode` together. The camera, tracking models, gesture state and reducer contexts are not touched (Requirement 13.5). The selection survives camera stop and restart.

**Struggling notice in manual mode.** The notice follows the controller's `struggling` flag in both modes, unchanged: it shows only while the lowest tier is active and FPS stays below the degrade threshold for a full degrade window. A manual hold of `low` on a device that still cannot keep up shows it, because its text ("quality is already at the lowest setting") is still true. A manual hold of a higher tier never shows it: the user chose that tier and the controller may not lower it. Every selection restarts the windows, so the notice clears on a selection and needs a fresh full window to return.

### `features/playground` (Svelte)

- `Playground.svelte`: composes Preview, effect picker, Fallback_Controls, Diagnostics_Panel; owns the single `requestAnimationFrame` loop handle and the `visibilitychange` listener; wires engine instances together per the Architecture diagram.
- `Preview.svelte`: `<canvas>` element with CSS `transform: scaleX(-1)` for mirroring and `object-fit: contain` sizing (Requirement 3.1, 3.5, 3.8); it never touches canvas pixels.
- `EffectPicker.svelte`, `FallbackControls.svelte`, `DiagnosticsPanel.svelte`, `GestureHint.svelte`: thin presentational components reading plain Svelte stores updated by the Playground orchestrator at throttled rates.
- `routing`: `main.ts` reads `location.pathname` and mounts `Landing.svelte` or `Playground.svelte` — no router dependency (Requirement 1.9).

## Data Models

These are TypeScript types shared across `engines/`; none are persisted (M1 has no storage beyond the Diagnostics export).

```ts
type NormalizedPoint = { x: number; y: number; z: number }; // unmirrored camera space [0,1]
type TrackedHandId = number;

// Smoothed hand landmarks published to Gesture_Engine/Render_Engine, keyed by the
// application-assigned TrackedHandId (see "Hand identity and candidate selection").
// handedness.score is a classification confidence, NOT a tracking-quality confidence —
// MediaPipe exposes no per-hand tracking confidence usable for ranking hands.
interface HandLandmarks {
  handId: TrackedHandId;
  points: NormalizedPoint[];  // 21 points, smoothed
  handedness: { categoryName: "Left" | "Right"; score: number };
  timestamp: number;          // monotonic ms, when the underlying detectForVideo call ran
}

interface FaceLandmarks {
  points: NormalizedPoint[]; // 478 points, smoothed
  timestamp: number;
}

// Named constants (provisional values marked PROVISIONAL — require Requirement 18 real-device tuning)
const TRACKING = {
  NUM_HANDS: 2,                        // HandLandmarkerOptions.numHands
  MIN_HAND_DETECTION_CONFIDENCE: 0.5,  // PROVISIONAL, HandLandmarkerOptions.minHandDetectionConfidence
  MIN_HAND_PRESENCE_CONFIDENCE: 0.5,   // PROVISIONAL, HandLandmarkerOptions.minHandPresenceConfidence
  MIN_TRACKING_CONFIDENCE: 0.5,        // PROVISIONAL, HandLandmarkerOptions.minTrackingConfidence
  NUM_FACES: 1,                        // FaceLandmarkerOptions.numFaces
} as const;

const GESTURE = {
  ENTER_THRESHOLD: { openPalm: 0.6, fist: 0.6, victory: 0.6, shieldPose: 0.6 }, // PROVISIONAL
  EXIT_THRESHOLD:  { openPalm: 0.4, fist: 0.4, victory: 0.4, shieldPose: 0.4 }, // PROVISIONAL
  MIN_HOLD_MS: 180,          // PROVISIONAL
  EXIT_HOLD_MS: 120,         // PROVISIONAL
  LOSS_GRACE_MS: 400,        // PROVISIONAL
  MAX_HAND_DISPLACEMENT_PER_MS: 0.0015, // PROVISIONAL, normalized units/ms, hand-identity matching cap
} as const;

const FIREBALL = {
  CHARGE_MAX_MS: 1200,       // PROVISIONAL
  FLIGHT_DURATION_MS: 600,   // PROVISIONAL
  COOLDOWN_MS: 500,          // PROVISIONAL
  FALLBACK_ANCHOR: { x: 0.5, y: 0.85 }, // lower-centre, unmirrored space
  ANCHOR_TRANSITION_MS: 250, // PROVISIONAL
} as const;

const SHIELD = {
  FALLBACK_ANCHOR: { x: 0.5, y: 0.5 }, // centre, unmirrored space
  TOGGLE_COOLDOWN_MS: 250,  // PROVISIONAL, shares shape with Ghost toggle cooldown
} as const;

const GHOST = {
  TOGGLE_COOLDOWN_MS: 400,   // PROVISIONAL
  FADE_MS: 300,              // from Requirement 8.7
} as const;

const RENDER = {
  MAX_DELTA_MS: 100,         // PROVISIONAL named cap for Requirement 6.12
  TARGET_FPS: 30,            // target, not a guarantee
  FRAME_INFERENCE_BUDGET_MS: 20, // PROVISIONAL, per-tick cap before a second due model is skipped
  MAX_CONSECUTIVE_MODEL_SKIPS: 2, // PROVISIONAL, starvation bound: a model due but budget-skipped this many ticks in a row runs unconditionally on its next due tick
} as const;

// Five-stage table backing the Quality stage table above; tierIndex 0 is highest quality.
type QualityTierName = "high" | "reducedCadence" | "reducedResolution" | "reducedEffects" | "low";

const QUALITY_TIERS: Array<{
  name: QualityTierName; faceHz: number; handHz: number; renderScale: number;
  emberCount: number; auraRibbons: number; noiseOctaves: number;
}> = [
  { name: "high",             faceHz: 15, handHz: 30, renderScale: 1.0,  emberCount: 128, auraRibbons: 3, noiseOctaves: 3 }, // PROVISIONAL
  { name: "reducedCadence",   faceHz: 10, handHz: 20, renderScale: 1.0,  emberCount: 128, auraRibbons: 3, noiseOctaves: 3 }, // PROVISIONAL
  { name: "reducedResolution",faceHz: 10, handHz: 20, renderScale: 0.75, emberCount: 128, auraRibbons: 3, noiseOctaves: 3 }, // PROVISIONAL
  { name: "reducedEffects",   faceHz: 10, handHz: 20, renderScale: 0.75, emberCount: 64,  auraRibbons: 2, noiseOctaves: 2 }, // PROVISIONAL
  { name: "low",              faceHz: 8,  handHz: 15, renderScale: 0.5,  emberCount: 24,  auraRibbons: 1, noiseOctaves: 1 }, // PROVISIONAL
] as const;

const QUALITY = {
  DEGRADE_FPS_THRESHOLD: 22,   // PROVISIONAL
  DEGRADE_WINDOW_MS: 3000,     // PROVISIONAL
  RECOVER_FPS_THRESHOLD: 27,   // PROVISIONAL
  RECOVER_WINDOW_MS: 6000,     // must exceed DEGRADE_WINDOW_MS per Requirement 13.3
  STAGE_COOLDOWN_MS: 4000,     // PROVISIONAL
} as const;

const DIAGNOSTICS = {
  WINDOW_MS: 1000,
  PUBLISH_MAX_HZ: 4,
} as const;
```

All values marked `PROVISIONAL` are placeholders pending the Requirement 18 manual verification pass on real devices; no measurement or tuned value is claimed until that record exists (Requirement 18.5, 18.10).

### Diagnostics export shape (Requirement 12.5)

Implemented in `apps/web/src/features/playground/diagnostics/diagnosticsExport.ts`. `null` means "not measured" (Requirement 12.6) and is never coerced to 0. Fields are copied through an allow list; no media, frames, landmarks, device ids or device labels. Saved locally as `josschat-diagnostics-YYYYMMDD-HHMMSS.json` (UTC).

```ts
interface DiagnosticsExportModel {
  required: boolean; trackingHz: number | null;
  inferenceMeanMs: number | null; inferenceMaxMs: number | null;
  delegate: "gpu" | "cpu" | "unknown" | null;   // per model; null when not loaded
}
interface DiagnosticsExport {
  schemaVersion: 1;
  exportedAt: string;           // ISO timestamp (wall clock)
  userAgent: string;
  windowMs: number;             // rolling window of every windowed value
  measurements: Array<{         // most recent window; currently one entry
    t: number;                  // effect time (excludes the Paused_State)
    captureState: "idle" | "active" | "paused" | "stopped" | "error";
    renderFps: number | null; cameraFps: number | null; droppedFrames: number | null;
    hand: DiagnosticsExportModel; face: DiagnosticsExportModel;
    cameraResolution: { width: number; height: number } | null;
    cameraSettings: { width: number | null; height: number | null; frameRate: number | null } | null;
    qualityTier: QualityTierName | null; qualityMode: "auto" | "manual" | null;
  }>;
  qualityTierHistory: Array<{ t: number; tier: QualityTierName; mode: "auto" | "manual" }>;  // effect time, oldest first
}
```

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Requirement 17.2 restricts fast-check property tests to three areas: the Fireball state machine invariant, gesture hysteresis, and Quality_Controller stability. Other testable behaviors (listed in the prework) use Vitest example/unit tests instead, per the requirement's own scoping.

### Property 1: Fireball ends in a defined state with at most one release per summon, the lock is consistent with sequence kind, and a manual takeover is irreversible and un-cancellable by hand loss

*For any* finite sequence of Fireball inputs (gesture poses with hand ids, Fallback_Control activations, hand-lost events, and tick advances, in any order and any count — including a Fallback_Control action arriving while `sequenceKind === "gesture"` and the state is `summoned` or `charging`), reducing them one at a time from the idle state through `FireballReducer.reduce` SHALL produce a final state that is one of `idle`, `summoned`, `charging`, `released`, `cooldown`; the number of transitions into `released` observed along the way SHALL be at most one per completed `summoned → ... → released` span (no two releases without an intervening return to `idle` through `cooldown`); at every step, `context.state === "idle"` SHALL imply `context.lockedHandId === null` and `context.sequenceKind === "none"`, and `context.sequenceKind === "gesture"` SHALL imply `context.lockedHandId !== null`; and once any step sets `context.sequenceKind := "manual"`, every subsequent step within the same sequence (until the next return to `idle`) SHALL keep `context.sequenceKind === "manual"` and `context.lockedHandId === null` — a manual action converts a Gesture_Driven_Sequence to a Manual_Sequence exactly once and the conversion never reverses, and a `handLost` action SHALL have no effect on `context.state` once `sequenceKind === "manual"`.

**Validates: Requirements 9.14, 5.14, 5.17, 9.22**

### Property 2: Gesture hysteresis emits at most one start per hold period under oscillation, independent per hand

*For any* single tracked hand id and any pose score signal that oscillates (in any pattern, any frequency) around a single value within `[EXIT_THRESHOLD, ENTER_THRESHOLD]` for any duration, feeding that signal frame-by-frame with monotonic timestamps through `GestureEngine.step` for that hand id SHALL emit no more than one `gesture-start` event for that pose/hand pair before a `gesture-end` is emitted for it, regardless of how many times the raw score crosses either threshold within that span, and SHALL have no effect on any other hand id's independently-held hysteresis state.

**Validates: Requirements 5.5, 5.2**

### Property 3: Quality_Controller changes at most one stage per cooldown period

*For any* sequence of FPS measurements with monotonically increasing timestamps, feeding them one at a time through `QualityController.step` SHALL never produce two tier changes whose timestamps are less than `STAGE_COOLDOWN_MS` apart, and each individual change SHALL move `tierIndex` by exactly one step (never skip a tier).

**Validates: Requirements 13.2, 13.3, 13.4**

## Error Handling

| Failure | Detection | User-visible result | Resource cleanup |
|---|---|---|---|
| Camera permission denied | `getUserMedia` `NotAllowedError` | Message naming denial + re-enable steps + retry control (2.3) | No stream acquired |
| No camera device | `NotFoundError` | "No camera found" message (2.4) | — |
| Camera busy / start failure | `NotReadableError` / other | Distinct error message + retry (2.5) | Any partial stream stopped |
| Insecure origin | Pre-check `location.protocol`/`hostname` before calling `getUserMedia` | HTTPS-required message (2.6) | — |
| Track ends unexpectedly | `track.onended` | State → `lost`, resources released, retry control (2.9) | All tracks stopped |
| Stale camera resolve/reject | Request_Token mismatch | No UI change | Stream stopped immediately, not attached (2.13/2.14) |
| Model asset load failure | `FaceLandmarker`/`HandLandmarker` create() rejects | Named model-load error + retry; Fallback_Controls stay usable (4.9) | Nothing registered |
| GPU delegate unavailable | create() with `delegate: "GPU"` throws/falls back | Diagnostics shows delegate = cpu (4.10) | — |
| Stale model create/WASM resolve | Request_Token mismatch | Error discarded silently (4.14) | Task instance closed immediately (4.13) |
| WebGL context lost | `webglcontextlost` event | Stop rendering, show error, attempt restore; retry control if restore fails (6.8) | Cancel animation frame until restored |
| WebGL unsupported | Feature detect on init | "WebGL not supported" message (6.10) | — |
| Unhandled tracking/render loop error | try/catch around the per-frame step | Loop stopped, explicit error state, unaffected Fallback_Controls stay usable (15.4) | Loop cancelled |
| Effect switch mid-flight | Explicit reducer `reset` call before activating new effect | Previous effect visuals cleared before new effect starts (7.3) | Only unneeded models/GPU objects released |

Every `dispose()` across Camera_Controller, Tracking_Engine, Render_Engine cancels frames/timers, removes listeners, stops tracks, closes MediaPipe tasks, and disposes Three.js GPU objects (Requirement 15.1-15.3). The Playground calls `dispose()` on `pagehide`/component destroy. On camera stop it stops the tracks, cancels the frame and closes every MediaPipe task instance (Requirement 15.3) without disposing the engines, so GPU objects survive a restart.

## Testing Strategy

**Unit tests (Vitest)** — cover specific examples, edge cases and integration points, per Requirement 17.1, 17.3, 17.9, 17.10, 17.12-17.20:
- Gesture_Engine pose classification against synthetic landmark fixtures (Open_Palm, Fist, Victory, Shield_Pose, none), including the Shield_Pose-distinctness check (10.7) and Shield/Fireball precedence (10.7-10.10).
- Replay of recorded/synthetic landmark sequences through `GestureEngine.step` asserting exact emitted event sequences (17.3), and replaying the same sequence twice asserting identical output (determinism, 5.12).
- Locked_Hand behavior: a second hand ranked higher by the candidate selection policy must not take over an active Fireball sequence (5.13-5.17); the selection policy only applies when no sequence is active (5.8).
- `TrackingEngine` hand-identity assignment: synthetic two-hand sequences asserting stable id continuity under small frame-to-frame displacement, new-id assignment for an unmatched observation, id expiry after `LOSS_GRACE_MS` of no match, and the deterministic tie-break order (locked-hand preference → palm area → centre proximity → lowest id) from the candidate selection policy.
- Fireball, Ghost, Shield reducers: each documented transition, rejection of invalid actions in the current state (11.9), no retrigger after a manual action until pose release (11.11), Manual_Sequence surviving Tracking_Loss while a Gesture_Driven_Sequence cancels under the same loss (9.10, 9.17-9.19), and a Fallback_Control action arriving mid-sequence while `sequenceKind === "gesture"` converting it to a Manual_Sequence (`lockedHandId` cleared, immune to subsequent hand loss) with no reverse conversion possible afterward (9.22, glossary Manual_Sequence).
- Shield originating-hand identity: a gesture-raised Shield records `raisedByHandId`; a `shieldPose` end or hand-loss event from a different `handId` is rejected and leaves the Shield raised, while the recorded hand's own pose end or loss lowers it; a manually-raised Shield keeps `raisedByHandId === null` for its whole lifetime (10.1-10.6, 11.12).
- Action_Reducer ordering: actions processed one at a time in arrival order (11.8).
- `computeCompositeSize(frameSize, renderScale)` pure function: output depends only on frame size and scale, unaffected by container resize or devicePixelRatio (3.6, 13.11, 6.5).
- Timing_Baseline reset on resume: delta clamp, no gesture-start or Quality_Controller change attributable to the paused interval (6.11-6.13), using a simulated large `deltaMs` input.
- Camera_Controller and Tracking_Engine Request_Token races, using fakes explicitly labelled as mocks: stream/task resolving after stop/dispose/navigation never gets attached/registered (2.13, 4.13).
- Effect switch model retention: Ghost → Spell keeps the shared hand model loaded, releases the face model; switching away from Spell releases the hand model only if the new effect does not need it (4.3, 7.3, 15.2).

**Property tests (fast-check, ≥100 runs each)** — exactly the three areas Requirement 17.2 scopes PBT to; tagged with the design property they verify:
- `Feature: m1-local-ar-playground, Property 1: Fireball ends in a defined state with at most one release per summon, the lock is consistent with sequence kind, and a manual takeover is irreversible and un-cancellable by hand loss` — generator produces arbitrary action sequences (gesture/fallback/handLost/tick, including fallback actions interleaved mid-sequence) feeding `FireballReducer.reduce`, asserting the state/release invariant, the lock-consistency invariant, and the one-way gesture-to-manual conversion invariant after every step.
- `Feature: m1-local-ar-playground, Property 2: Gesture hysteresis emits at most one start per hold period under oscillation, independent per hand` — generator produces oscillating score traces with monotonic timestamps for one or two concurrent hand ids feeding `GestureEngine.step`, asserting the per-pose-per-hand event bound and that a second hand's independent trace never influences the first hand's emitted events.
- `Feature: m1-local-ar-playground, Property 3: Quality_Controller changes at most one stage per cooldown period` — generator produces monotonic-timestamp FPS traces feeding `QualityController.step`.

**End-to-end tests (Playwright, Chromium fake media device flags)** — Requirement 17.4, 17.11, 17.14:
- Permission grant, permission denial, camera stop with released tracks verified via `navigator.mediaDevices` fakes.
- Effect switching and every Fallback_Control, including Fallback_Controls operating with gestures/tracking unavailable.
- Stop/leave while a permission request is pending leaves no live track, where the fake-device flags allow it.
- Explicitly labelled as fake-camera coverage; documentation will not claim these verify real tracking quality (17.8).

**Manual verification (Requirement 18)** — separate from automated tests: desktop Chrome and Android Chrome real-device runs recorded in a results table (device, browser version, date, check, pass/fail/not verified), the Visual_Quality_Checklist for Ghost/Fireball/Shield at each Quality_Tier and under Reduced_Motion, and the worker-compatibility spike record (Requirement 16). No measurement is written into any document until it comes from a real run.

**Type checking**: `pnpm typecheck` runs strict TypeScript across `apps/web`, enforcing the `engines/` ↔ Svelte import boundary at the type-check/lint level (no Svelte import inside `engines/`).
