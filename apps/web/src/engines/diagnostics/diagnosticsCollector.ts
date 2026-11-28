/**
 * Diagnostics measurement collector (Requirements 12.1, 12.2, 12.4, 12.7;
 * design "Diagnostics export shape").
 *
 * Framework-independent and UI-free, so it lives in `engines/`: no Svelte, no
 * DOM globals. The orchestrator records one sample per tick whether or not the
 * Diagnostics_Panel is visible (Requirement 12.4). A throttled reader (the
 * panel, at most `DIAGNOSTICS.PUBLISH_MAX_HZ`) calls `getSnapshot()`; nothing
 * here publishes per frame or touches Svelte state.
 *
 * Recording is allocation-free: samples go into preallocated typed-array ring
 * buffers. Only `getSnapshot()` and `getQualityTierHistory()` allocate.
 *
 * Time. Every timestamp is the orchestrator's effect time, which excludes the
 * Paused_State. `resetWindows()` is called with every Timing_Baseline reset
 * (start, resume after the Paused_State, stop), so no window ever spans paused
 * time (Requirement 6.11).
 *
 * Window. Each windowed value covers `(now - WINDOW_MS, now]` with
 * `WINDOW_MS = 1000` (Requirement 12.2). A windowed value is `null` ("not
 * measured", Requirement 12.6) until a full window has been observed since the
 * last reset, and, for a model value, since the model became required by the
 * Active_Effect. It is also `null` if the ring buffer overflowed inside the
 * window, so a truncated count is never reported. Never 0 as a placeholder: 0
 * means "measured, none happened".
 *
 * Definitions:
 * - `renderFps`: orchestrator ticks (rendered frames) in the window × 1000 / WINDOW_MS.
 * - `cameraFps`: ticks that saw a new camera frame, same scaling.
 * - `droppedFrames`: ticks in the window that saw a new camera frame on which
 *   at least one required, due model did not run because it was
 *   `budget-skipped`, `busy` or rejected with `stale-timestamp`. Frames on
 *   which a model was simply not due (cadence), not loaded yet, paused or
 *   disposed are not drops. Camera frames the loop never saw (several frames
 *   between two ticks) cannot be detected and are not counted.
 * - `trackingHz` per model: `"ran"` outcomes in the window × 1000 / WINDOW_MS.
 * - `inferenceMeanMs` / `inferenceMaxMs` per model: mean and maximum
 *   wall-clock duration of the `detectForVideo` calls (`"ran"` outcomes) in
 *   the window. `null` when no call ran in the window. Max is reported
 *   instead of p95 because a 1 s window holds at most a few dozen calls,
 *   too few for a meaningful percentile.
 * - `cameraResolution`: size of the last delivered video frame
 *   (`videoWidth` × `videoHeight`), read from values the tick already reads.
 * - `cameraSettings`: `MediaStreamTrack.getSettings()` of the video track,
 *   read once when the loop starts, not per frame. These are browser-reported
 *   settings, not measurements.
 * - `delegate` per model: the delegate the loaded task instance was created
 *   with; `null` when the model is not loaded.
 *
 * Privacy (Requirement 12.7): only numbers, enum names and timestamps are
 * stored; never media, frames or landmarks.
 */
import type { QualityMode, QualityTierName } from "../quality/qualityController";
import type { ModelTickOutcome, ModelTickStatus } from "../scheduler/frameScheduler";
import type { Delegate, TrackingModel } from "../tracking/trackingEngine";

export const DIAGNOSTICS = Object.freeze({
  /** Rolling window for every windowed value. At least 1 s (Requirement 12.2). */
  WINDOW_MS: 1000,
  /** Maximum UI publish rate of the Diagnostics_Panel reader (Requirement 12.8). */
  PUBLISH_MAX_HZ: 4,
  /** Tick samples kept; supports render rates up to this many frames per window. */
  TICK_SAMPLE_CAPACITY: 1024,
  /** Inference samples kept per model. */
  INFERENCE_SAMPLE_CAPACITY: 512,
  /** Quality_Tier history entries kept for the export; older entries are dropped. */
  QUALITY_HISTORY_CAPACITY: 64,
});

/**
 * Capture state as the Diagnostics_Panel reports it (Requirement 6.14):
 * - `idle`: the loop has not started yet.
 * - `active`: rendering and tracking run.
 * - `paused`: Paused_State; page hidden, rendering and tracking paused, camera stays on.
 * - `stopped`: the loop stopped because the camera is stopped (or not delivering).
 * - `error`: the loop stopped after a tick error.
 */
export type DiagnosticsCaptureState = "idle" | "active" | "paused" | "stopped" | "error";

/** The part of the scheduler `TickResult` the collector reads. */
export interface DiagnosticsTick {
  readonly now: number;
  readonly newFrame: boolean;
  readonly hand: Pick<ModelTickOutcome, "status" | "durationMs">;
  readonly face: Pick<ModelTickOutcome, "status" | "durationMs">;
}

export interface CameraResolution {
  readonly width: number;
  readonly height: number;
}

/** Browser-reported video track settings; a field is `null` when the browser does not report it. */
export interface CameraSettings {
  readonly width: number | null;
  readonly height: number | null;
  readonly frameRate: number | null;
}

export interface ModelDiagnostics {
  /** True when the Active_Effect requires the model (as of the last tick). */
  readonly required: boolean;
  readonly trackingHz: number | null;
  readonly inferenceMeanMs: number | null;
  readonly inferenceMaxMs: number | null;
  readonly delegate: Delegate | null;
}

export interface DiagnosticsSnapshot {
  /** Effect time the snapshot was taken at. */
  readonly t: number;
  readonly windowMs: number;
  readonly captureState: DiagnosticsCaptureState;
  readonly renderFps: number | null;
  readonly cameraFps: number | null;
  readonly droppedFrames: number | null;
  readonly hand: ModelDiagnostics;
  readonly face: ModelDiagnostics;
  readonly cameraResolution: CameraResolution | null;
  readonly cameraSettings: CameraSettings | null;
  readonly qualityTier: QualityTierName | null;
  readonly qualityMode: QualityMode | null;
}

export interface QualityTierHistoryEntry {
  /** Effect time of the change. */
  readonly t: number;
  readonly tier: QualityTierName;
  readonly mode: QualityMode;
}

/** Read side, for the throttled panel reader and the export. */
export interface DiagnosticsReader {
  getSnapshot(): DiagnosticsSnapshot;
  /** Oldest first, at most `QUALITY_HISTORY_CAPACITY` entries. Survives window resets. */
  getQualityTierHistory(): readonly QualityTierHistoryEntry[];
}

export interface DiagnosticsCollector extends DiagnosticsReader {
  /** Call once per tick with the scheduler result and the frame size the tick read. Allocation-free. */
  recordTick(tick: DiagnosticsTick, frameWidth: number, frameHeight: number): void;
  /** Clears every rolling window (Timing_Baseline reset). Keeps delegates, settings, quality and history. */
  resetWindows(): void;
  setCaptureState(state: DiagnosticsCaptureState): void;
  setDelegate(model: TrackingModel, delegate: Delegate | null): void;
  /** Appends a history entry only when the tier or the mode changed. */
  recordQuality(tier: QualityTierName, mode: QualityMode, now: number): void;
  setCameraSettings(settings: CameraSettings | null): void;
  /** Forgets the last frame size and the camera settings (camera stopped). */
  clearCamera(): void;
}

export interface DiagnosticsCollectorOptions {
  /** Effect-time clock, the same one the orchestrator ticks on. */
  readonly now: () => number;
  readonly windowMs?: number;
  readonly tickCapacity?: number;
  readonly inferenceCapacity?: number;
  readonly historyCapacity?: number;
}

const DROP_STATUSES: ReadonlySet<ModelTickStatus> = new Set<ModelTickStatus>(["budget-skipped", "busy", "stale-timestamp"]);

/** Fixed-capacity ring of (time, value) samples with monotonic times. */
interface Ring {
  readonly times: Float64Array;
  readonly values: Float64Array;
  head: number;
  size: number;
}

function createRing(capacity: number): Ring {
  const n = Math.max(1, Math.trunc(capacity));
  return { times: new Float64Array(n), values: new Float64Array(n), head: 0, size: 0 };
}

function push(ring: Ring, time: number, value: number): void {
  ring.times[ring.head] = time;
  ring.values[ring.head] = value;
  ring.head = (ring.head + 1) % ring.times.length;
  if (ring.size < ring.times.length) ring.size += 1;
}

function clear(ring: Ring): void {
  ring.head = 0;
  ring.size = 0;
}

/** Reused aggregate, filled by `aggregate`. */
interface Aggregate {
  /** False when the ring overflowed inside the window, so the counts are truncated. */
  complete: boolean;
  count: number;
  /** Count of samples whose value has bit 0 set. */
  flag0: number;
  /** Count of samples whose value has bit 1 set. */
  flag1: number;
  sum: number;
  max: number;
}

function aggregate(ring: Ring, from: number, to: number, out: Aggregate): Aggregate {
  out.complete = true;
  out.count = 0;
  out.flag0 = 0;
  out.flag1 = 0;
  out.sum = 0;
  out.max = Number.NEGATIVE_INFINITY;
  const capacity = ring.times.length;
  let reachedStart = false;
  for (let i = 0; i < ring.size; i++) {
    const index = (ring.head - 1 - i + capacity) % capacity;
    const time = ring.times[index]!;
    if (time > to) continue;
    if (time <= from) {
      reachedStart = true;
      break;
    }
    const value = ring.values[index]!;
    out.count += 1;
    if ((value & 1) !== 0) out.flag0 += 1;
    if ((value & 2) !== 0) out.flag1 += 1;
    out.sum += value;
    if (value > out.max) out.max = value;
  }
  // A full ring whose oldest sample is still inside the window lost samples.
  if (!reachedStart && ring.size === capacity) out.complete = false;
  return out;
}

const TICK_NEW_FRAME = 1;
const TICK_DROPPED = 2;

function positiveOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Reads the first video track's `getSettings()` (width, height, frameRate).
 * Call once per camera start, never per frame. Returns `null` when no stream,
 * no video track or no settings are available. Never throws.
 */
export function readCameraSettings(stream: Pick<MediaStream, "getVideoTracks"> | null | undefined): CameraSettings | null {
  if (!stream || typeof stream.getVideoTracks !== "function") return null;
  try {
    const track = stream.getVideoTracks()[0];
    if (!track || typeof track.getSettings !== "function") return null;
    const settings = track.getSettings();
    return Object.freeze({
      width: positiveOrNull(settings.width),
      height: positiveOrNull(settings.height),
      frameRate: positiveOrNull(settings.frameRate),
    });
  } catch {
    return null;
  }
}

interface ModelSlot {
  readonly ring: Ring;
  required: boolean;
  /** Effect time of the first tick since the model became required after the last reset. */
  requiredSince: number | null;
  delegate: Delegate | null;
}

export function createDiagnosticsCollector(options: DiagnosticsCollectorOptions): DiagnosticsCollector {
  const clock = options.now;
  const windowMs = Math.max(DIAGNOSTICS.WINDOW_MS, options.windowMs ?? DIAGNOSTICS.WINDOW_MS);
  const historyCapacity = Math.max(1, Math.trunc(options.historyCapacity ?? DIAGNOSTICS.QUALITY_HISTORY_CAPACITY));
  const inferenceCapacity = options.inferenceCapacity ?? DIAGNOSTICS.INFERENCE_SAMPLE_CAPACITY;

  const ticks = createRing(options.tickCapacity ?? DIAGNOSTICS.TICK_SAMPLE_CAPACITY);
  const models: Record<TrackingModel, ModelSlot> = {
    hand: { ring: createRing(inferenceCapacity), required: false, requiredSince: null, delegate: null },
    face: { ring: createRing(inferenceCapacity), required: false, requiredSince: null, delegate: null },
  };
  const scratch: Aggregate = { complete: true, count: 0, flag0: 0, flag1: 0, sum: 0, max: 0 };

  let baselineAt: number | null = null;
  let lastTickAt: number | null = null;
  let captureState: DiagnosticsCaptureState = "idle";
  let frameWidth = 0;
  let frameHeight = 0;
  let cameraSettings: CameraSettings | null = null;
  let qualityTier: QualityTierName | null = null;
  let qualityMode: QualityMode | null = null;
  const history: QualityTierHistoryEntry[] = [];

  function recordModel(model: TrackingModel, outcome: DiagnosticsTick["hand"], now: number): boolean {
    const slot = models[model];
    const required = outcome.status !== "not-required";
    if (!required) {
      slot.required = false;
      slot.requiredSince = null;
      return false;
    }
    slot.required = true;
    if (slot.requiredSince === null) slot.requiredSince = now;
    if (outcome.status === "ran") push(slot.ring, now, Math.max(0, outcome.durationMs));
    return DROP_STATUSES.has(outcome.status);
  }

  function covered(since: number | null, now: number): boolean {
    return since !== null && now - since >= windowMs;
  }

  function rate(count: number): number {
    return (count * 1000) / windowMs;
  }

  function modelSnapshot(model: TrackingModel, now: number): ModelDiagnostics {
    const slot = models[model];
    let trackingHz: number | null = null;
    let inferenceMeanMs: number | null = null;
    let inferenceMaxMs: number | null = null;
    if (slot.required && covered(baselineAt, now) && covered(slot.requiredSince, now)) {
      const a = aggregate(slot.ring, now - windowMs, now, scratch);
      if (a.complete) {
        trackingHz = rate(a.count);
        if (a.count > 0) {
          inferenceMeanMs = a.sum / a.count;
          inferenceMaxMs = a.max;
        }
      }
    }
    return Object.freeze({ required: slot.required, trackingHz, inferenceMeanMs, inferenceMaxMs, delegate: slot.delegate });
  }

  return {
    recordTick(tick, width, height) {
      const now = tick.now;
      if (baselineAt === null) baselineAt = now;
      lastTickAt = now;
      const handDropped = recordModel("hand", tick.hand, now);
      const faceDropped = recordModel("face", tick.face, now);
      let flags = 0;
      if (tick.newFrame) {
        flags |= TICK_NEW_FRAME;
        if (handDropped || faceDropped) flags |= TICK_DROPPED;
      }
      push(ticks, now, flags);
      if (width > 0 && height > 0) {
        frameWidth = width;
        frameHeight = height;
      }
    },

    resetWindows() {
      baselineAt = null;
      lastTickAt = null;
      clear(ticks);
      for (const slot of Object.values(models)) {
        clear(slot.ring);
        slot.requiredSince = null;
      }
    },

    setCaptureState(state) {
      captureState = state;
    },

    setDelegate(model, delegate) {
      models[model].delegate = delegate;
    },

    recordQuality(tier, mode, now) {
      if (tier === qualityTier && mode === qualityMode) return;
      qualityTier = tier;
      qualityMode = mode;
      history.push(Object.freeze({ t: now, tier, mode }));
      if (history.length > historyCapacity) history.splice(0, history.length - historyCapacity);
    },

    setCameraSettings(settings) {
      cameraSettings = settings === null ? null : Object.freeze({ ...settings });
    },

    clearCamera() {
      frameWidth = 0;
      frameHeight = 0;
      cameraSettings = null;
    },

    getSnapshot() {
      // The clock is effect time; it never runs ahead of a reset baseline.
      const now = Math.max(clock(), lastTickAt ?? Number.NEGATIVE_INFINITY);
      let renderFps: number | null = null;
      let cameraFps: number | null = null;
      let droppedFrames: number | null = null;
      if (covered(baselineAt, now)) {
        const a = aggregate(ticks, now - windowMs, now, scratch);
        if (a.complete) {
          renderFps = rate(a.count);
          cameraFps = rate(a.flag0);
          droppedFrames = a.flag1;
        }
      }
      return Object.freeze({
        t: now,
        windowMs,
        captureState,
        renderFps,
        cameraFps,
        droppedFrames,
        hand: modelSnapshot("hand", now),
        face: modelSnapshot("face", now),
        cameraResolution: frameWidth > 0 && frameHeight > 0 ? Object.freeze({ width: frameWidth, height: frameHeight }) : null,
        cameraSettings,
        qualityTier,
        qualityMode,
      });
    },

    getQualityTierHistory() {
      return Object.freeze(history.slice());
    },
  };
}
