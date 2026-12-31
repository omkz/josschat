/**
 * Playground orchestrator: the per-tick pipeline behind the single
 * `requestAnimationFrame` loop (design "Runtime loop ownership", "Lifecycle
 * interfaces", "Visibility and lifecycle"; Requirements 6.6, 6.7, 6.14-6.16).
 *
 * Framework-independent: no Svelte, no DOM globals. `Playground.svelte`
 * constructs it with the real engines, `requestAnimationFrame` /
 * `cancelAnimationFrame` and a page-visibility reader, owns the single
 * `visibilitychange` listener and forwards it through `setPageHidden`, and
 * mirrors `getSnapshot()` into runes. Loop state (video frame, landmarks,
 * gesture and reducer contexts, quality windows) stays in this closure, never
 * in Svelte state (Requirements 4.12, 6.2).
 *
 * Ownership rules:
 * - At most one animation frame is registered at any time, and only here.
 *   No engine schedules frames.
 * - Pause and resume fan out to the Tracking_Engine and the Render_Engine
 *   only. The orchestrator holds no Camera_Controller reference, so a page
 *   hide can never stop camera tracks (Requirements 6.6, 6.15).
 * - `stop()` is the user-visible stop path (camera stopped, lost or failed):
 *   it cancels the frame, closes every MediaPipe task instance (Requirement
 *   15.3) and returns every effect reducer to neutral. Engine disposal
 *   belongs to the owner of the engines (`Playground.svelte`).
 *
 * Tick order: scheduler (new-frame check, due models, inference) → gesture
 * step → event routing into the Action_Reducers → Fireball timer tick →
 * Quality_Controller → `Render_Engine.render`.
 *
 * Loop errors (Requirement 15.4; see `LoopComponent`). The tick has two
 * stages with separate error handling. A throw in the tracking stage
 * (inference, hand identities, gestures, gesture routing) stops tracking only:
 * `error.component` is `"tracking"`, the phase stays `running`, rendering and
 * the Fallback_Controls keep working, and `retryTracking` restarts tracking.
 * A throw anywhere else in the tick cancels the frame and enters
 * `phase: "error"` with `error.component === "render"` instead of silently
 * losing the frame callback; `stop()` then `start()` retries. The cause is
 * kept in the snapshot for diagnostics only and is never logged here.
 *
 * Model-load errors (Requirement 4.9) leave the loop running and publish
 * `models: "error"` with `failedModels` naming the failed models;
 * `retryTracking` reloads them.
 *
 * Fallback_Controls (Requirements 11.2, 11.5, 11.7). `dispatchFallback` runs
 * synchronously between frames at the current effect time and submits through
 * `applyFallback` (fallbackAvailability.ts), which calls the same
 * `reduceFireball` / `reduceGhost` / `reduceShield` entry points as
 * `routeGestureEvents`. A manual Fireball action therefore converts a
 * Gesture_Driven_Sequence to a Manual_Sequence exactly as the reducer table
 * defines, and later hand loss is rejected by the reducer. Dispatch needs a
 * camera loop but no tracking model.
 *
 * Effect selection (Requirements 4.2, 4.3, 7.2, 7.3, 15.2). Exactly one
 * Active_Effect exists at any time; it starts as `options.activeEffect` or
 * `DEFAULT_ACTIVE_EFFECT` and changes only through `setActiveEffect`, which
 * runs synchronously between frames, in this order:
 * 1. resets the previous Effect's Action_Reducers to neutral at the current
 *    effect time (Fireball `reset`, Ghost `effectDeactivated`, Shield
 *    `effectChanged`) and discards the gesture state, so no pending hold
 *    timer can complete and no `gesture-start` results from the switch;
 * 2. calls `visuals.activate(next)`, which disposes the previous Effect's
 *    visuals and registers the new ones;
 * 3. makes `next` the Active_Effect for the following tick and publishes it;
 * 4. requests the new Effect's models from the Tracking_Engine, which
 *    releases the models `next` does not need synchronously, keeps every
 *    still-required model loaded without reloading it (the hand model shared
 *    by Ghost and Spell) and loads the missing ones.
 * No frame runs between these steps, so no tick sees a partial switch.
 * Model loading is lazy: while no camera loop exists (`idle`) the switch only
 * releases loaded models the new Effect does not need and loads nothing; the
 * new Effect's models load on `start`. With a camera loop (`running`,
 * `paused`, `error`) the new models load immediately and a load failure is
 * published as `models: "error"`. A newly created task instance gets a fresh
 * scheduler timestamp sequence; a retained one keeps its own.
 *
 * Effect time and the Timing_Baseline reset (Requirements 6.11-6.13). Every
 * time value inside the loop (scheduler tick time and inference timestamps,
 * so also observation `lastSeenAt`; gesture `now`; reducer `now`; quality
 * windows and cooldown; `RenderInput.nowMs`) is "effect time": the injected
 * clock minus the total time spent in the Paused_State. Effect time stands
 * still while the page is hidden, so no timer or progress (Fireball charge,
 * flight and cooldown, Ghost face-loss fade, quality cooldown) advances by
 * paused time: a Fireball in flight when the tab was hidden continues its
 * flight from the same point after resume. It is monotonic, so the scheduler
 * still issues increasing timestamps to the surviving task instances. On
 * resume the orchestrator additionally:
 * - resets the scheduler (render delta 0 on the next tick, every model due,
 *   new-frame detector cleared), the FPS window and the Quality_Controller
 *   windows;
 * - ends every hand the Gesture_Engine still tracks with
 *   `flushGesturesOnResume` and routes the resulting `gesture-end` and
 *   `hand-lost` events through `routeGestureEvents`, then starts from an empty
 *   gesture state. Tracking pause already dropped those hands, so this ends a
 *   Gesture_Driven_Sequence and lowers a gesture-raised Shield exactly as a
 *   normal hand loss would, while a Manual_Sequence and a manual Shield stay;
 *   discarding pending hold timers means no `gesture-start` can result from
 *   the pause.
 * Visuals animate from the clamped `deltaMs`, which is 0 on the first tick
 * after resume, and read absolute time only from `nowMs`, so no visual clock
 * jumps either.
 *
 * Diagnostics (Requirements 12.1, 12.2, 12.4). Every tick records the
 * scheduler result into the `diagnosticsCollector` (allocation-free, effect
 * time), whether or not the panel is visible. Its rolling windows reset with
 * the Timing_Baseline. The orchestrator also reports the capture state
 * (active, paused, stopped, error), the delegate of each loaded model after a
 * model change and every Quality_Tier change. `diagnostics` is read-only and
 * is never published through `subscribe`.
 *
 * Manual quality selection (Requirements 13.5, 13.7). `setQualitySelection`
 * puts the Quality_Controller into its manual-override mode on the chosen
 * tier, or returns it to automatic mode. It goes through the same
 * `applyQualityTier` path as an automatic change: Render_Scale and effect
 * quality are updated, the change is recorded in the diagnostics tier/mode
 * history, and the camera, tracking models, gesture state and reducer
 * contexts are left untouched. The selection survives camera stop and
 * restart; it is reset only with a new orchestrator.
 *
 * Struggling notice in manual mode (Requirement 13.6). The notice follows the
 * controller's `struggling` flag in both modes: it shows only while the
 * lowest tier is active and FPS stays below the degrade threshold for a full
 * degrade window. A manual hold of `low` on a device that still cannot keep
 * up therefore shows it, because its text ("quality is already at the lowest
 * setting") is still true. A manual hold of any higher tier never shows it:
 * the user chose that tier, and the controller is not allowed to lower it.
 * Every selection restarts the windows, so the notice clears on a selection
 * and needs a fresh full window to return.
 *
 * Gesture_Mode (M3.2, `activeEffect === "gesture"`). Gesture events route
 * with `mode: "gesture"` (see `routeGestureEvents`) and every Fireball action,
 * including the per-tick `tick`, uses `COMBO_FIREBALL_TIMING`. `summonBlocked`
 * is read from `combo.blocked()` once per tick. When the tracking stage moves
 * the Fireball from `charging` to `released`, `combo.release()` is called
 * once; a true result hides the in-canvas projectile while the Fireball stays
 * `released`. Combo_Reset paths: effect switch away from Gesture_Mode
 * (Fireball `reset`, Ghost `effectDeactivated`), `enterPaused`, `stop`, hand
 * loss through the reducer, and `resetCombo()`.
 *
 * Tracking setting and model lists (M3.2 design "Model loading and
 * inference"). `loadedModelList()` and `inferenceModelList()` derive the
 * loaded and the inferred models from `trackingEnabled`, `faceWarm` and the
 * Ghost state: nothing while tracking is off; in Gesture_Mode hand only until
 * the first Ghost transform of the Camera_Session sets `faceWarm`, then face
 * and hand loaded, with face inference only while Ghost is transformed; the
 * other effects use `EFFECT_MODELS` unchanged. `loadModels()` is the single
 * load path and returns early while tracking is off. Every exit path
 * (tracking off, leaving Gesture_Mode, `stop`, `dispose`) increments
 * `loadGeneration` and cancels pending loads, so a late resolution is ignored
 * here and its task instance is closed by the Tracking_Engine.
 */
import {
  COMBO_FIREBALL_TIMING,
  createFireballContext,
  M1_FIREBALL_TIMING,
  reduceFireball,
  type FireballAction,
  type FireballContext,
  type FireballTiming,
} from "../../engines/effects/fireball";
import { createGhostContext, reduceGhost, type GhostContext } from "../../engines/effects/ghost";
import { createShieldContext, reduceShield, type ShieldContext } from "../../engines/effects/shield";
import {
  createGestureState,
  flushGesturesOnResume,
  stepGestures,
  type GestureInput,
  type GestureState,
  type GestureStepResult,
} from "../../engines/gestures/gestureEngine";
import {
  createQualityState,
  getQualityTier,
  QUALITY_TIERS,
  resetQualityWindows,
  setQualityAuto,
  setQualityManual,
  stepQuality,
  type QualityMode,
  type QualityState,
  type QualityTierName,
} from "../../engines/quality/qualityController";
import {
  createDiagnosticsCollector,
  type CameraSettings,
  type DiagnosticsCollector,
  type DiagnosticsReader,
} from "../../engines/diagnostics/diagnosticsCollector";
import type { RenderEngine, RenderEngineStats } from "../../engines/render/renderEngine";
import type { RenderHand, RenderInput, RenderLandmark } from "../../engines/render/effectVisual";
import { createFrameScheduler, type FrameScheduler, type TickResult } from "../../engines/scheduler/frameScheduler";
import {
  createVideoFrameClock,
  type VideoFrameCallbackSource,
  type VideoFrameClock,
  type VideoFrameInfo,
} from "../../engines/scheduler/videoFrameClock";
import {
  ModelLoadError,
  type ProcessFrameStatus,
  type TrackingEngine,
  type TrackingModel,
} from "../../engines/tracking/trackingEngine";
import type { NormalizedPoint } from "../../engines/tracking/types";
import { DEFAULT_ACTIVE_EFFECT, EFFECT_DEFINITIONS, type ActiveEffectId } from "./effects";
import { DEFAULT_FACE_FILTER, isFaceFilterId, type FaceFilterId } from "./faceFilters";
import {
  applyFallback,
  effectStateNames,
  evaluateFallbackValidity,
  fallbackRecheckAt,
  isFallbackControlOf,
  sameEffectStateNames,
  sameFallbackValidity,
  type EffectStateNames,
  type FallbackControlId,
  type FallbackValidity,
} from "./fallbackAvailability";

export { DEFAULT_ACTIVE_EFFECT, type ActiveEffectId } from "./effects";

/** Models each effect needs (Requirements 4.2, 5.9): Ghost uses the face mesh and the victory hand pose. */
export const EFFECT_MODELS: Readonly<Record<ActiveEffectId, readonly TrackingModel[]>> = Object.freeze({
  none: EFFECT_DEFINITIONS.none.models,
  ghost: EFFECT_DEFINITIONS.ghost.models,
  spell: EFFECT_DEFINITIONS.spell.models,
  gesture: EFFECT_DEFINITIONS.gesture.models,
});

export const ORCHESTRATOR = Object.freeze({
  /** FPS window fed to the Quality_Controller. At least 1 s (Requirement 12.2). */
  FPS_WINDOW_MS: 1000,
});

/**
 * - `idle`: no loop (camera not active yet, or stopped).
 * - `running`: one animation frame is registered.
 * - `paused`: Paused_State; page hidden, camera still live, no frame registered.
 * - `error`: a tick threw; the loop stopped. `stop()` then `start()` retries.
 * - `disposed`: terminal.
 */
export type LoopPhase = "idle" | "running" | "paused" | "error" | "disposed";

/** Load status of the Active_Effect's tracking models. */
export type ModelStatus = "idle" | "loading" | "ready" | "error";

/**
 * Component whose per-frame step threw (Requirement 15.4):
 * - `tracking`: the tracking stage (inference, hand identities, gestures and
 *   gesture routing). Tracking stops; rendering, the Action_Reducers and the
 *   Fallback_Controls keep running. `phase` stays `running` or `paused`.
 * - `render`: everything after the tracking stage (Fireball timers, quality,
 *   `Render_Engine.render`). The whole frame loop stops (`phase: "error"`);
 *   every Fallback_Control depends on it (fallbackAvailability.ts "Gate").
 */
export type LoopComponent = "tracking" | "render";

export interface OrchestratorError {
  readonly kind: "tick-failed";
  readonly component: LoopComponent;
  /** For diagnostics only. Never contains media or landmark data. */
  readonly cause: unknown;
}

/** UI-meaningful state, replaced (never mutated) when a field changes. */
export interface OrchestratorSnapshot {
  readonly phase: LoopPhase;
  readonly activeEffect: ActiveEffectId;
  readonly models: ModelStatus;
  /**
   * Models whose load failed, in `"face"`, `"hand"` order; non-empty exactly
   * when `models === "error"` (Requirement 4.9). `retryTracking` reloads them.
   */
  readonly failedModels: readonly TrackingModel[];
  /** True when the Active_Effect's tracking subject (hand for Spell, face for Ghost) is tracked. */
  readonly tracked: boolean;
  readonly qualityTier: QualityTierName;
  /**
   * `"manual"` while the user holds a tier through `setQualitySelection`
   * (Requirement 13.7); `"auto"` otherwise. Replaced only on a selection.
   */
  readonly qualityMode: QualityMode;
  /**
   * Mirrors the Quality_Controller's `struggling` flag: the lowest
   * Quality_Tier is active and FPS stayed below the degrade threshold for a
   * full degrade window (Requirement 13.6). Replaced only on a flag
   * transition, never per frame. Cleared with the quality windows (start,
   * stop, resume).
   */
  readonly deviceStruggling: boolean;
  /**
   * True while `deviceStruggling` holds and the user has not dismissed the
   * notice for the current episode. `dismissStrugglingNotice` clears it until
   * the condition ends and recurs.
   */
  readonly strugglingNotice: boolean;
  /**
   * True in the Paused_State: a hidden tab can freeze captured frames, so the
   * Composite_Canvas content must be treated as possibly frozen (Requirement 6.16).
   */
  readonly compositeMayBeFrozen: boolean;
  /** Set when the loop resumes after the Paused_State (Requirement 6.7); cleared by `dismissPausedNotice` or `stop`. */
  readonly pausedNotice: boolean;
  readonly error: OrchestratorError | null;
  /** Reducer state names. Replaced only when a state name changes, never per frame. */
  readonly effectStates: EffectStateNames;
  /**
   * Reducer validity of each Fallback_Control of the Active_Effect
   * (Requirement 11.4), from a dry run through `applyFallback`. Replaced only
   * when an entry changes. The camera/loop gate is applied by the view
   * (`describeFallbackControls`).
   */
  readonly fallback: readonly FallbackValidity[];
  /** The Gesture_Tracking_Setting (M3.2 Requirement 7). Replaced only by `setTrackingEnabled`. */
  readonly trackingEnabled: boolean;
  /** Active Face_Filter (M5.1). Replaced only by `setFaceFilter`. */
  readonly faceFilter: FaceFilterId;
  /** True after the filter visual failed (M5.1 failure isolation); cleared by a retry or a new selection. */
  readonly faceFilterError: boolean;
}

/** A held Quality_Tier, or automatic mode. */
export type QualitySelection = QualityTierName | "auto";

/** The current selection as the quality selector shows it. */
export function qualitySelectionOf(snapshot: Pick<OrchestratorSnapshot, "qualityTier" | "qualityMode">): QualitySelection {
  return snapshot.qualityMode === "manual" ? snapshot.qualityTier : "auto";
}

export type OrchestratorListener = (snapshot: OrchestratorSnapshot) => void;

/** The `requestAnimationFrame` / `cancelAnimationFrame` pair. */
export interface AnimationFrameHost {
  request(callback: (time: number) => void): number;
  cancel(handle: number): void;
}

export type OrchestratorTracking = Pick<
  TrackingEngine,
  | "setActiveModels"
  | "getLoadedModels"
  | "cancelPendingLoads"
  | "processFrame"
  | "getLatestHands"
  | "getLatestFace"
  | "drainExpiredHandIds"
  | "pause"
  | "resume"
> &
  // Optional so test doubles without delegates still type-check; Diagnostics then reports no delegate.
  Partial<Pick<TrackingEngine, "getDelegate">>;

export type OrchestratorRender = Pick<RenderEngine, "pause" | "resume" | "setRenderScale" | "setQualityTier"> &
  Partial<Pick<RenderEngine, "getStats">> & {
    /** `false` means nothing was drawn; any other result counts as a drawn frame (M4.3 Render_FPS). */
    render(input: RenderInput, deltaMs: number): boolean | void;
  };

/** The `<video>` fields the tick reads; the element itself is passed to `processFrame`. */
export type OrchestratorVideo = Pick<HTMLVideoElement, "currentTime" | "readyState" | "videoWidth" | "videoHeight">;

export interface PlaygroundOrchestratorOptions {
  readonly tracking: OrchestratorTracking;
  readonly render: OrchestratorRender;
  readonly frames: AnimationFrameHost;
  /** Monotonic clock in ms, normally `() => performance.now()`. */
  readonly now: () => number;
  /** Current page visibility, normally `() => document.hidden`. Read at `start`. */
  readonly isPageHidden: () => boolean;
  /**
   * Read once per tick and passed into `RenderInput.reducedMotion`, normally
   * `() => source.current` of the session-owned Reduced_Motion source
   * (reducedMotion.ts). Must be cheap. Defaults to false.
   */
  readonly reducedMotion?: () => boolean;
  readonly activeEffect?: ActiveEffectId;
  /**
   * Swaps the registered Effect visuals on an effect change (see
   * `effectVisuals.ts`). The owner registers the initial Effect's visuals itself.
   */
  readonly visuals?: { activate(effect: ActiveEffectId): void };
  /**
   * Gesture_Mode release hook (M3.2 Requirements 3.1-3.5, 5.5); absent in
   * Guest_Mode, where every Combo_Release is local-only. See `ComboHook`.
   */
  readonly combo?: ComboHook;
  /**
   * Video_Frame_Clock (M4.3 Requirement 1). Defaults to a real clock, which
   * reports unsupported for a video without `requestVideoFrameCallback`, so
   * frame-based diagnostics are then "not measured".
   */
  readonly videoFrameClock?: VideoFrameClock;
  /**
   * Initial Gesture_Tracking_Setting (M3.2 Requirement 7). Defaults to true.
   * While false no tracking model is loaded and no inference runs; the camera
   * loop, rendering and the Fallback_Controls keep working. Changed later
   * through `setTrackingEnabled`.
   */
  readonly trackingEnabled?: boolean;
  /** Initial Face_Filter (M5.1). Defaults to Off. */
  readonly faceFilter?: FaceFilterId;
  /**
   * Face_Filter visuals (M5.1): the filter switcher, created with `isolate`.
   * Activated with the selected filter while a camera loop exists and with
   * "off" otherwise, because a camera stop keeps the Render_Engine and its
   * resources. Disposed with the orchestrator.
   */
  readonly filterVisuals?: { activate(filter: FaceFilterId): void; dispose?(): void };
}

/**
 * Connects the Combo_Recognizer to the chat (M3.2 design "Release path").
 * Both calls are synchronous and are made only in Gesture_Mode.
 * - `release()`: called once per Combo_Release (Fireball `charging` →
 *   `released`). Returns true exactly when a Fireball_Throw was sent; the
 *   in-canvas projectile is then hidden so the Cross_Screen_Animation is the
 *   only travelling Fireball. False, or a throw, plays the projectile locally.
 * - `blocked()`: read once per tick; true while a new summon must be ignored
 *   (an Outgoing_Throw is playing). A throw counts as not blocked.
 */
export interface ComboHook {
  release(): boolean;
  blocked(): boolean;
}

/**
 * Read-only per-tick data for the dev-only Benchmark_Runner (M4.3 design
 * "Orchestrator and Render_Engine"). The object and everything in it are
 * reused; valid only during `onTick`. A tap must copy what it needs and keep
 * no reference after it returns. Landmarks are exposed for in-memory
 * stability aggregates only and must never be stored or exported.
 */
export interface FrameTapSample {
  readonly tick: TickResult;
  /** Latest Video_Frame, or `null` without frame identity (no rVFC, or none observed yet). */
  readonly frame: VideoFrameInfo | null;
  /** Main-thread time of this tick, raw clock, ms. */
  readonly tickMs: number;
  readonly rendered: boolean;
  /** Pipeline_Latency of this tick in ms, `NaN` when none. */
  readonly pipelineLatencyMs: number;
  readonly latencyUnavailable: boolean;
  readonly hands: GestureInput["hands"];
  readonly face: GestureInput["face"];
  readonly activeEffect: ActiveEffectId;
  readonly qualityTier: QualityTierName;
  readonly qualityMode: QualityMode;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly renderStats: RenderEngineStats | null;
}

export interface FrameTap {
  onTick(sample: FrameTapSample): void;
  /** Called once when the tap is removed because `onTick` threw. */
  onRemoved?(cause: unknown): void;
}

export interface PlaygroundOrchestrator {
  getSnapshot(): OrchestratorSnapshot;
  subscribe(listener: OrchestratorListener): () => void;
  /**
   * Call when the camera reaches `active`. Loads the Active_Effect's models
   * and registers the first frame, or enters the Paused_State directly when
   * the page is hidden. No-op while running or paused, and after dispose.
   * From `error` this is a retry.
   */
  start(video: HTMLVideoElement): void;
  /**
   * User-visible stop: cancels the frame, cancels pending model loads, pauses
   * tracking (dropping published landmarks and smoothing history), closes
   * every MediaPipe task instance (Requirement 15.3) and resets every effect
   * reducer and gesture state to neutral. The Render_Engine stays initialized
   * so a restart does not rebuild GPU objects; `start` reloads the models.
   */
  stop(): void;
  /** Forwarded from the single `visibilitychange` listener (Requirement 6.6). */
  setPageHidden(hidden: boolean): void;
  dismissPausedNotice(): void;
  /**
   * Hides the device-struggling notice for the current episode (Requirement
   * 13.6). It shows again only after `deviceStruggling` turns false and then
   * true again. No-op while the notice is not shown.
   */
  dismissStrugglingNotice(): void;
  /**
   * Manual quality override (Requirement 13.7): a tier name holds that tier
   * and stops automatic changes; `"auto"` resumes them from the held tier.
   * Applies at once through the normal tier path without touching the
   * camera, gestures or effects (Requirement 13.5). Works in every phase
   * except `disposed`. Unknown values and repeats of the current selection
   * are ignored.
   */
  setQualitySelection(selection: QualitySelection): void;
  /**
   * Makes `effect` the single Active_Effect (module comment "Effect
   * selection"). No-op for the current Effect and after dispose. Works with
   * or without an active camera.
   */
  setActiveEffect(effect: ActiveEffectId): void;
  /**
   * Combo_Reset (M3.2 Requirement 6.2): returns the Fireball to neutral in
   * Gesture_Mode, for a Match end, Next, Stop or a new Match. Sends nothing.
   * No-op outside Gesture_Mode and after dispose.
   */
  resetCombo(): void;
  /**
   * Gesture_Tracking_Setting (M3.2 Requirement 7). No-op when unchanged and
   * after dispose.
   * - `false`: supersedes and cancels pending loads, releases every tracking
   *   model, stops inference, drops the warm Face_Model and the gesture state
   *   (tracked hands end through the normal routing) and, in Gesture_Mode,
   *   performs a Combo_Reset and returns Ghost to neutral. The camera loop,
   *   rendering and the Fallback_Controls keep working.
   * - `true`: loads the Active_Effect's models only while a camera loop exists
   *   (`running` or `paused`) and tracking has not failed; otherwise `start`
   *   or `retryTracking` loads them later (Requirement 7.8).
   */
  setTrackingEnabled(enabled: boolean): void;
  /** Read-only view of the current effect contexts, for UI and tests. */
  getEffects(): EffectContexts;
  /**
   * Submits a Fallback_Control activation at the current effect time through
   * `applyFallback`, the same Action_Reducers the gesture routing uses
   * (Requirement 11.7). Accepted only while a camera loop exists (`running`
   * or `paused`) and when `id` belongs to the Active_Effect; tracking model
   * status does not matter (Requirement 11.5). Returns the reducer's
   * `accepted` flag; a rejected action changes nothing.
   */
  dispatchFallback(id: FallbackControlId): boolean;
  /**
   * Retry control for tracking (Requirements 4.9, 15.4). Accepted only while
   * a camera loop exists (`running` or `paused`) and tracking is unavailable:
   * a model load failed (`models: "error"`) or the tracking stage threw
   * (`error.component === "tracking"`). Clears a tracking error, resumes
   * tracking (on show when paused) and reloads the Active_Effect's models;
   * already loaded models are kept. Returns whether a retry started.
   */
  retryTracking(): boolean;
  /**
   * Diagnostics measurements, recorded every tick whether or not the panel is
   * visible (Requirement 12.4). Read at a throttled rate; never published per frame.
   */
  readonly diagnostics: DiagnosticsReader;
  /** Browser-reported camera track settings, set once per camera start; `null` clears them. */
  setCameraSettings(settings: CameraSettings | null): void;
  /** Whether a Long Tasks observer feeds `recordLongTask` (M4.3 Requirement 1.2). */
  setLongTasksSupported(supported: boolean): void;
  /** Records one Long Tasks API entry. */
  recordLongTask(durationMs: number): void;
  /**
   * Dev-only per-tick hook (M4.3). `null` removes it. A tap that throws is
   * removed and never reaches the loop error paths. In production no tap is
   * ever set, so the cost is one null check per tick.
   */
  setFrameTap(tap: FrameTap | null): void;
  /**
   * Selects the Face_Filter (M5.1). Loads face tracking only (never hand)
   * while a filter is active, and releases it when no effect needs it. Never
   * touches the camera, the Render_Engine lifecycle or the chat. Selecting
   * the current filter after a filter error is a retry.
   */
  setFaceFilter(filter: FaceFilterId): void;
  /** Retries the current Face_Filter: re-creates its visual and retries a failed model load. */
  retryFaceFilter(): boolean;
  /** Called by the isolated filter switcher when a filter visual failed. */
  reportFaceFilterError(cause: unknown): void;
  /** Cancels the frame and turns every method into a no-op. Does not dispose the engines. */
  dispose(): void;
}

export interface EffectContexts {
  readonly fireball: FireballContext;
  readonly ghost: GhostContext;
  readonly shield: ShieldContext;
}

export function createEffectContexts(now = 0): EffectContexts {
  return { fireball: createFireballContext(now), ghost: createGhostContext(), shield: createShieldContext(now) };
}

/** Lock snapshot for `GestureInput.fireballLock`: null when no sequence is active. */
export function fireballLockOf(context: FireballContext): GestureInput["fireballLock"] {
  if (context.sequenceKind === "none") return null;
  return { lockedHandId: context.lockedHandId, sequenceKind: context.sequenceKind };
}

/**
 * Routes one gesture step's events into the Action_Reducers (gestureEngine.ts
 * "Fireball routing"). `lock` and `fireballState` must be the values that were
 * passed to `stepGestures` for this step.
 * - Fireball idle and unlocked: only an `openPalm` start of `fireballCandidate`.
 * - Gesture_Driven_Sequence: only events of the Locked_Hand.
 * - Manual_Sequence: no Fireball gesture events.
 * - `shieldPose` → Shield, `victory` → Ghost, `hand-lost` → Fireball and Shield
 *   (the single `handLost` source; `drainExpiredHandIds` is not one).
 * Rejected actions leave the context unchanged.
 *
 * `options.mode === "gesture"` (Gesture_Mode, M3.2 design "Routing rules"):
 * - Fireball actions use `COMBO_FIREBALL_TIMING` (the Combo_Recognizer);
 * - a `victory` start is dropped while the Fireball is `summoned` or
 *   `charging` (Requirement 4.2); a `victory` end is still routed so the
 *   Ghost release latch stays consistent;
 * - an idle `openPalm` start is dropped when `summonBlocked` is set
 *   (Requirement 5.5).
 * The default options keep the M1 behavior.
 */
export interface GestureRoutingOptions {
  readonly mode: "default" | "gesture";
  readonly summonBlocked: boolean;
}

const DEFAULT_ROUTING: GestureRoutingOptions = Object.freeze({ mode: "default", summonBlocked: false });

export function routeGestureEvents(
  effects: EffectContexts,
  step: GestureStepResult,
  lock: GestureInput["fireballLock"],
  fireballState: FireballContext["state"],
  options: GestureRoutingOptions = DEFAULT_ROUTING,
): EffectContexts {
  let { fireball, ghost, shield } = effects;
  const gestureMode = options.mode === "gesture";
  const timing = gestureMode ? COMBO_FIREBALL_TIMING : M1_FIREBALL_TIMING;
  const toFireball = (action: FireballAction): void => {
    fireball = reduceFireball(fireball, action, timing).context;
  };
  for (const e of step.events) {
    const now = e.now;
    if (e.type === "hand-lost") {
      toFireball({ type: "handLost", handId: e.handId, now });
      shield = reduceShield(shield, { type: "handLost", handId: e.handId, now }).context;
      continue;
    }
    if (e.handId === "face") continue;
    const phase = e.type === "gesture-start" ? "start" : "end";
    switch (e.pose) {
      case "shieldPose":
        shield = reduceShield(shield, { type: "gesture", pose: "shieldPose", handId: e.handId, phase, now }).context;
        break;
      case "victory":
        if (gestureMode && phase === "start" && (fireball.state === "summoned" || fireball.state === "charging")) break;
        ghost = reduceGhost(ghost, { type: "gesture", pose: "victory", handId: e.handId, phase, now }).context;
        break;
      case "openPalm":
      case "fist": {
        const routed =
          lock === null
            ? fireballState === "idle" &&
              phase === "start" &&
              e.pose === "openPalm" &&
              e.handId === step.fireballCandidate &&
              !(gestureMode && options.summonBlocked)
            : lock.sequenceKind === "gesture" && e.handId === lock.lockedHandId;
        if (routed) toFireball({ type: "gesture", pose: e.pose, handId: e.handId, phase, now });
        break;
      }
      default:
        break;
    }
  }
  if (fireball === effects.fireball && ghost === effects.ghost && shield === effects.shield) return effects;
  return { fireball, ghost, shield };
}

interface MutableRenderHand {
  id: number;
  landmarks: readonly NormalizedPoint[];
}

interface MutableRenderInput {
  nowMs: number;
  activeEffect: Exclude<ActiveEffectId, "none"> | null;
  reducedMotion: boolean;
  face: readonly RenderLandmark[] | null;
  hands: RenderHand[];
  ghost: GhostContext | null;
  fireball: FireballContext | null;
  shield: ShieldContext | null;
  faceFilter: Exclude<FaceFilterId, "off"> | null;
}

/** The engines take null for "no effect" (M2.5 Requirement 8.2). */
function engineEffectOf(effect: ActiveEffectId): Exclude<ActiveEffectId, "none"> | null {
  return effect === "none" ? null : effect;
}
const NEVER_REDUCED_MOTION = (): boolean => false;
const NO_HANDS: GestureInput["hands"] = Object.freeze([]);
const NO_MODELS: readonly TrackingModel[] = Object.freeze([]);
const MODEL_ORDER: readonly TrackingModel[] = Object.freeze(["face", "hand"]);
const HAND_ONLY: readonly TrackingModel[] = Object.freeze(["hand"]);
const FACE_AND_HAND: readonly TrackingModel[] = MODEL_ORDER;
const FACE_ONLY: readonly TrackingModel[] = Object.freeze(["face"]);

/**
 * Models named by a load rejection, in `"face"`, `"hand"` order. Falls back to
 * the required models that are not loaded when the rejection is not a
 * `ModelLoadError`, so the result is never empty.
 */
function failedModelsOf(cause: unknown, required: readonly TrackingModel[], loaded: readonly TrackingModel[]): readonly TrackingModel[] {
  const named = cause instanceof ModelLoadError ? cause.models : required.filter((m) => !loaded.includes(m));
  const ordered = MODEL_ORDER.filter((m) => named.includes(m));
  return Object.freeze(ordered.length > 0 ? ordered : MODEL_ORDER.filter((m) => required.includes(m)));
}

export function createPlaygroundOrchestrator(options: PlaygroundOrchestratorOptions): PlaygroundOrchestrator {
  const { tracking, render, frames, now: clock, isPageHidden } = options;
  const reducedMotion = options.reducedMotion ?? NEVER_REDUCED_MOTION;

  // Effect time: `clock()` minus the time spent in the Paused_State (module comment).
  let pausedTotalMs = 0;
  let pausedAt: number | null = null;
  const effectNow = (): number => (pausedAt ?? clock()) - pausedTotalMs;
  function freezeEffectTime(): void {
    if (pausedAt === null) pausedAt = clock();
  }
  function thawEffectTime(): void {
    if (pausedAt === null) return;
    pausedTotalMs += Math.max(0, clock() - pausedAt);
    pausedAt = null;
  }

  const scheduler: FrameScheduler = createFrameScheduler({ now: effectNow });
  const frameClock: VideoFrameClock = options.videoFrameClock ?? createVideoFrameClock();
  let frameTap: FrameTap | null = null;
  const diagnostics: DiagnosticsCollector = createDiagnosticsCollector({ now: effectNow });
  let activeEffect: ActiveEffectId = options.activeEffect ?? DEFAULT_ACTIVE_EFFECT;
  const listeners = new Set<OrchestratorListener>();

  // Loop state: plain closure variables, never reactive.
  let frameHandle: number | null = null;
  let video: HTMLVideoElement | null = null;
  let loadGeneration = 0;
  let gesture: GestureState = createGestureState();
  let effects: EffectContexts = createEffectContexts();
  let quality: QualityState = createQualityState();
  let appliedTier: QualityTierName | null = null;
  // Dismissal of the struggling notice for the current episode; reset when the condition ends.
  let strugglingDismissed = false;
  let fpsWindowStart: number | null = null;
  let fpsFrames = 0;
  // Set when the tracking stage threw; cleared by `retryTracking`, `stop` and `start`.
  let trackingFailed = false;
  const combo = options.combo;
  // Gesture_Mode: `combo.release()` reported a sent Fireball_Throw for the
  // current `released` state; cleared when the Fireball leaves `released`.
  let releaseSent = false;
  // Gesture_Mode: `combo.blocked()`, read once per tick.
  let summonBlocked = false;
  // Gesture_Tracking_Setting (Requirement 7). The single gate of `loadModels`.
  let trackingEnabled = options.trackingEnabled ?? true;
  // Face_Filter (M5.1): independent of the Active_Effect and of gesture tracking.
  let faceFilter: FaceFilterId = options.faceFilter ?? DEFAULT_FACE_FILTER;
  const filterVisuals = options.filterVisuals;
  const engineFilterOf = (filter: FaceFilterId): Exclude<FaceFilterId, "off"> | null => (filter === "off" ? null : filter);
  /** Adds the face model while a Face_Filter is active; never adds the hand model. */
  function withFilterFace(models: readonly TrackingModel[]): readonly TrackingModel[] {
    if (faceFilter === "off" || models.includes("face")) return models;
    return models.includes("hand") ? FACE_AND_HAND : FACE_ONLY;
  }
  // Gesture_Mode: the first Ghost transform of the Camera_Session warmed the
  // Face_Model; it stays loaded until `stop`, tracking off or leaving Gesture_Mode.
  let faceWarm = false;

  /**
   * Models to keep loaded (design "Model loading and inference"): none while
   * tracking is off; hand only in Gesture_Mode until `faceWarm`, then face and
   * hand; `EFFECT_MODELS` for the other effects.
   */
  function loadedModelList(): readonly TrackingModel[] {
    if (!trackingEnabled) return withFilterFace(NO_MODELS);
    if (activeEffect === "gesture") return withFilterFace(faceWarm ? FACE_AND_HAND : HAND_ONLY);
    return withFilterFace(EFFECT_MODELS[activeEffect]);
  }

  /**
   * Models that run inference this tick: none after a tracking failure or
   * with tracking off; in Gesture_Mode the face only while Ghost is
   * transformed (Requirement 4.7).
   */
  function inferenceModelList(): readonly TrackingModel[] {
    if (trackingFailed) return NO_MODELS;
    if (!trackingEnabled) return withFilterFace(NO_MODELS);
    if (activeEffect === "gesture") return withFilterFace(effects.ghost.state === "transformed" ? FACE_AND_HAND : HAND_ONLY);
    return withFilterFace(EFFECT_MODELS[activeEffect]);
  }

  /**
   * Face_Model warm-up (Requirement 4.5): the first Ghost transform in
   * Gesture_Mode marks the face warm and loads it through `loadModels`. The
   * load waits for `start` without a camera loop and for `retryTracking`
   * after a tracking failure.
   */
  function warmFaceIfTransformed(): void {
    if (faceWarm || !trackingEnabled || activeEffect !== "gesture" || effects.ghost.state !== "transformed") return;
    faceWarm = true;
    const phase = snapshot.phase;
    if ((phase === "running" || phase === "paused") && !trackingFailed) loadModels();
  }

  /** Supersedes every in-flight load: its later resolution is ignored here and its task closed by the Tracking_Engine. */
  function supersedeLoads(): void {
    loadGeneration += 1;
    tracking.cancelPendingLoads();
  }

  function routingOptions(): GestureRoutingOptions {
    return activeEffect === "gesture" ? { mode: "gesture", summonBlocked } : DEFAULT_ROUTING;
  }

  /** Fireball timing of the Active_Effect: combo timing in Gesture_Mode, M1 timing otherwise. */
  function fireballTiming(): FireballTiming {
    return activeEffect === "gesture" ? COMBO_FIREBALL_TIMING : M1_FIREBALL_TIMING;
  }

  /** Combo_Reset (Requirement 6): Fireball back to idle without a Combo_Release. */
  function resetFireball(now: number): void {
    effects = { ...effects, fireball: reduceFireball(effects.fireball, { type: "reset", now }).context };
    releaseSent = false;
  }

  /** `combo.blocked()` for this tick; false outside Gesture_Mode, without a hook or on a throw. */
  function readSummonBlocked(): boolean {
    if (activeEffect !== "gesture" || !combo) return false;
    try {
      return combo.blocked();
    } catch {
      return false;
    }
  }

  /**
   * Release hook (design "Release path"): called once for a `charging` →
   * `released` change in Gesture_Mode. A throw counts as "not sent".
   */
  function onComboRelease(): void {
    if (!combo) {
      releaseSent = false;
      return;
    }
    try {
      releaseSent = combo.release() === true;
    } catch {
      releaseSent = false;
    }
  }

  const renderHandSlots: MutableRenderHand[] = [];
  const renderInput: MutableRenderInput = {
    nowMs: 0,
    activeEffect: engineEffectOf(activeEffect),
    reducedMotion: false,
    face: null,
    hands: [],
    ghost: null,
    fireball: null,
    shield: null,
    faceFilter: engineFilterOf(faceFilter),
  };
  let snapshot: OrchestratorSnapshot = Object.freeze({
    phase: "idle",
    activeEffect,
    models: "idle",
    failedModels: NO_MODELS,
    tracked: false,
    qualityTier: getQualityTier(quality).name,
    qualityMode: quality.mode,
    deviceStruggling: false,
    strugglingNotice: false,
    compositeMayBeFrozen: false,
    pausedNotice: false,
    error: null,
    effectStates: effectStateNames(effects),
    fallback: evaluateFallbackValidity(activeEffect, effects, effectNow()),
    trackingEnabled,
    faceFilter,
    faceFilterError: false,
  });

  // Inputs of the last fallback evaluation; re-evaluated only when one changes.
  let evaluatedEffects: EffectContexts = effects;
  let evaluatedActiveEffect: ActiveEffectId = activeEffect;
  let fallbackRecheck: number | null = null;

  /**
   * Snapshot fields derived from the reducer contexts. Keeps the previous
   * objects when nothing UI-meaningful changed, so `publish` stays silent on
   * ordinary frames. Re-evaluates only after a context or Active_Effect change
   * or once a time-based guard (Ghost toggle cooldown) can have expired.
   */
  function effectStatePatch(now: number): Pick<OrchestratorSnapshot, "effectStates" | "fallback"> {
    const unchanged =
      effects === evaluatedEffects &&
      activeEffect === evaluatedActiveEffect &&
      (fallbackRecheck === null || now < fallbackRecheck);
    if (unchanged) return { effectStates: snapshot.effectStates, fallback: snapshot.fallback };
    evaluatedEffects = effects;
    evaluatedActiveEffect = activeEffect;
    fallbackRecheck = fallbackRecheckAt(activeEffect, effects, now);
    const names = effectStateNames(effects);
    const validity = evaluateFallbackValidity(activeEffect, effects, now);
    return {
      effectStates: sameEffectStateNames(names, snapshot.effectStates) ? snapshot.effectStates : names,
      fallback: sameFallbackValidity(validity, snapshot.fallback) ? snapshot.fallback : validity,
    };
  }

  function publish(patch: Partial<OrchestratorSnapshot>): void {
    let changed = false;
    for (const key of Object.keys(patch) as (keyof OrchestratorSnapshot)[]) {
      if (patch[key] !== snapshot[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    const next: OrchestratorSnapshot = Object.freeze({ ...snapshot, ...patch });
    snapshot = next;
    for (const listener of [...listeners]) listener(next);
  }

  function requestFrame(): void {
    if (frameHandle !== null) return;
    frameHandle = frames.request(onFrame);
  }

  function cancelFrame(): void {
    if (frameHandle === null) return;
    frames.cancel(frameHandle);
    frameHandle = null;
  }

  function applyQualityTier(now: number): void {
    const tier = getQualityTier(quality);
    diagnostics.recordQuality(tier.name, quality.mode, now);
    publishStruggling();
    if (tier.name === appliedTier) return;
    render.setRenderScale(tier.renderScale);
    render.setQualityTier(tier.name);
    appliedTier = tier.name;
    // Mode with the tier, so a manual selection publishes one consistent snapshot.
    publish({ qualityTier: tier.name, qualityMode: quality.mode });
  }

  /**
   * Mirrors `quality.struggling` into the snapshot (Requirement 13.6). Silent
   * unless the flag or the dismissal changed; a dismissal lasts until the
   * condition ends.
   */
  function publishStruggling(): void {
    const struggling = quality.struggling;
    if (!struggling) strugglingDismissed = false;
    publish({ deviceStruggling: struggling, strugglingNotice: struggling && !strugglingDismissed });
  }

  /** Scheduler delta clock and cadence, FPS window and Quality_Controller windows (Requirement 6.11). */
  function resetTimingBaseline(): void {
    scheduler.reset();
    fpsWindowStart = null;
    fpsFrames = 0;
    quality = resetQualityWindows(quality);
    diagnostics.resetWindows();
    // The windows restart, so the struggling condition ends until a fresh full window.
    publishStruggling();
  }

  /** Delegate of each loaded model; `null` for a model without a task instance. */
  function refreshDelegates(): void {
    const loaded = tracking.getLoadedModels();
    for (const model of ["hand", "face"] as const) {
      diagnostics.setDelegate(model, loaded.includes(model) ? (tracking.getDelegate?.(model) ?? null) : null);
    }
  }

  /**
   * Gesture hold timers (Requirements 6.11, 6.13): ends every hand tracked
   * before the pause through the normal routing, then starts from an empty
   * gesture state, so no pending hold can complete from paused time.
   */
  function flushGestures(now: number): void {
    const lock = fireballLockOf(effects.fireball);
    const fireballState = effects.fireball.state;
    const step = flushGesturesOnResume(gesture, engineEffectOf(activeEffect), now);
    gesture = step.state;
    effects = routeGestureEvents(effects, step, lock, fireballState, routingOptions());
  }

  function resetEffects(now: number): void {
    releaseSent = false;
    effects = {
      fireball: reduceFireball(effects.fireball, { type: "reset", now }).context,
      ghost: reduceGhost(effects.ghost, { type: "reset", reason: "cameraStopped", now }).context,
      shield: reduceShield(effects.shield, { type: "reset", reason: "cameraStopped", now }).context,
    };
    gesture = createGestureState();
  }

  /** Returns the previous Effect's Action_Reducers to neutral and drops all gesture state (Requirements 8.9, 9.12, 10.6). */
  function resetEffectOnChange(previous: ActiveEffectId, now: number): void {
    if (previous === "ghost") {
      effects = { ...effects, ghost: reduceGhost(effects.ghost, { type: "reset", reason: "effectDeactivated", now }).context };
    } else if (previous === "spell") {
      effects = {
        ...effects,
        fireball: reduceFireball(effects.fireball, { type: "reset", now }).context,
        shield: reduceShield(effects.shield, { type: "reset", reason: "effectChanged", now }).context,
      };
    } else if (previous === "gesture") {
      // Combo_Reset and Ghost back to neutral (M3.2 Requirement 1.5).
      effects = {
        ...effects,
        fireball: reduceFireball(effects.fireball, { type: "reset", now }).context,
        ghost: reduceGhost(effects.ghost, { type: "reset", reason: "effectDeactivated", now }).context,
      };
    }
    releaseSent = false;
    gesture = createGestureState();
  }

  /**
   * No camera loop: releases loaded models `effect` does not need and loads
   * nothing; `start` loads the rest. Never reports an error, since no task
   * instance is created.
   */
  function releaseUnneededModels(): void {
    loadGeneration += 1;
    const loaded = tracking.getLoadedModels();
    const keep = loadedModelList().filter((m) => loaded.includes(m));
    if (keep.length === loaded.length) return;
    tracking.setActiveModels(keep).then(refreshDelegates, () => undefined);
  }

  /**
   * The single load path (`start`, `retryTracking`, effect switch, Face_Model
   * warm-up, camera restart, tracking on). Returns early while tracking is off,
   * so no model loads then (Requirements 7.2, 7.8).
   */
  function loadModels(): void {
    // Tracking off loads nothing, except the face model for an active Face_Filter (M5.1 Decision 3).
    if (!trackingEnabled && faceFilter === "off") return;
    const generation = ++loadGeneration;
    const required = loadedModelList();
    const before = new Set(tracking.getLoadedModels());
    publish({ models: "loading", failedModels: NO_MODELS });
    tracking.setActiveModels(required).then(
      () => {
        if (generation !== loadGeneration) return;
        // A newly created task instance starts its own timestamp sequence.
        for (const model of tracking.getLoadedModels()) {
          if (!before.has(model)) scheduler.resetModelInstance(model);
        }
        refreshDelegates();
        const loaded = tracking.getLoadedModels();
        // A superseded call resolves without loading; only report ready when everything is there.
        publish({ models: required.every((m) => loaded.includes(m)) ? "ready" : "loading" });
      },
      (cause: unknown) => {
        if (generation !== loadGeneration) return;
        // Models that did load stay registered and are reused by `retryTracking`.
        for (const model of tracking.getLoadedModels()) {
          if (!before.has(model)) scheduler.resetModelInstance(model);
        }
        refreshDelegates();
        publish({ models: "error", failedModels: failedModelsOf(cause, required, tracking.getLoadedModels()) });
      },
    );
  }

  function enterPaused(): void {
    cancelFrame();
    // Frames presented while paused are never observed; resume starts a fresh frame sequence.
    frameClock.stop();
    freezeEffectTime();
    tracking.pause();
    render.pause();
    diagnostics.setCaptureState("paused");
    if (activeEffect === "gesture") {
      // Combo_Reset on the Paused_State (M3.2 Requirement 6.3).
      const pausedNow = effectNow();
      resetFireball(pausedNow);
      publish({ phase: "paused", compositeMayBeFrozen: true, tracked: false, ...effectStatePatch(pausedNow) });
      return;
    }
    publish({ phase: "paused", compositeMayBeFrozen: true, tracked: false });
  }

  function updateFps(now: number): void {
    if (fpsWindowStart === null) {
      fpsWindowStart = now;
      fpsFrames = 0;
      return;
    }
    fpsFrames += 1;
    const elapsed = now - fpsWindowStart;
    if (elapsed < ORCHESTRATOR.FPS_WINDOW_MS) return;
    quality = stepQuality(quality, { fps: (fpsFrames * 1000) / elapsed, now });
    fpsWindowStart = now;
    fpsFrames = 0;
  }

  function buildRenderInput(now: number, face: GestureInput["face"], hands: GestureInput["hands"]): RenderInput {
    const slots = renderInput.hands;
    slots.length = 0;
    for (let i = 0; i < hands.length; i++) {
      const hand = hands[i]!;
      let slot = renderHandSlots[i];
      if (!slot) {
        slot = { id: 0, landmarks: hand.smoothed };
        renderHandSlots.push(slot);
      }
      slot.id = hand.handId;
      slot.landmarks = hand.smoothed;
      slots.push(slot);
    }
    renderInput.nowMs = now;
    renderInput.reducedMotion = reducedMotion();
    renderInput.face = face ? face.points : null;
    // Gesture_Mode draws Ghost too; without a tracked face (Face_Model still
    // loading or face lost) the Ghost visual shows its face-loss presentation (Requirement 4.6).
    renderInput.ghost = activeEffect === "ghost" || activeEffect === "gesture" ? effects.ghost : null;
    if (activeEffect === "spell") {
      renderInput.fireball = effects.fireball;
    } else if (activeEffect === "gesture") {
      // A sent Combo_Release hides the in-canvas projectile: the
      // Cross_Screen_Animation is the only travelling Fireball (M3.2 Requirement 3.3).
      renderInput.fireball = effects.fireball.state === "released" && releaseSent ? null : effects.fireball;
    } else {
      renderInput.fireball = null;
    }
    renderInput.shield = activeEffect === "spell" ? effects.shield : null;
    renderInput.faceFilter = engineFilterOf(faceFilter);
    return renderInput;
  }

  // Latest tracking-stage output, read by the render stage of the same tick.
  let stageHands: GestureInput["hands"] = NO_HANDS;
  let stageFace: GestureInput["face"] = null;
  // Reused per tick: an inference error caught inside the scheduler's runner.
  const inference: { failed: boolean; cause: unknown } = { failed: false, cause: undefined };

  /**
   * Scheduler runner. An inference error is recorded for the tracking stage
   * instead of propagating, so the scheduler still returns this tick's render
   * delta; the failed model reports `busy` (not advanced, frame dropped) and
   * no further model runs in this tick.
   */
  function runInference(source: HTMLVideoElement, model: TrackingModel, timestampMs: number): ProcessFrameStatus {
    if (inference.failed) return "busy";
    try {
      return tracking.processFrame(model, source, timestampMs);
    } catch (cause: unknown) {
      inference.failed = true;
      inference.cause = cause;
      return "busy";
    }
  }

  /**
   * Tracking stage: inference, hand identities, gestures and gesture routing.
   * Sets `stageHands` / `stageFace`. Not called after a tracking failure.
   */
  function trackingStage(source: HTMLVideoElement, now: number): void {
    const models = inferenceModelList();
    // Kept bounded; hand loss is dispatched from Gesture_Engine events only.
    tracking.drainExpiredHandIds();
    stageHands = models.includes("hand") ? tracking.getLatestHands().hands : NO_HANDS;
    stageFace = models.includes("face") ? tracking.getLatestFace().face : null;
    const lock = fireballLockOf(effects.fireball);
    const fireballState = effects.fireball.state;
    const frameAspect = source.videoWidth > 0 && source.videoHeight > 0 ? source.videoWidth / source.videoHeight : 1;
    const step = stepGestures(
      gesture,
      { hands: stageHands, face: stageFace, activeEffect: engineEffectOf(activeEffect), fireballState, fireballLock: lock, frameAspect },
      now,
    );
    gesture = step.state;
    effects = routeGestureEvents(effects, step, lock, fireballState, routingOptions());
  }

  /**
   * Requirement 15.4 for the tracking stage: tracking stops (pending loads
   * cancelled, published landmarks dropped), every tracked hand ends through
   * the normal routing so a Gesture_Driven_Sequence ends and a gesture-raised
   * Shield lowers exactly as on hand loss, while Manual_Sequences, rendering
   * and the Fallback_Controls keep working. Never logs the cause.
   */
  function enterTrackingFailed(cause: unknown, now: number): void {
    trackingFailed = true;
    loadGeneration += 1;
    tracking.cancelPendingLoads();
    tracking.pause();
    stageHands = NO_HANDS;
    stageFace = null;
    flushGestures(now);
    publish({
      error: { kind: "tick-failed", component: "tracking", cause },
      models: "idle",
      failedModels: NO_MODELS,
      tracked: false,
    });
  }

  function tick(source: HTMLVideoElement): void {
    const tickStartedAt = clock();
    const models = inferenceModelList();
    const tier = getQualityTier(quality);
    inference.failed = false;
    inference.cause = undefined;
    // Frame identity (M4.3 O1) and frame times on effect time (O2). Frame times are on the raw
    // performance.now() base; subtracting the paused total is the same offset `effectNow` applies.
    const latestFrame = frameClock.latest();
    const frame = frameClock.supported && latestFrame.frameId > 0 ? latestFrame : null;
    if (frame) frameTime.frameTimeMs = frame.frameTimeMs - pausedTotalMs;
    const t = scheduler.tick({
      source,
      models,
      cadence: tier,
      run: (model, timestampMs) => runInference(source, model, timestampMs),
      frameId: frame ? frame.frameId : null,
      frameTime: frame ? frameTime : null,
    });
    const now = t.now;

    summonBlocked = readSummonBlocked();
    const fireballBefore = effects.fireball.state;
    if (!trackingFailed && (trackingEnabled || faceFilter !== "off")) {
      // A throw from `enterTrackingFailed` itself propagates and stops the whole loop.
      if (inference.failed) {
        enterTrackingFailed(inference.cause, now);
      } else {
        try {
          trackingStage(source, now);
        } catch (cause: unknown) {
          enterTrackingFailed(cause, now);
        }
      }
    }
    const hands = stageHands;
    const face = stageFace;
    if (activeEffect === "gesture" && fireballBefore === "charging" && effects.fireball.state === "released") {
      onComboRelease();
    }
    warmFaceIfTransformed();
    if (activeEffect === "spell" || activeEffect === "gesture") {
      const ticked = reduceFireball(effects.fireball, { type: "tick", now }, fireballTiming()).context;
      if (ticked !== effects.fireball) effects = { ...effects, fireball: ticked };
    }
    if (effects.fireball.state !== "released") releaseSent = false;

    updateFps(now);
    applyQualityTier(now);

    const rendered = render.render(buildRenderInput(now, face, hands), t.deltaMs) !== false;
    recordTiming(t, frame, tickStartedAt, rendered, source, hands, face);
    publish({ tracked: activeEffect === "ghost" ? face !== null : hands.length > 0, ...effectStatePatch(now) });
  }

  // Reused per tick: the scheduler frame times, the collector input and the frame-tap sample (M4.3).
  const frameTime = { frameTimeMs: Number.NaN };
  const timing = {
    now: 0,
    newFrame: false,
    hand: null as unknown as TickResult["hand"],
    face: null as unknown as TickResult["face"],
    frameId: null as number | null,
    presentedFrames: 0,
    tickMs: 0,
    rendered: true,
    pipelineLatencyMs: Number.NaN,
    latencyUnavailable: false,
    frameTimeOrigin: null as VideoFrameInfo["frameTimeOrigin"],
    videoTextureUploads: Number.NaN,
  };
  const tapSample = {
    tick: null as unknown as TickResult,
    frame: null as VideoFrameInfo | null,
    tickMs: 0,
    rendered: true,
    pipelineLatencyMs: Number.NaN,
    latencyUnavailable: false,
    hands: NO_HANDS,
    face: null as GestureInput["face"],
    activeEffect,
    qualityTier: getQualityTier(quality).name,
    qualityMode: quality.mode as QualityMode,
    frameWidth: 0,
    frameHeight: 0,
    renderStats: null as RenderEngineStats | null,
  };

  /**
   * Per-tick timings for the Diagnostics_Collector and the frame tap (M4.3
   * design). Pipeline_Latency is the difference of two raw `performance.now()`
   * times, so it needs no effect-time conversion; the frame clock restarts on
   * resume, so a sample never spans the Paused_State.
   */
  function recordTiming(
    t: TickResult,
    frame: VideoFrameInfo | null,
    tickStartedAt: number,
    rendered: boolean,
    source: HTMLVideoElement,
    hands: GestureInput["hands"],
    face: GestureInput["face"],
  ): void {
    const endedAt = clock();
    const modelRan = t.hand.status === "ran" || t.face.status === "ran";
    let latencyMs = Number.NaN;
    let latencyUnavailable = false;
    if (frame && modelRan && rendered) {
      if (Number.isFinite(frame.frameTimeMs)) latencyMs = Math.max(0, endedAt - frame.frameTimeMs);
      else latencyUnavailable = true;
    }
    const stats = render.getStats?.() ?? null;
    timing.now = t.now;
    timing.newFrame = t.newFrame;
    timing.hand = t.hand;
    timing.face = t.face;
    timing.frameId = t.frameId;
    timing.presentedFrames = frame ? frame.presentedFrames : 0;
    timing.tickMs = Math.max(0, endedAt - tickStartedAt);
    timing.rendered = rendered;
    timing.pipelineLatencyMs = latencyMs;
    timing.latencyUnavailable = latencyUnavailable;
    timing.frameTimeOrigin = frame ? frame.frameTimeOrigin : null;
    timing.videoTextureUploads = stats ? stats.videoTextureUploads : Number.NaN;
    diagnostics.recordTick(timing, source.videoWidth, source.videoHeight);
    if (frameTap === null) return;
    tapSample.tick = t;
    tapSample.frame = frame;
    tapSample.tickMs = timing.tickMs;
    tapSample.rendered = rendered;
    tapSample.pipelineLatencyMs = latencyMs;
    tapSample.latencyUnavailable = latencyUnavailable;
    tapSample.hands = hands;
    tapSample.face = face;
    tapSample.activeEffect = activeEffect;
    tapSample.qualityTier = getQualityTier(quality).name;
    tapSample.qualityMode = quality.mode;
    tapSample.frameWidth = source.videoWidth;
    tapSample.frameHeight = source.videoHeight;
    tapSample.renderStats = stats;
    const tap = frameTap;
    try {
      tap.onTick(tapSample);
    } catch (cause: unknown) {
      // A failing dev tap is removed; it never reaches the loop error paths.
      if (frameTap === tap) frameTap = null;
      try {
        tap.onRemoved?.(cause);
      } catch {
        // Ignored: the tap is already removed.
      }
    }
  }


  function onFrame(): void {
    frameHandle = null;
    if (snapshot.phase !== "running" || !video) return;
    try {
      tick(video);
    } catch (cause: unknown) {
      cancelFrame();
      diagnostics.setCaptureState("error");
      publish({ phase: "error", error: { kind: "tick-failed", component: "render", cause }, tracked: false });
      return;
    }
    requestFrame();
  }

  const api: PlaygroundOrchestrator = {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    start(nextVideo) {
      const phase = snapshot.phase;
      if (phase === "running" || phase === "paused" || phase === "disposed") return;
      video = nextVideo;
      trackingFailed = false;
      resetTimingBaseline();
      appliedTier = null;
      applyQualityTier(effectNow());
      loadModels();
      // The camera loop exists again: restore the selected filter's visuals (M5.1).
      filterVisuals?.activate(faceFilter);
      publish({ error: null, pausedNotice: false });
      if (isPageHidden()) {
        enterPaused();
        return;
      }
      tracking.resume();
      render.resume();
      frameClock.start(nextVideo as VideoFrameCallbackSource);
      diagnostics.setCaptureState("active");
      publish({ phase: "running", compositeMayBeFrozen: false });
      requestFrame();
    },

    stop() {
      if (snapshot.phase === "disposed") return;
      cancelFrame();
      supersedeLoads();
      // The Face_Model warms again only on the next Camera_Session's first Ghost transform.
      faceWarm = false;
      // Drops hand identities, smoothing history and published landmarks, so
      // a restart cannot see the old session's hands (Requirement 15.5).
      // `start` resumes it.
      tracking.pause();
      // Closes every MediaPipe task instance now (the release runs before the
      // call's first await), so a stopped camera leaves none (Requirement
      // 15.3). `start` reloads the Active_Effect's models; the WASM fileset
      // stays cached in the Tracking_Engine.
      tracking.setActiveModels(NO_MODELS).then(refreshDelegates, () => undefined);
      // The Render_Engine keeps its resources across a camera stop, so release the filter's now (M5.1).
      filterVisuals?.activate("off");
      frameClock.stop();
      video = null;
      const stoppedAt = effectNow();
      resetEffects(stoppedAt);
      thawEffectTime();
      resetTimingBaseline();
      diagnostics.clearCamera();
      if (snapshot.phase !== "idle") diagnostics.setCaptureState("stopped");
      publish({
        ...effectStatePatch(stoppedAt),
        phase: "idle",
        models: "idle",
        failedModels: NO_MODELS,
        tracked: false,
        compositeMayBeFrozen: false,
        pausedNotice: false,
        error: null,
      });
      trackingFailed = false;
    },

    setPageHidden(hidden) {
      const phase = snapshot.phase;
      if (hidden && phase === "running") {
        enterPaused();
      } else if (!hidden && phase === "paused") {
        thawEffectTime();
        // A failed tracking stage stays stopped until `retryTracking`.
        if (!trackingFailed) tracking.resume();
        render.resume();
        if (video) frameClock.start(video as VideoFrameCallbackSource);
        resetTimingBaseline();
        diagnostics.setCaptureState("active");
        const resumedAt = effectNow();
        flushGestures(resumedAt);
        publish({ phase: "running", compositeMayBeFrozen: false, pausedNotice: true, ...effectStatePatch(resumedAt) });
        requestFrame();
      }
    },

    dismissPausedNotice() {
      publish({ pausedNotice: false });
    },

    dismissStrugglingNotice() {
      if (!snapshot.strugglingNotice) return;
      strugglingDismissed = true;
      publish({ strugglingNotice: false });
    },

    setQualitySelection(selection) {
      if (snapshot.phase === "disposed") return;
      const now = effectNow();
      if (selection === "auto") {
        if (quality.mode === "auto") return;
        quality = setQualityAuto(quality);
      } else {
        const index = QUALITY_TIERS.findIndex((tier) => tier.name === selection);
        if (index < 0) return;
        if (quality.mode === "manual" && quality.tierIndex === index) return;
        quality = setQualityManual(quality, index, now);
      }
      // Same path as an automatic change: Render_Scale, effect quality,
      // diagnostics history and the struggling flag (cleared with the windows).
      applyQualityTier(now);
      // Covers a mode change that keeps the tier (silent otherwise).
      publish({ qualityMode: quality.mode });
    },

    setActiveEffect(next) {
      const phase = snapshot.phase;
      if (phase === "disposed" || next === activeEffect) return;
      const previous = activeEffect;
      const switchedAt = effectNow();
      if (previous === "gesture") {
        // Leaving Gesture_Mode: a pending Face_Model warm-up is superseded
        // and the warm face is released unless the next Effect needs it.
        supersedeLoads();
        faceWarm = false;
      }
      resetEffectOnChange(previous, switchedAt);
      options.visuals?.activate(next);
      activeEffect = next;
      renderInput.activeEffect = engineEffectOf(next);
      publish({ activeEffect: next, tracked: false, ...effectStatePatch(switchedAt) });
      // After a tracking failure nothing is loaded until `retryTracking`.
      // With tracking off nothing is loaded, and `loadModels` would return early.
      if (phase === "idle" || trackingFailed || !trackingEnabled) {
        releaseUnneededModels();
      } else {
        loadModels();
      }
    },

    resetCombo() {
      if (snapshot.phase === "disposed" || activeEffect !== "gesture") return;
      const now = effectNow();
      resetFireball(now);
      publish(effectStatePatch(now));
    },

    setTrackingEnabled(enabled) {
      const phase = snapshot.phase;
      if (phase === "disposed" || enabled === trackingEnabled) return;
      trackingEnabled = enabled;
      if (enabled) {
        publish({ trackingEnabled: true });
        // Without a camera loop `start` loads; after a tracking failure `retryTracking` does.
        if ((phase === "running" || phase === "paused") && !trackingFailed) loadModels();
        return;
      }
      supersedeLoads();
      faceWarm = false;
      // Closes every task instance now (the release runs before the call's first await). An
      // active Face_Filter keeps face tracking (M5.1 Decision 3); it is reloaded below.
      const loop = phase === "running" || phase === "paused";
      // Without a camera loop nothing loads; `start` loads the filter's face model later.
      tracking.setActiveModels(faceFilter !== "off" && loop && !trackingFailed ? loadedModelList() : NO_MODELS).then(refreshDelegates, () => undefined);
      stageHands = NO_HANDS;
      stageFace = null;
      const now = effectNow();
      // Tracked hands end through the normal routing, so a Gesture_Driven_Sequence
      // ends and a gesture-raised Shield lowers as on hand loss; then the gesture state is empty.
      flushGestures(now);
      gesture = createGestureState();
      if (activeEffect === "gesture") {
        // Combo_Reset and Ghost back to neutral (Requirement 6.3).
        resetFireball(now);
        effects = { ...effects, ghost: reduceGhost(effects.ghost, { type: "reset", reason: "effectDeactivated", now }).context };
      }
      publish({
        trackingEnabled: false,
        models: "idle",
        failedModels: NO_MODELS,
        tracked: false,
        ...effectStatePatch(now),
      });
      if (faceFilter !== "off" && loop && !trackingFailed) loadModels();
    },

    retryTracking() {
      const phase = snapshot.phase;
      if (phase !== "running" && phase !== "paused") return false;
      // Tracking off loads nothing; turning it on is the way back (Requirement 7.2).
      // An active Face_Filter still loads face tracking (M5.1), so its load can be retried.
      if (!trackingEnabled && faceFilter === "off") return false;
      if (!trackingFailed && snapshot.models !== "error") return false;
      if (trackingFailed) {
        trackingFailed = false;
        // Resumed on show when paused (`setPageHidden`).
        if (phase === "running") tracking.resume();
        gesture = createGestureState();
        publish({ error: null });
      }
      loadModels();
      return true;
    },

    setFaceFilter(next) {
      const phase = snapshot.phase;
      if (phase === "disposed" || !isFaceFilterId(next)) return;
      if (next === faceFilter) {
        // Re-selecting the failed filter is a retry with the same id.
        if (snapshot.faceFilterError) api.retryFaceFilter();
        return;
      }
      faceFilter = next;
      renderInput.faceFilter = engineFilterOf(next);
      const loop = phase === "running" || phase === "paused";
      // Published before activation: a synchronous visual failure reports during `activate`
      // and must not be cleared afterwards.
      publish({ faceFilter: next, faceFilterError: false });
      if (loop) filterVisuals?.activate(next);
      if (!trackingEnabled && next === "off") {
        // Nothing needs a model any more: cancel a pending face load (its instance is
        // closed when it resolves) and release a loaded one.
        stageFace = null;
        supersedeLoads();
        releaseUnneededModels();
        if (loop) publish({ models: "idle", failedModels: NO_MODELS });
      } else if (!loop || trackingFailed) {
        releaseUnneededModels();
      } else {
        loadModels();
      }
    },
    retryFaceFilter() {
      const phase = snapshot.phase;
      if (phase === "disposed" || faceFilter === "off") return false;
      publish({ faceFilterError: false });
      if (phase === "running" || phase === "paused") {
        // A failed visual was unregistered: re-create it under the same id.
        filterVisuals?.activate("off");
        filterVisuals?.activate(faceFilter);
      }
      if (trackingFailed || snapshot.models === "error") api.retryTracking();
      return true;
    },
    reportFaceFilterError() {
      // The cause stays with the isolated switcher; it is never logged here.
      if (snapshot.phase === "disposed" || faceFilter === "off") return;
      publish({ faceFilterError: true });
    },
    getEffects: () => effects,

    // Read-only view: the write side stays inside the orchestrator.
    diagnostics: {
      getSnapshot: () => diagnostics.getSnapshot(),
      getQualityTierHistory: () => diagnostics.getQualityTierHistory(),
    },

    setCameraSettings(settings) {
      if (snapshot.phase === "disposed") return;
      diagnostics.setCameraSettings(settings);
    },
    setLongTasksSupported(supported) {
      diagnostics.setLongTasksSupported(supported);
    },
    recordLongTask(durationMs) {
      diagnostics.recordLongTask(durationMs);
    },
    setFrameTap(tap) {
      frameTap = snapshot.phase === "disposed" ? null : tap;
    },

    dispatchFallback(id) {
      const phase = snapshot.phase;
      if (phase !== "running" && phase !== "paused") return false;
      if (!isFallbackControlOf(activeEffect, id)) return false;
      const now = effectNow();
      const result = applyFallback(effects, id, now);
      if (!result.accepted) return false;
      effects = result.effects;
      warmFaceIfTransformed();
      publish(effectStatePatch(now));
      return true;
    },

    dispose() {
      if (snapshot.phase === "disposed") return;
      cancelFrame();
      // A load resolving after dispose is ignored here and closed by the
      // Tracking_Engine; the engine owner releases the loaded models.
      supersedeLoads();
      faceWarm = false;
      frameClock.stop();
      frameTap = null;
      filterVisuals?.dispose?.();
      video = null;
      publish({ phase: "disposed", tracked: false, compositeMayBeFrozen: false, pausedNotice: false });
      listeners.clear();
    },
  };
  return api;
}
