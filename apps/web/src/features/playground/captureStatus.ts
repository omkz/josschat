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
import type { ActiveEffectId, LoopPhase, OrchestratorSnapshot } from "./orchestrator";

export const EFFECT_LABELS: Readonly<Record<ActiveEffectId, string>> = Object.freeze({
  ghost: EFFECT_DEFINITIONS.ghost.label,
  spell: EFFECT_DEFINITIONS.spell.label,
});

const TRACKING_SUBJECT: Readonly<Record<ActiveEffectId, string>> = Object.freeze({
  ghost: "Face",
  spell: "Hand",
});

/** One-line tracking status for the Active_Effect, or null when no loop is running. */
export function describeTracking(
  snapshot: Pick<OrchestratorSnapshot, "phase" | "activeEffect" | "models" | "tracked">,
): string | null {
  const subject = TRACKING_SUBJECT[snapshot.activeEffect];
  if (snapshot.phase === "idle" || snapshot.phase === "disposed") return null;
  if (snapshot.phase === "paused") return "Tracking paused.";
  if (snapshot.phase === "error") return "Tracking stopped.";
  switch (snapshot.models) {
    case "idle":
    case "loading":
      return "Loading tracking models.";
    case "error":
      return "Tracking models could not be loaded. Gesture control is unavailable.";
    case "ready":
      return snapshot.tracked ? `${subject} tracked.` : `No ${subject.toLowerCase()} detected.`;
  }
}

export const PAUSED_STATE_LABEL = "Paused";
export const PAUSED_STATE_MESSAGE =
  "Rendering and tracking are paused while this tab is hidden. The camera stays on.";
/** Shown once the page is visible again after the Paused_State (Requirement 6.7). */
export const RESUMED_NOTICE = "Rendering and tracking were paused while the tab was hidden.";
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
