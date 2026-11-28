import { GESTURE } from "../gestures/constants";

/**
 * Tracking constants. Values marked PROVISIONAL need real-device tuning
 * (Requirement 18) before they are considered final.
 */
export const TRACKING = {
  /** HandLandmarkerOptions.numHands */
  NUM_HANDS: 2,
  /** PROVISIONAL, HandLandmarkerOptions.minHandDetectionConfidence */
  MIN_HAND_DETECTION_CONFIDENCE: 0.5,
  /** PROVISIONAL, HandLandmarkerOptions.minHandPresenceConfidence */
  MIN_HAND_PRESENCE_CONFIDENCE: 0.5,
  /** PROVISIONAL, HandLandmarkerOptions.minTrackingConfidence */
  MIN_TRACKING_CONFIDENCE: 0.5,
  /** FaceLandmarkerOptions.numFaces */
  NUM_FACES: 1,
} as const;

/**
 * One-euro filter parameters for landmark smoothing (Requirement 4.8), see
 * `landmarkFilter.ts`. Units: cutoffs in Hz, `BETA` in 1 / (normalized units),
 * applied to speeds in normalized units per second.
 *
 * Tuning procedure (Casiez et al., "1€ Filter", CHI 2012): with `BETA = 0`,
 * lower `MIN_CUTOFF_HZ` until a stationary hand/face stops jittering; then
 * raise `BETA` until fast motion no longer lags visibly. The values below are
 * PROVISIONAL starting points and need real-device tuning (Requirement 18).
 */
export const SMOOTHING = {
  HAND: {
    /** PROVISIONAL. Cutoff at rest; lower = less jitter, more lag. */
    MIN_CUTOFF_HZ: 1.0,
    /** PROVISIONAL. Cutoff gain per unit speed; hands move fast for gestures. */
    BETA: 20,
    /** PROVISIONAL. Cutoff for the derivative estimate (paper default 1 Hz). */
    DERIVATIVE_CUTOFF_HZ: 1.0,
  },
  FACE: {
    /** PROVISIONAL. Face anchors need steadier rest positions than hands. */
    MIN_CUTOFF_HZ: 0.8,
    /** PROVISIONAL. Heads move slower than hands, so less speed adaptation. */
    BETA: 10,
    /** PROVISIONAL. Cutoff for the derivative estimate (paper default 1 Hz). */
    DERIVATIVE_CUTOFF_HZ: 1.0,
  },
  /**
   * PROVISIONAL. A gap between samples longer than this resets the filter, so
   * a reacquired face/hand starts from its new position instead of being
   * dragged from stale history. Matches the hand-id loss grace period.
   */
  RESET_AFTER_GAP_MS: GESTURE.LOSS_GRACE_MS,
  /** MediaPipe HandLandmarker landmark count. */
  HAND_POINT_COUNT: 21,
  /** MediaPipe FaceLandmarker landmark count (with iris refinement). */
  FACE_POINT_COUNT: 478,
} as const;

/**
 * Same-origin Model_Asset locations (Requirement 4.1). Files are placed in
 * `apps/web/public/models/` by `pnpm setup:models` and served by Vite from
 * `/models/`. Nothing is fetched from a CDN at runtime.
 */
export const MODEL_ASSETS = {
  /** Directory holding `vision_wasm_internal.js` and `.wasm`. */
  WASM_BASE_PATH: "/models/wasm",
  HAND_LANDMARKER_PATH: "/models/hand_landmarker.task",
  FACE_LANDMARKER_PATH: "/models/face_landmarker.task",
} as const;
