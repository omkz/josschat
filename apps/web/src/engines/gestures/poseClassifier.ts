/**
 * Pure hand-pose classification from 21 MediaPipe hand landmarks
 * (Requirements 5.1, 10.4, 10.7).
 *
 * Each pose gets a continuous score in [0, 1] so the Gesture_Engine can apply
 * different enter and exit thresholds (Requirement 5.2). Scores are built from
 * per-finger extension measures expressed in palm units, which makes them
 * independent of hand size, camera distance and in-plane rotation:
 *
 * - finger extension (index..pinky): `(|tip-wrist| - |pip-wrist|) / palm`,
 *   mapped linearly from `FINGER_CURLED` (0) to `FINGER_EXTENDED` (1);
 * - thumb extension: `|thumbTip-pinkyMcp| / palm`, mapped from `THUMB_TUCKED`
 *   (0) to `THUMB_EXTENDED` (1).
 *
 * Pose scores (`ext` = extension score, `curl = 1 - ext`):
 * - openPalm   = min(ext index..pinky, ext thumb)
 * - shieldPose = min(ext index..pinky, 1 - ext thumb)   (SHIELD_POSE_BINDING)
 * - fist       = min(curl index..pinky)
 * - victory    = min(ext index, ext middle, curl ring, curl pinky)
 *
 * Mutual exclusion: every pair of poses depends on at least one shared
 * feature `f` through `f` and `1 - f`, so two poses can both score above 0.5
 * only if `f > 0.5` and `1 - f > 0.5`, which is impossible. With every enter
 * threshold above 0.5, at most one pose can meet its enter threshold for a
 * given landmark set, so no landmark set classifies as Shield_Pose and as
 * Open_Palm, Fist or Victory_Gesture at the same time (Requirement 10.7).
 *
 * Coordinates are normalized to the frame's width and height, which differ.
 * `frameAspect` (width / height) rescales x (and z, which MediaPipe reports on
 * roughly the x scale) so that distances are measured in one unit.
 */
import type { NormalizedPoint } from "../tracking/types";
import { POSE_CLASSIFIER } from "./constants";

/** Poses with a classifier score and their own hysteresis record. */
export type ScoredPose = "openPalm" | "fist" | "victory" | "shieldPose";
export type Pose = ScoredPose | "none";

/** Fixed iteration order for scored poses; event order within a hand follows it. */
export const SCORED_POSES: readonly ScoredPose[] = Object.freeze([
  "openPalm",
  "fist",
  "victory",
  "shieldPose",
]);

export type PoseScores = Readonly<Record<ScoredPose, number>>;

export const HAND_LANDMARK_COUNT = 21;

const WRIST = 0;
const THUMB_TIP = 4;
const MIDDLE_MCP = 9;
const PINKY_MCP = 17;
/** [pip, tip] for index, middle, ring, pinky. */
const FINGERS: ReadonlyArray<readonly [number, number]> = [
  [6, 8],
  [10, 12],
  [14, 16],
  [18, 20],
];

const ZERO_SCORES: PoseScores = Object.freeze({ openPalm: 0, fist: 0, victory: 0, shieldPose: 0 });

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function ramp(v: number, at0: number, at1: number): number {
  return clamp01((v - at0) / (at1 - at0));
}

function dist(a: NormalizedPoint, b: NormalizedPoint, aspect: number): number {
  const dx = (a.x - b.x) * aspect;
  const dy = a.y - b.y;
  const dz = (a.z - b.z) * aspect;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Scores every pose for one hand. Returns all-zero scores (classifies as
 * "none") for fewer than 21 points, non-finite coordinates, a degenerate
 * palm or a non-positive/non-finite `frameAspect`.
 */
export function scorePoses(points: readonly NormalizedPoint[], frameAspect = 1): PoseScores {
  if (points.length < HAND_LANDMARK_COUNT || !(frameAspect > 0) || !Number.isFinite(frameAspect)) {
    return ZERO_SCORES;
  }
  const wrist = points[WRIST]!;
  const palm = dist(wrist, points[MIDDLE_MCP]!, frameAspect);
  if (!Number.isFinite(palm) || palm < POSE_CLASSIFIER.MIN_PALM_SIZE) return ZERO_SCORES;

  const ext = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const [pip, tip] = FINGERS[i]!;
    const e = (dist(points[tip]!, wrist, frameAspect) - dist(points[pip]!, wrist, frameAspect)) / palm;
    ext[i] = ramp(e, POSE_CLASSIFIER.FINGER_CURLED, POSE_CLASSIFIER.FINGER_EXTENDED);
  }
  const thumb = ramp(
    dist(points[THUMB_TIP]!, points[PINKY_MCP]!, frameAspect) / palm,
    POSE_CLASSIFIER.THUMB_TUCKED,
    POSE_CLASSIFIER.THUMB_EXTENDED,
  );
  const [index, middle, ring, pinky] = ext as [number, number, number, number];
  if (![index, middle, ring, pinky, thumb].every(Number.isFinite)) return ZERO_SCORES;

  const fourExtended = Math.min(index, middle, ring, pinky);
  return {
    openPalm: Math.min(fourExtended, thumb),
    shieldPose: Math.min(fourExtended, 1 - thumb),
    fist: 1 - Math.max(index, middle, ring, pinky),
    victory: Math.min(index, middle, 1 - ring, 1 - pinky),
  };
}

/**
 * Single-label view of the scores: the pose that meets its enter threshold,
 * or "none". Ties (impossible with enter thresholds above 0.5) resolve to the
 * earlier pose in `SCORED_POSES`.
 */
export function classifyPose(
  scores: PoseScores,
  enterThreshold: Readonly<Record<ScoredPose, number>>,
): Pose {
  let best: Pose = "none";
  let bestScore = -Infinity;
  for (const pose of SCORED_POSES) {
    const s = scores[pose];
    if (s >= enterThreshold[pose] && s > bestScore) {
      best = pose;
      bestScore = s;
    }
  }
  return best;
}
