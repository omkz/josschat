/**
 * Streaming tracking-stability aggregates for the dev-only Benchmark_Runner
 * (M4.3 Requirement 6.1; design "Benchmark_Runner": Stability).
 *
 * Only running sums are kept; no landmark is stored, buffered, exported or
 * logged. Points used: wrist (0) and index fingertip (8) of the first
 * tracked hand, and the nose tip (1) of the face.
 *
 * - Stationary_Jitter: RMS of the frame-to-frame displacement of the smoothed
 *   points, in normalized units per inference frame. Meaningful in a
 *   `"still"` run. `jitterPx` multiplies by the frame width; this treats the
 *   y axis as if it were scaled like x, an approximation for the trigger.
 * - Motion_Lag: mean |raw − smoothed| divided by the mean raw speed, in ms.
 *   Exact for steady motion, an approximation otherwise. Meaningful in a
 *   `"motion"` run.
 */

export const HAND_KEY_POINTS = Object.freeze([0, 8]);
export const FACE_KEY_POINT = 1;

export interface PointLike {
  readonly x: number;
  readonly y: number;
}

export interface HandStability {
  /** Inference frames that contributed a displacement. */
  readonly samples: number;
  readonly jitterRms: number | null;
  readonly jitterPx: number | null;
  readonly motionLagMs: number | null;
  /** Mean raw speed, normalized units per second; low values make the lag estimate unreliable. */
  readonly meanRawSpeedPerS: number | null;
}

export interface FaceStability {
  readonly samples: number;
  readonly jitterRms: number | null;
  readonly jitterPx: number | null;
}

export interface StabilityAccumulator {
  /** One hand inference: raw and smoothed landmarks at the inference timestamp. */
  addHand(handId: number, raw: readonly PointLike[], smoothed: readonly PointLike[], timestampMs: number): void;
  addFace(smoothed: readonly PointLike[]): void;
  hand(frameWidth: number): HandStability;
  face(frameWidth: number): FaceStability;
}

/** Motion slower than this (normalized units per second) gives no lag estimate. */
export const MIN_LAG_SPEED_PER_S = 0.01;

export function createStabilityAccumulator(): StabilityAccumulator {
  const KEYS = HAND_KEY_POINTS.length;
  // Previous positions per key point: smoothed x/y and raw x/y.
  const prevSmoothed = new Float64Array(KEYS * 2);
  const prevRaw = new Float64Array(KEYS * 2);
  let prevHandId: number | null = null;
  let prevTimestamp = 0;
  let handJitterSq = 0;
  let handJitterN = 0;
  let handFrames = 0;
  let lagDistance = 0;
  let lagSpeed = 0;
  let lagN = 0;

  let prevFaceX = Number.NaN;
  let prevFaceY = Number.NaN;
  let faceJitterSq = 0;
  let faceJitterN = 0;

  return {
    addHand(handId, raw, smoothed, timestampMs) {
      for (const index of HAND_KEY_POINTS) if (!smoothed[index] || !raw[index]) return;
      const continues = prevHandId === handId && timestampMs > prevTimestamp;
      let contributed = false;
      for (let k = 0; k < KEYS; k++) {
        const index = HAND_KEY_POINTS[k]!;
        const s = smoothed[index]!;
        const r = raw[index]!;
        if (continues) {
          const dsx = s.x - prevSmoothed[k * 2]!;
          const dsy = s.y - prevSmoothed[k * 2 + 1]!;
          handJitterSq += dsx * dsx + dsy * dsy;
          handJitterN += 1;
          const dt = timestampMs - prevTimestamp;
          const speedPerMs = Math.hypot(r.x - prevRaw[k * 2]!, r.y - prevRaw[k * 2 + 1]!) / dt;
          lagDistance += Math.hypot(r.x - s.x, r.y - s.y);
          lagSpeed += speedPerMs;
          lagN += 1;
          contributed = true;
        }
        prevSmoothed[k * 2] = s.x;
        prevSmoothed[k * 2 + 1] = s.y;
        prevRaw[k * 2] = r.x;
        prevRaw[k * 2 + 1] = r.y;
      }
      if (contributed) handFrames += 1;
      prevHandId = handId;
      prevTimestamp = timestampMs;
    },
    addFace(smoothed) {
      const p = smoothed[FACE_KEY_POINT];
      if (!p) return;
      if (!Number.isNaN(prevFaceX)) {
        const dx = p.x - prevFaceX;
        const dy = p.y - prevFaceY;
        faceJitterSq += dx * dx + dy * dy;
        faceJitterN += 1;
      }
      prevFaceX = p.x;
      prevFaceY = p.y;
    },
    hand(frameWidth) {
      const jitterRms = handJitterN > 0 ? Math.sqrt(handJitterSq / handJitterN) : null;
      const meanSpeedPerMs = lagN > 0 ? lagSpeed / lagN : null;
      const meanRawSpeedPerS = meanSpeedPerMs === null ? null : meanSpeedPerMs * 1000;
      const motionLagMs =
        meanSpeedPerMs !== null && meanRawSpeedPerS !== null && meanRawSpeedPerS >= MIN_LAG_SPEED_PER_S
          ? lagDistance / lagN / meanSpeedPerMs
          : null;
      return {
        samples: handFrames,
        jitterRms,
        jitterPx: jitterRms !== null && frameWidth > 0 ? jitterRms * frameWidth : null,
        motionLagMs,
        meanRawSpeedPerS,
      };
    },
    face(frameWidth) {
      const jitterRms = faceJitterN > 0 ? Math.sqrt(faceJitterSq / faceJitterN) : null;
      return { samples: faceJitterN, jitterRms, jitterPx: jitterRms !== null && frameWidth > 0 ? jitterRms * frameWidth : null };
    },
  };
}
