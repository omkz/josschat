/**
 * Gesture constants, shared by the Gesture_Engine and the Tracking_Engine's
 * hand-identity resolution (which needs the same loss grace period so that
 * an expired hand id and an ended gesture agree in time).
 *
 * Values marked PROVISIONAL need real-device tuning (Requirement 18) before
 * they are considered final. This module must stay free of UI imports.
 */
export const GESTURE = {
  /** PROVISIONAL, per-pose enter threshold (Requirement 5.2). */
  ENTER_THRESHOLD: { openPalm: 0.6, fist: 0.6, victory: 0.6, shieldPose: 0.6 },
  /** PROVISIONAL, per-pose exit threshold, differs from enter (Requirement 5.2). */
  EXIT_THRESHOLD: { openPalm: 0.4, fist: 0.4, victory: 0.4, shieldPose: 0.4 },
  /** PROVISIONAL, minimum hold before a gesture-start is emitted. */
  MIN_HOLD_MS: 180,
  /** PROVISIONAL, hold below the exit threshold before a gesture-end is emitted. */
  EXIT_HOLD_MS: 120,
  /** PROVISIONAL, how long a hand may go unmatched before its id expires (Requirements 5.6, 5.7). */
  LOSS_GRACE_MS: 400,
  /** PROVISIONAL, normalized units per ms; caps palm-centre movement for hand-identity matching. */
  MAX_HAND_DISPLACEMENT_PER_MS: 0.0015,
} as const;

/**
 * PROVISIONAL Shield_Pose binding (Requirements 5.1, 10.4): index, middle, ring
 * and pinky extended with the thumb folded across the palm. It differs from
 * Open_Palm only by the thumb, from Victory_Gesture by the ring and pinky, and
 * from Fist by every finger, so the classifier can keep them mutually exclusive.
 * Remains provisional and untuned until the Requirement 18 real-device pass.
 */
export const SHIELD_POSE_BINDING = "fourFingersThumbTucked" as const;

/**
 * PROVISIONAL pose-classifier calibration. All lengths are in palm units: the
 * aspect-corrected wrist (0) to middle-finger MCP (9) distance, so scores do not
 * depend on hand size, distance to camera or in-plane rotation.
 */
export const POSE_CLASSIFIER = {
  /** Finger extension `(|tip-wrist| - |pip-wrist|) / palm` that maps to score 0 (curled). */
  FINGER_CURLED: -0.1,
  /** Finger extension that maps to score 1 (straight). */
  FINGER_EXTENDED: 0.4,
  /** Thumb-tip (4) to pinky-MCP (17) distance / palm that maps to score 0 (tucked). */
  THUMB_TUCKED: 0.6,
  /** Thumb-tip to pinky-MCP distance / palm that maps to score 1 (spread out). */
  THUMB_EXTENDED: 1.0,
  /** Palm sizes below this (aspect-corrected normalized units) are degenerate: every score is 0. */
  MIN_PALM_SIZE: 1e-4,
} as const;
