/**
 * Coordinated live-region announcer for the Playground (Requirement 14.8).
 * Pure: no Svelte, no DOM, no timers. The clock is passed into `step`, and
 * `step` returns when it wants to be called again, so the view owns the one
 * timer and the tests drive time directly.
 *
 * Two regions, both always present in the DOM so assistive technology
 * registers them before their content changes:
 * - polite (`role="status"`): camera state and errors, Paused_State and
 *   resume, tracking-model load failure (naming the failed models) and its
 *   retry, tracking tracked/lost, and the device-struggling notice
 *   (Requirement 13.6) when the condition starts;
 * - assertive (`role="alert"`): only the failures that stop the preview or
 *   gesture control without user action: the loop error, a tracking-stage
 *   failure, a render error and the WebGL context-loss recovery status
 *   (Requirement 6.8), which the restore result or the timeout error replaces. Assertive is justified there because the
 *   user may be gesturing at a preview or a tracker that has stopped. The visible error text has no live role of its own, so each
 *   error is announced once. The assertive region is cleared when no error
 *   is active, so the same error is announced again if it happens again.
 *
 * Tracking changes are debounced: a new tracked/lost value is announced only
 * after it has held for `TRACKING_SETTLE_MS` (a brief flicker is never
 * announced, and a flip back to the last announced value cancels it), and
 * tracking announcements are at least `TRACKING_MIN_INTERVAL_MS` apart.
 *
 * Effect states ("Fireball: charging. Shield: lowered.") are not announced
 * here. FallbackControls keeps its own polite line for them because they are
 * direct feedback to the user's gesture or button press, and folding them in
 * would make these camera/tracking announcements wait behind every reducer
 * transition. This module never emits effect-state text, so nothing is
 * announced twice.
 *
 * The first `step` records a baseline and announces nothing: the initial
 * state is already visible, and live regions are for changes.
 */
import type { CameraError, CameraState } from "../../engines/camera/cameraController";
import type { RenderErrorReason } from "../../engines/render/webgl";
import { describeCameraStatus } from "./cameraStatus";
import type { TrackingModel } from "../../engines/tracking/trackingEngine";
import {
  describeCaptureStatus,
  describeModelLoadError,
  describeTracking,
  isPausedState,
  LOOP_ERROR_MESSAGE,
  STRUGGLING_NOTICE,
  TRACKING_ERROR_MESSAGE,
  TRACKING_RETRY_ANNOUNCEMENT,
} from "./captureStatus";
import type { ActiveEffectId, LoopPhase, ModelStatus } from "./orchestrator";

export const ANNOUNCER_TIMING = Object.freeze({
  /** A tracked/lost change must persist this long before it is announced. */
  TRACKING_SETTLE_MS: 1000,
  /** Minimum gap between two tracking announcements. */
  TRACKING_MIN_INTERVAL_MS: 4000,
});

export const RESUMED_ANNOUNCEMENT = "The tab is visible again. Rendering and tracking resumed.";

/**
 * Visible and announced while the Render_Engine waits for a lost WebGL
 * context to be restored (Requirement 6.8). Cleared on restore; replaced by
 * the "context-lost" render error when the restore times out.
 */
export const RENDER_RECOVERING_MESSAGE =
  "Rendering stopped because the graphics context was lost. Trying to recover. The camera stays on.";

/** Label of the retry control shown after a failed context restore (Requirement 6.8). */
export const RENDER_RETRY_LABEL = "Retry rendering";

/** Visible and announced text for a render error. */
export function describeRenderError(reason: RenderErrorReason): string {
  if (reason === "webgl-unsupported") {
    return "WebGL not supported. This browser or device cannot show the camera preview and effects.";
  }
  if (reason === "context-lost") {
    return `Rendering failed. The graphics context could not be restored. Select ${RENDER_RETRY_LABEL} to try again, or reload the page.`;
  }
  return "Rendering failed. Reload the page to try again.";
}

export interface AnnouncerInput {
  readonly cameraState: CameraState;
  readonly cameraError: CameraError | null;
  readonly phase: LoopPhase;
  readonly activeEffect: ActiveEffectId;
  readonly models: ModelStatus;
  readonly tracked: boolean;
  readonly renderError: RenderErrorReason | null;
  /** True while the Render_Engine waits for a lost WebGL context to be restored (Requirement 6.8). */
  readonly renderRecovering?: boolean;
  /** Models named by a model-load failure (Requirement 4.9); empty or omitted when unknown. */
  readonly failedModels?: readonly TrackingModel[];
  /** True when the tracking stage threw and tracking stopped (Requirement 15.4). */
  readonly trackingFailed?: boolean;
  /** Snapshot `deviceStruggling` (Requirement 13.6); announced when it turns true. */
  readonly deviceStruggling?: boolean;
}

export interface AnnouncerStep {
  /**
   * New polite region text (`""` clears it), or null to leave it unchanged.
   * Never repeats the current text.
   */
  readonly polite: string | null;
  /** New assertive region text (`""` clears it), or null to leave it unchanged. */
  readonly assertive: string | null;
  /** Clock time at which `step` must run again even without an input change, or null. */
  readonly recheckAtMs: number | null;
}

export interface Announcer {
  step(input: AnnouncerInput, nowMs: number): AnnouncerStep;
}

interface TrackingMemory {
  /** Last announced value for the current Active_Effect, or null when none yet. */
  announced: boolean | null;
  announcedAtMs: number;
  /** Value that differs from `announced` and since when it has held. */
  pending: boolean | null;
  pendingSinceMs: number;
}

export function createAnnouncer(): Announcer {
  let initialized = false;
  let captureKey = "";
  let wasPaused = false;
  let modelErrorAnnounced = false;
  // Model-load error or tracking failure in the previous step; a change to loading means a retry.
  let trackingUnavailable = false;
  let trackingEffect: ActiveEffectId | null = null;
  let wasStruggling = false;
  const tracking: TrackingMemory = {
    announced: null,
    announcedAtMs: Number.NEGATIVE_INFINITY,
    pending: null,
    pendingSinceMs: 0,
  };
  let politeText = "";
  let assertiveText = "";

  function resetTracking(): void {
    tracking.announced = null;
    tracking.pending = null;
  }

  /** The debounced tracking announcement, if one is due; schedules the recheck otherwise. */
  function stepTracking(input: AnnouncerInput, nowMs: number, eligible: boolean): { text: string | null; recheck: number | null } {
    if (trackingEffect !== input.activeEffect) {
      // The tracking subject (face or hand) changed.
      trackingEffect = input.activeEffect;
      resetTracking();
    }
    if (input.cameraState !== "active" || input.models !== "ready" || input.phase === "idle" || input.phase === "error") {
      resetTracking();
      return { text: null, recheck: null };
    }
    if (!eligible) {
      // Paused_State: keep the last announced value, so an unchanged value is not repeated on resume.
      tracking.pending = null;
      return { text: null, recheck: null };
    }
    if (tracking.announced === input.tracked) {
      tracking.pending = null;
      return { text: null, recheck: null };
    }
    if (tracking.pending !== input.tracked) {
      tracking.pending = input.tracked;
      tracking.pendingSinceMs = nowMs;
    }
    const dueAt = Math.max(
      tracking.pendingSinceMs + ANNOUNCER_TIMING.TRACKING_SETTLE_MS,
      tracking.announcedAtMs + ANNOUNCER_TIMING.TRACKING_MIN_INTERVAL_MS,
    );
    if (nowMs < dueAt) return { text: null, recheck: dueAt };
    tracking.announced = input.tracked;
    tracking.announcedAtMs = nowMs;
    tracking.pending = null;
    return { text: describeTracking({ ...input, phase: "running", models: "ready" }), recheck: null };
  }

  return {
    step(input, nowMs) {
      const capture = describeCaptureStatus(
        describeCameraStatus(input.cameraState, input.cameraError),
        input.cameraState,
        input.phase,
      ).announcement;
      const paused = isPausedState(input.cameraState, input.phase);
      const loopLive = input.cameraState === "active" && (input.phase === "running" || input.phase === "paused");
      const modelError = loopLive && input.models === "error";
      const trackingFailed = loopLive && input.trackingFailed === true;
      const error =
        input.renderError !== null
          ? describeRenderError(input.renderError)
          : input.renderRecovering === true
            ? RENDER_RECOVERING_MESSAGE
            : input.phase === "error"
              ? LOOP_ERROR_MESSAGE
              : trackingFailed
                ? TRACKING_ERROR_MESSAGE
                : "";

      const politeParts: string[] = [];
      let assertive: string | null = null;

      if (!initialized) {
        initialized = true;
        captureKey = capture;
        wasPaused = paused;
        modelErrorAnnounced = modelError;
        trackingUnavailable = modelError || trackingFailed;
        trackingEffect = input.activeEffect;
        wasStruggling = loopLive && input.deviceStruggling === true;
        // A visible initial tracking value counts as known, but sets no interval.
        if (loopLive && input.phase === "running" && input.models === "ready") tracking.announced = input.tracked;
        assertiveText = error;
        return { polite: null, assertive: error === "" ? null : error, recheckAtMs: null };
      }

      if (capture !== captureKey) {
        const resumed = wasPaused && !paused && input.cameraState === "active" && input.phase === "running";
        captureKey = capture;
        politeParts.push(resumed ? RESUMED_ANNOUNCEMENT : capture);
      }
      wasPaused = paused;

      if (modelError && !modelErrorAnnounced) {
        politeParts.push(describeModelLoadError(input.failedModels));
      }
      modelErrorAnnounced = modelError;

      // A retry from a model-load error or a tracking failure (Requirements 4.9, 15.4). Also makes a
      // repeated failure with the same text announce again, since the polite text changed in between.
      if (trackingUnavailable && loopLive && !modelError && !trackingFailed && input.models === "loading") {
        politeParts.push(TRACKING_RETRY_ANNOUNCEMENT);
      }
      trackingUnavailable = modelError || trackingFailed;

      // Announced once per episode. When it ends while it is still the region text, the region is
      // cleared below so a later episode is announced again.
      const struggling = loopLive && input.deviceStruggling === true;
      const strugglingStarted = struggling && !wasStruggling;
      const strugglingEnded = !struggling && wasStruggling;
      wasStruggling = struggling;
      if (strugglingStarted) politeParts.push(STRUGGLING_NOTICE);

      const t = stepTracking(input, nowMs, input.phase === "running" && !trackingFailed);
      if (t.text !== null) politeParts.push(t.text);

      if (error !== assertiveText) {
        assertiveText = error;
        assertive = error;
      }

      const joined = politeParts.filter((p) => p !== "").join(" ");
      let polite: string | null = null;
      if (joined !== "" && joined !== politeText) {
        politeText = joined;
        polite = joined;
      } else if (joined === "" && strugglingEnded && politeText === STRUGGLING_NOTICE) {
        politeText = "";
        polite = "";
      }
      return { polite, assertive, recheckAtMs: t.recheck };
    },
  };
}
