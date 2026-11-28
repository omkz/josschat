/**
 * Pure mapping from Camera_Controller state and error to user-facing text and
 * control availability (Requirements 2.3 to 2.6, 2.10). No Svelte, no DOM.
 */
import type { CameraError, CameraErrorReason, CameraState } from "../../engines/camera/cameraController";

/** Which start-type control the Playground shows. */
export type CameraPrimaryAction = "start" | "retry" | null;

export type CameraStatusTone = "neutral" | "pending" | "ok" | "error";

export interface CameraStatusView {
  /** Short state name, always shown (Requirement 2.10). */
  readonly stateLabel: string;
  /** Explanation or error message for the current state. */
  readonly message: string;
  readonly tone: CameraStatusTone;
  /** `start` while idle/stopped, `retry` after a recoverable failure, `null` otherwise. */
  readonly primaryAction: CameraPrimaryAction;
  /** Stop is offered while a request is pending or the camera is active (2.7, 2.15). */
  readonly canStop: boolean;
  /** Text for the polite live region (Requirement 14.8). */
  readonly announcement: string;
}

const STATE_LABELS: Readonly<Record<CameraState, string>> = {
  idle: "Idle",
  requesting: "Requesting access",
  active: "Active",
  denied: "Denied",
  unavailable: "Unavailable",
  lost: "Lost",
  stopped: "Stopped",
};

interface ErrorCopy {
  readonly message: string;
  readonly retry: boolean;
}

const ERROR_COPY: Readonly<Record<CameraErrorReason, ErrorCopy>> = {
  "permission-denied": {
    message:
      "Camera access was denied. To re-enable it, open the site settings next to the address bar, " +
      "set Camera to Allow for this site, then select Retry.",
    retry: true,
  },
  "no-device": {
    message: "No camera found. Connect a camera, then select Retry.",
    retry: true,
  },
  busy: {
    message:
      "The camera could not start. It may be in use by another app or browser tab. " +
      "Close the other app, then select Retry.",
    retry: true,
  },
  "insecure-origin": {
    message: "Camera access requires HTTPS. Open this page over an https:// address or on localhost.",
    // Retrying on the same insecure origin cannot succeed.
    retry: false,
  },
  unsupported: {
    message: "This browser does not support camera access. Use a current version of Chrome.",
    retry: false,
  },
  failed: {
    message: "The camera failed to start. Select Retry to try again.",
    retry: true,
  },
};

export function describeCameraStatus(state: CameraState, error: CameraError | null): CameraStatusView {
  const stateLabel = STATE_LABELS[state];
  const build = (
    message: string,
    tone: CameraStatusTone,
    primaryAction: CameraPrimaryAction,
    canStop: boolean,
  ): CameraStatusView => ({
    stateLabel,
    message,
    tone,
    primaryAction,
    canStop,
    announcement: `Camera ${stateLabel.toLowerCase()}. ${message}`,
  });

  switch (state) {
    case "idle":
      return build("The camera is off. Start it to see your preview. Video stays on this device.", "neutral", "start", false);
    case "requesting":
      return build("Waiting for camera permission. Answer the browser prompt to continue.", "pending", null, true);
    case "active":
      return build("The camera is on. Video stays on this device.", "ok", null, true);
    case "stopped":
      return build("The camera is stopped and released.", "neutral", "start", false);
    case "lost":
      return build(
        "The camera stopped unexpectedly, for example because it was disconnected. Select Retry to start it again.",
        "error",
        "retry",
        false,
      );
    case "denied":
    case "unavailable": {
      // The controller always sets an error in these states; fall back defensively.
      const copy = ERROR_COPY[error?.reason ?? (state === "denied" ? "permission-denied" : "failed")];
      return build(copy.message, "error", copy.retry ? "retry" : null, false);
    }
  }
}
