import type { TrackedHandId } from "./handIdentity";

export type { TrackedHandId } from "./handIdentity";

/** One landmark in normalized, unmirrored camera space ([0,1] × [0,1], top-left origin). */
export interface NormalizedPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/** MediaPipe handedness label, from the unmirrored frame's perspective (do not flip). */
export type HandednessLabel = "Left" | "Right";

/**
 * One hand observed by the latest hand inference, identity-resolved.
 * `landmarks` are the raw MediaPipe points; `smoothed` are the filtered points
 * published to Gesture_Engine and Render_Engine (Requirement 4.8).
 *
 * Objects are owned and reused by the Tracking_Engine: they stay valid until the
 * next hand `processFrame`, `pause`, hand model release or `dispose`. Copy what
 * you need to keep (Requirement 4.7).
 */
export interface TrackedHandObservation {
  readonly handId: TrackedHandId;
  /** 21 points, raw from `HandLandmarkerResult.landmarks[i]` (`z` defaults to 0). */
  readonly landmarks: readonly NormalizedPoint[];
  /** 21 points, after this hand's own smoothing filter. */
  readonly smoothed: readonly NormalizedPoint[];
  /** `handedness[i][0]`. `score` is a classification confidence, not tracking quality. */
  readonly handedness: { readonly categoryName: HandednessLabel; readonly score: number };
  /** Timestamp passed to the `detectForVideo` call that produced this observation. */
  readonly lastSeenAt: number;
}

/** The tracked face, smoothed. Owned and reused by the Tracking_Engine, like hand observations. */
export interface FaceLandmarks {
  /** 478 points, smoothed. */
  readonly points: readonly NormalizedPoint[];
  /** Timestamp passed to the `detectForVideo` call that produced it. */
  readonly timestamp: number;
}

export interface LatestHands {
  /** Hands seen by the latest hand inference, sorted by ascending `handId`. 0 to `TRACKING.NUM_HANDS`. */
  readonly hands: readonly TrackedHandObservation[];
  /** Timestamp of the hand inference that produced `hands`; `-Infinity` if none since load/reset. */
  readonly producedAt: number;
}

export interface LatestFace {
  readonly face: FaceLandmarks | null;
  /** Timestamp of the face inference that produced `face`; `-Infinity` if none since load/reset. */
  readonly producedAt: number;
}
