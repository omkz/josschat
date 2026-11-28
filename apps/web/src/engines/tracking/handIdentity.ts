/**
 * Application-level hand identity for the Tracking_Engine.
 *
 * MediaPipe's `HandLandmarkerResult` carries no persistent per-hand id, so this
 * module assigns a stable `TrackedHandId` across `detectForVideo` calls
 * (design "Hand identity and candidate selection", steps 1-6):
 *
 * 1. Each raw hand's palm centre is the mean of the wrist (0) and middle-finger
 *    MCP (9) landmarks, in normalized unmirrored camera space.
 * 2. A tracked hand may only match an observation whose palm centre lies within
 *    `maxDisplacementPerMs * (now - lastSeenAt)` of its last palm centre.
 * 3. Among eligible observations the nearest wins; equal distances (within
 *    `DISTANCE_TIE_EPSILON`) prefer the same handedness label, then the smaller
 *    handedness score difference, then the lower observation index.
 * 4. Tracked hands claim observations greedily in ascending id order.
 * 5. Unclaimed observations get new ids, monotonically increasing, never reused.
 * 6. An unmatched tracked hand is kept and marked unmatched since `now`; once it
 *    has been unmatched for longer than `lossGraceMs` its id expires.
 *
 * `resolveHandIdentities` is a pure function of (previous state, raw hands, now):
 * it never mutates its inputs. Allocation per call is bounded by the number of
 * hands (at most `TRACKING.NUM_HANDS` observations); unchanged records are
 * reused by reference.
 */
import { GESTURE } from "../gestures/constants";

/** Canonical application-assigned hand id, stable across frames, never reused. */
export type TrackedHandId = number;

/** Minimal structural view of one `HandLandmarkerResult.landmarks[i]` entry. */
export type RawHandLandmarks = ReadonlyArray<{ readonly x: number; readonly y: number }>;

/** Minimal structural view of one `HandLandmarkerResult.handedness[i]` entry. */
export type RawHandedness = ReadonlyArray<{ readonly categoryName: string; readonly score: number }>;

/** The two parallel arrays of a `HandLandmarkerResult` that identity needs. */
export interface RawHandsInput {
  readonly landmarks: ReadonlyArray<RawHandLandmarks>;
  readonly handedness: ReadonlyArray<RawHandedness>;
}

/** Identity record for one tracked (not yet expired) hand. */
export interface TrackedHandRecord {
  readonly id: TrackedHandId;
  /** Palm centre at the last match, normalized unmirrored space. */
  readonly palmX: number;
  readonly palmY: number;
  /** `handedness[i][0].categoryName` at the last match; "" if MediaPipe gave none. */
  readonly categoryName: string;
  /** `handedness[i][0].score` at the last match; 0 if MediaPipe gave none. */
  readonly score: number;
  /** Timestamp of the last call in which this hand was matched. */
  readonly lastSeenAt: number;
  /** Timestamp of the first call in the current unmatched streak, or null if matched last call. */
  readonly unmatchedSince: number | null;
}

export interface HandIdentityState {
  /** The next id to assign. Only ever increases. */
  readonly nextId: TrackedHandId;
  /** Tracked hands, sorted by ascending id. */
  readonly hands: ReadonlyArray<TrackedHandRecord>;
}

export interface HandIdentityResult {
  readonly state: HandIdentityState;
  /**
   * Index-aligned with the raw input hands: `assignedIds[i]` is the id given to
   * `landmarks[i]`, or null if that entry lacked a usable wrist/middle-MCP landmark.
   */
  readonly assignedIds: ReadonlyArray<TrackedHandId | null>;
  /** Ids that expired in this call, ascending. They will never be assigned again. */
  readonly expiredIds: ReadonlyArray<TrackedHandId>;
}

export interface HandIdentityConfig {
  readonly maxDisplacementPerMs: number;
  readonly lossGraceMs: number;
}

export const DEFAULT_HAND_IDENTITY_CONFIG: HandIdentityConfig = {
  maxDisplacementPerMs: GESTURE.MAX_HAND_DISPLACEMENT_PER_MS,
  lossGraceMs: GESTURE.LOSS_GRACE_MS,
};

/** Palm-centre distances closer than this (normalized units) count as a tie. */
export const DISTANCE_TIE_EPSILON = 1e-6;

const WRIST = 0;
const MIDDLE_FINGER_MCP = 9;

const EMPTY_IDS: ReadonlyArray<TrackedHandId> = Object.freeze([]);

export function createHandIdentityState(): HandIdentityState {
  return { nextId: 1, hands: [] };
}

interface Observation {
  readonly index: number;
  readonly palmX: number;
  readonly palmY: number;
  readonly categoryName: string;
  readonly score: number;
}

function toObservation(input: RawHandsInput, index: number): Observation | null {
  const points = input.landmarks[index];
  const wrist = points?.[WRIST];
  const mcp = points?.[MIDDLE_FINGER_MCP];
  if (!wrist || !mcp) return null;
  const palmX = (wrist.x + mcp.x) / 2;
  const palmY = (wrist.y + mcp.y) / 2;
  if (!Number.isFinite(palmX) || !Number.isFinite(palmY)) return null;
  const top = input.handedness[index]?.[0];
  return {
    index,
    palmX,
    palmY,
    categoryName: top?.categoryName ?? "",
    score: top && Number.isFinite(top.score) ? top.score : 0,
  };
}

/** True if `a` is a better match than `b` for `hand`, given their distances. */
function isBetter(
  hand: TrackedHandRecord,
  a: Observation,
  distA: number,
  b: Observation,
  distB: number,
): boolean {
  if (Math.abs(distA - distB) > DISTANCE_TIE_EPSILON) return distA < distB;
  const sameA = a.categoryName === hand.categoryName;
  const sameB = b.categoryName === hand.categoryName;
  if (sameA !== sameB) return sameA;
  const scoreDiffA = Math.abs(a.score - hand.score);
  const scoreDiffB = Math.abs(b.score - hand.score);
  if (scoreDiffA !== scoreDiffB) return scoreDiffA < scoreDiffB;
  return a.index < b.index;
}

/**
 * Resolves ids for one `detectForVideo` hand result at timestamp `now`.
 * Call it with an empty input to advance expiry when no hands were detected.
 */
export function resolveHandIdentities(
  previous: HandIdentityState,
  input: RawHandsInput,
  now: number,
  config: HandIdentityConfig = DEFAULT_HAND_IDENTITY_CONFIG,
): HandIdentityResult {
  const count = input.landmarks.length;
  const observations: (Observation | null)[] = new Array<Observation | null>(count);
  const claimed: boolean[] = new Array<boolean>(count).fill(false);
  const assignedIds: (TrackedHandId | null)[] = new Array<TrackedHandId | null>(count).fill(null);
  for (let i = 0; i < count; i++) observations[i] = toObservation(input, i);

  let expiredIds: TrackedHandId[] | null = null;
  const nextHands: TrackedHandRecord[] = [];

  // previous.hands is sorted ascending by id, so this loop is step 4's order.
  for (const hand of previous.hands) {
    if (hand.unmatchedSince !== null && now - hand.unmatchedSince > config.lossGraceMs) {
      (expiredIds ??= []).push(hand.id);
      continue;
    }

    const maxDistance = config.maxDisplacementPerMs * Math.max(0, now - hand.lastSeenAt);
    let best: Observation | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < count; i++) {
      const obs = observations[i];
      if (!obs || claimed[i]) continue;
      const dist = Math.hypot(obs.palmX - hand.palmX, obs.palmY - hand.palmY);
      if (dist > maxDistance) continue;
      if (best === null || isBetter(hand, obs, dist, best, bestDist)) {
        best = obs;
        bestDist = dist;
      }
    }

    if (best) {
      claimed[best.index] = true;
      assignedIds[best.index] = hand.id;
      nextHands.push({
        id: hand.id,
        palmX: best.palmX,
        palmY: best.palmY,
        categoryName: best.categoryName,
        score: best.score,
        lastSeenAt: now,
        unmatchedSince: null,
      });
    } else if (hand.unmatchedSince === null) {
      nextHands.push({ ...hand, unmatchedSince: now });
    } else {
      nextHands.push(hand);
    }
  }

  // Step 5: new ids in ascending observation order. New ids exceed every
  // existing id, so appending keeps `hands` sorted.
  let nextId = previous.nextId;
  for (let i = 0; i < count; i++) {
    const obs = observations[i];
    if (!obs || claimed[i]) continue;
    const id = nextId++;
    assignedIds[i] = id;
    nextHands.push({
      id,
      palmX: obs.palmX,
      palmY: obs.palmY,
      categoryName: obs.categoryName,
      score: obs.score,
      lastSeenAt: now,
      unmatchedSince: null,
    });
  }

  return {
    state: { nextId, hands: nextHands },
    assignedIds,
    expiredIds: expiredIds ?? EMPTY_IDS,
  };
}
