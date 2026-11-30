/**
 * Combines the Camera_Controller view with the orchestrator loop phase so the
 * Paused_State and the Stopped_State have distinct wording (Requirement 6.14).
 * Pure: no Svelte, no DOM.
 *
 * - Paused_State: camera `active`, loop `paused` (page hidden). Rendering and
 *   tracking are paused; the camera stays on.
 * - Stopped_State: camera `stopped` (user stop). The camera is off and released.
 */
import type { CameraState } from "../../engines/camera/cameraController";
import type { CameraStatusView } from "./cameraStatus";
import { EFFECT_DEFINITIONS } from "./effects";
import type { TrackingModel } from "../../engines/tracking/trackingEngine";
import type { ActiveEffectId, LoopPhase, OrchestratorSnapshot } from "./orchestrator";

export const EFFECT_LABELS: Readonly<Record<ActiveEffectId, string>> = Object.freeze({
  none: EFFECT_DEFINITIONS.none.label,
  ghost: EFFECT_DEFINITIONS.ghost.label,
  spell: EFFECT_DEFINITIONS.spell.label,
  gesture: EFFECT_DEFINITIONS.gesture.label,
});

const TRACKING_SUBJECT: Readonly<Record<ActiveEffectId, string>> = Object.freeze({
  // Unused: the None effect runs no tracking and reports "Tracking off." instead.
  none: "",
  ghost: "Face",
  spell: "Hand",
  gesture: "Hand",
});

const MODEL_NAMES: Readonly<Record<TrackingModel, string>> = Object.freeze({
  face: "face",
  hand: "hand",
});

/**
 * Model-load error text naming the failed models (Requirement 4.9). Without
 * names (unknown failure) it falls back to a generic sentence.
 */
export function describeModelLoadError(failedModels: readonly TrackingModel[] = []): string {
  if (failedModels.length === 0) return "Tracking models could not be loaded. Gesture control is unavailable.";
  const names = failedModels.map((m) => MODEL_NAMES[m]).join(" and ");
  const noun = failedModels.length === 1 ? "model" : "models";
  return `The ${names} tracking ${noun} could not be loaded. Gesture control is unavailable.`;
}

/** Shown and announced when the tracking stage threw (Requirement 15.4); rendering and the effect buttons keep working. */
export const TRACKING_ERROR_MESSAGE =
  "Tracking stopped after an unexpected error. Gesture control is unavailable; the effect buttons still work.";

/** Polite announcement when a retry of tracking or of the model load starts. */
export const TRACKING_RETRY_ANNOUNCEMENT = "Loading tracking models again.";

/** True while a camera loop exists but tracking is unavailable and `retryTracking` applies. */
export function canRetryTracking(
  cameraState: CameraState,
  snapshot: Pick<OrchestratorSnapshot, "phase" | "models" | "error">,
): boolean {
  if (cameraState !== "active") return false;
  if (snapshot.phase !== "running" && snapshot.phase !== "paused") return false;
  return snapshot.models === "error" || snapshot.error?.component === "tracking";
}

/** One-line tracking status for the Active_Effect, or null when no loop is running. */
export function describeTracking(
  snapshot: Pick<OrchestratorSnapshot, "phase" | "activeEffect" | "models" | "tracked"> &
    Partial<Pick<OrchestratorSnapshot, "failedModels" | "error">>,
): string | null {
  const subject = TRACKING_SUBJECT[snapshot.activeEffect];
  if (snapshot.phase === "idle" || snapshot.phase === "disposed") return null;
  if (snapshot.phase === "paused") return "Tracking paused.";
  if (snapshot.activeEffect === "none") return "Tracking off.";
  if (snapshot.phase === "error" || snapshot.error?.component === "tracking") return "Tracking stopped.";
  switch (snapshot.models) {
    case "idle":
    case "loading":
      return "Loading tracking models.";
    case "error":
      return describeModelLoadError(snapshot.failedModels);
    case "ready":
      return snapshot.tracked ? `${subject} tracked.` : `No ${subject.toLowerCase()} detected.`;
  }
}

export const PAUSED_STATE_LABEL = "Paused";
export const PAUSED_STATE_MESSAGE =
  "Rendering and tracking are paused while this tab is hidden. The camera stays on.";
/** Shown once the page is visible again after the Paused_State (Requirement 6.7). */
export const RESUMED_NOTICE = "Rendering and tracking were paused while the tab was hidden.";
/**
 * Shown and announced while the lowest Quality_Tier is active and FPS stays
 * below the degrade threshold (Requirement 13.6). States the fact only; no
 * lower setting exists to offer.
 */
export const STRUGGLING_NOTICE =
  "This device is struggling to keep up. Quality is already at the lowest setting, so the preview may run slowly.";
export const LOOP_ERROR_MESSAGE =
  "Rendering and tracking stopped after an unexpected error. Stop the camera and start it again to retry.";

/** True only in the Paused_State: the camera is live but the loop is paused. */
export function isPausedState(cameraState: CameraState, phase: LoopPhase): boolean {
  return cameraState === "active" && phase === "paused";
}

export function describeCaptureStatus(
  camera: CameraStatusView,
  cameraState: CameraState,
  phase: LoopPhase,
): CameraStatusView {
  if (!isPausedState(cameraState, phase)) return camera;
  return {
    ...camera,
    stateLabel: PAUSED_STATE_LABEL,
    message: PAUSED_STATE_MESSAGE,
    tone: "pending",
    announcement: `Camera on, ${PAUSED_STATE_LABEL.toLowerCase()}. ${PAUSED_STATE_MESSAGE}`,
  };
}
