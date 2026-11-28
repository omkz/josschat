/**
 * Landmark smoothing for the Tracking_Engine (Requirement 4.8).
 *
 * Filter: the one-euro filter (Casiez, Roussel, Vogel, "1€ Filter: A Simple
 * Speed-based Low-pass Filter for Noisy Input in Interactive Systems", CHI 2012),
 * applied independently to every x, y and z channel of every landmark.
 *
 * Per channel and sample, with `te` the time since the previous sample in seconds:
 *
 *   alpha(fc)  = r / (r + 1),  r = 2π · fc · te
 *   dx         = (x - xPrev) / te
 *   dxHat      = dxHat + alpha(dCutoff) · (dx - dxHat)
 *   fc         = minCutoff + beta · |dxHat|
 *   xHat       = xHat + alpha(fc) · (x - xHat)
 *
 * A slow-moving landmark gets a low cutoff (strong jitter suppression); a fast one
 * gets a high cutoff (low lag). Parameters live in `SMOOTHING` (constants.ts).
 *
 * Edge cases:
 * - First sample after creation or reset: output equals input, derivative is 0.
 * - Non-increasing timestamp (`te <= 0`): sample is ignored, the previous output
 *   is returned unchanged (no division by zero, no time running backwards).
 * - Gap longer than `resetAfterGapMs`: the filter resets and treats the sample as
 *   a first sample, so a reacquired target is not dragged from stale history.
 * - Wrong point count or a non-finite coordinate: sample rejected, state unchanged,
 *   `apply` returns null.
 *
 * Allocation: each filter owns three Float32Arrays sized `pointCount * 3`, allocated
 * once. `apply` allocates nothing. The returned buffer is the filter's own output
 * and stays valid until the next `apply`/`reset`; callers copy what they keep.
 */
import { SMOOTHING } from "./constants";
import type { TrackedHandId } from "./handIdentity";

export interface OneEuroParams {
  readonly minCutoffHz: number;
  readonly beta: number;
  readonly derivativeCutoffHz: number;
  readonly resetAfterGapMs: number;
}

export const HAND_FILTER_PARAMS: OneEuroParams = {
  minCutoffHz: SMOOTHING.HAND.MIN_CUTOFF_HZ,
  beta: SMOOTHING.HAND.BETA,
  derivativeCutoffHz: SMOOTHING.HAND.DERIVATIVE_CUTOFF_HZ,
  resetAfterGapMs: SMOOTHING.RESET_AFTER_GAP_MS,
};

export const FACE_FILTER_PARAMS: OneEuroParams = {
  minCutoffHz: SMOOTHING.FACE.MIN_CUTOFF_HZ,
  beta: SMOOTHING.FACE.BETA,
  derivativeCutoffHz: SMOOTHING.FACE.DERIVATIVE_CUTOFF_HZ,
  resetAfterGapMs: SMOOTHING.RESET_AFTER_GAP_MS,
};

/** Structural view of one MediaPipe `NormalizedLandmark`; `z` may be absent in fixtures. */
export interface LandmarkLike {
  readonly x: number;
  readonly y: number;
  readonly z?: number;
}

/** Number of channels per landmark (x, y, z), interleaved in the buffers. */
export const CHANNELS = 3;

function smoothingFactor(cutoffHz: number, dtSeconds: number): number {
  const r = 2 * Math.PI * cutoffHz * dtSeconds;
  return r / (r + 1);
}

/** One-euro filter over a fixed-size landmark set (21 hand or 478 face points). */
export class LandmarkFilter {
  readonly pointCount: number;
  private readonly params: OneEuroParams;
  /** Filtered positions, interleaved x,y,z. Also the value returned by `apply`. */
  private readonly output: Float32Array;
  /** Last raw sample, interleaved x,y,z. */
  private readonly prevRaw: Float32Array;
  /** Filtered derivative per channel, normalized units per second. */
  private readonly derivative: Float32Array;
  private lastTimestampMs: number | null = null;

  constructor(pointCount: number, params: OneEuroParams) {
    if (!Number.isInteger(pointCount) || pointCount <= 0) {
      throw new RangeError(`LandmarkFilter: invalid pointCount ${pointCount}`);
    }
    this.pointCount = pointCount;
    this.params = params;
    const size = pointCount * CHANNELS;
    this.output = new Float32Array(size);
    this.prevRaw = new Float32Array(size);
    this.derivative = new Float32Array(size);
  }

  /** True once at least one sample has been accepted since creation/reset. */
  get hasHistory(): boolean {
    return this.lastTimestampMs !== null;
  }

  /** Timestamp of the last accepted sample, or null when there is no history. */
  get lastTimestamp(): number | null {
    return this.lastTimestampMs;
  }

  /** Forget all history; the next sample is treated as a first sample. */
  reset(): void {
    this.lastTimestampMs = null;
    this.derivative.fill(0);
  }

  /**
   * Filter one landmark set. Returns the filter's interleaved x,y,z output buffer
   * (owned by the filter, reused), or null if the sample was rejected as malformed.
   * A non-increasing timestamp returns the previous output unchanged.
   */
  apply(points: ArrayLike<LandmarkLike>, timestampMs: number): Float32Array | null {
    if (points.length !== this.pointCount || !Number.isFinite(timestampMs)) return null;
    for (let i = 0; i < this.pointCount; i++) {
      const p = points[i];
      if (p === undefined || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
      if (p.z !== undefined && !Number.isFinite(p.z)) return null;
    }

    const last = this.lastTimestampMs;
    if (last !== null) {
      const dtMs = timestampMs - last;
      if (dtMs <= 0) return this.output;
      if (dtMs > this.params.resetAfterGapMs) this.reset();
    }

    const out = this.output;
    const raw = this.prevRaw;
    const deriv = this.derivative;

    if (this.lastTimestampMs === null) {
      for (let i = 0; i < this.pointCount; i++) {
        const p = points[i]!;
        const o = i * CHANNELS;
        out[o] = raw[o] = p.x;
        out[o + 1] = raw[o + 1] = p.y;
        out[o + 2] = raw[o + 2] = p.z ?? 0;
      }
      this.lastTimestampMs = timestampMs;
      return out;
    }

    const dt = (timestampMs - this.lastTimestampMs) / 1000;
    const { minCutoffHz, beta, derivativeCutoffHz } = this.params;
    const alphaD = smoothingFactor(derivativeCutoffHz, dt);
    for (let i = 0; i < this.pointCount; i++) {
      const p = points[i]!;
      const o = i * CHANNELS;
      for (let c = 0; c < CHANNELS; c++) {
        const k = o + c;
        const x = c === 0 ? p.x : c === 1 ? p.y : (p.z ?? 0);
        const dx = (x - raw[k]!) / dt;
        const dHat = deriv[k]! + alphaD * (dx - deriv[k]!);
        deriv[k] = dHat;
        const alpha = smoothingFactor(minCutoffHz + beta * Math.abs(dHat), dt);
        out[k] = out[k]! + alpha * (x - out[k]!);
        raw[k] = x;
      }
    }
    this.lastTimestampMs = timestampMs;
    return out;
  }

  /** Read-only view of the current output; meaningful only when `hasHistory`. */
  get values(): Float32Array {
    return this.output;
  }
}

export function createHandFilter(params: OneEuroParams = HAND_FILTER_PARAMS): LandmarkFilter {
  return new LandmarkFilter(SMOOTHING.HAND_POINT_COUNT, params);
}

export function createFaceFilter(params: OneEuroParams = FACE_FILTER_PARAMS): LandmarkFilter {
  return new LandmarkFilter(SMOOTHING.FACE_POINT_COUNT, params);
}

/** Bounds the idle-filter pool; at most `TRACKING.NUM_HANDS` filters are live at once. */
const MAX_POOLED_FILTERS = 4;

/**
 * One independent hand filter per `TrackedHandId` (design: TrackingEngine).
 * A filter is created when an id is first assigned and discarded when the id
 * expires, so a new hand never inherits another hand's history. Discarded
 * filters are reset and pooled to avoid reallocating buffers.
 */
export class HandFilterRegistry {
  private readonly filters = new Map<TrackedHandId, LandmarkFilter>();
  private readonly pool: LandmarkFilter[] = [];
  private readonly params: OneEuroParams;

  constructor(params: OneEuroParams = HAND_FILTER_PARAMS) {
    this.params = params;
  }

  /**
   * Apply one `resolveHandIdentities` result: drop filters for `expiredIds`
   * first, then ensure a filter exists for every non-null assigned id.
   */
  sync(identity: {
    readonly assignedIds: ReadonlyArray<TrackedHandId | null>;
    readonly expiredIds: ReadonlyArray<TrackedHandId>;
  }): void {
    for (const id of identity.expiredIds) this.release(id);
    for (const id of identity.assignedIds) {
      if (id !== null) this.acquire(id);
    }
  }

  /** Get the filter for `id`, creating (or taking from the pool) a fresh one if absent. */
  acquire(id: TrackedHandId): LandmarkFilter {
    let filter = this.filters.get(id);
    if (filter === undefined) {
      filter = this.pool.pop() ?? createHandFilter(this.params);
      filter.reset();
      this.filters.set(id, filter);
    }
    return filter;
  }

  /** The filter for `id`, or undefined if that id has no filter. */
  get(id: TrackedHandId): LandmarkFilter | undefined {
    return this.filters.get(id);
  }

  has(id: TrackedHandId): boolean {
    return this.filters.has(id);
  }

  /** Discard the filter for `id` (id expired). No-op for unknown ids. */
  release(id: TrackedHandId): void {
    const filter = this.filters.get(id);
    if (filter === undefined) return;
    this.filters.delete(id);
    filter.reset();
    if (this.pool.length < MAX_POOLED_FILTERS) this.pool.push(filter);
  }

  /** Discard every filter (e.g. tracking paused/disposed or hand model unloaded). */
  clear(): void {
    for (const id of [...this.filters.keys()]) this.release(id);
  }

  get size(): number {
    return this.filters.size;
  }
}
