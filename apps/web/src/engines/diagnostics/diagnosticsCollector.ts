/**
 * Diagnostics measurement collector (M1 Requirements 12.1, 12.2, 12.4, 12.7;
 * M4.3 Requirement 1; design "Diagnostics_Collector, export and panel").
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
 * `WINDOW_MS = 1000`. A windowed value is `null` ("not measured") until a full
 * window has been observed since the last reset, and, for a model value,
 * since the model became required by the Active_Effect. It is also `null` if
 * the ring buffer overflowed inside the window, so a truncated count is never
 * reported. Never 0 as a placeholder: 0 means "measured, none happened".
 *
 * Frame identity. A tick is "frame-known" when it carries a Video_Frame id
 * (`frameId > 0`) from the Video_Frame_Clock. Values that need frame identity
 * (`cameraFps`, `unobservedFrames`, `usefulTrackingHz`, `redundantInference`,
 * latency) are `null` unless every tick in the window is frame-known, so a
 * browser without `requestVideoFrameCallback` reports them as "not measured".
 *
 * Definitions:
 * - `tickRate`: orchestrator ticks (Animation_Frames) in the window, per second.
 *   This is the M1 `renderFps` computation and the Quality_Controller input.
 * - `renderFps`: ticks on which the Render_Engine drew a frame, per second. A
 *   tick that does not report `rendered` counts as drawn.
 * - `cameraFps`: Video_Frames per second, from the `presentedFrames` delta.
 * - `unobservedFrames`: Video_Frames the loop never saw: presented frames
 *   beyond the one frame a tick can observe. Separate from `droppedFrames`.
 * - `droppedFrames`: ticks that saw a new camera frame on which at least one
 *   required, due model did not run because it was `budget-skipped`, `busy`
 *   or rejected with `stale-timestamp`.
 * - `trackingHz` per model: `"ran"` outcomes in the window, per second.
 * - `usefulTrackingHz` per model: `"ran"` outcomes on a frame id the model had
 *   not processed before, per second. `redundantInference`: `"ran"` outcomes
 *   on a frame id the model already processed (count).
 * - `inferenceMeanMs` / `inferenceMaxMs` per model: wall-clock duration of
 *   the `detectForVideo` calls in the window. `null` when no call ran.
 * - `tickMeanMs` / `tickMaxMs`: main-thread time of the tick, from tick start
 *   to after `render`.
 * - `pipelineLatencyMeanMs` / `pipelineLatencyMaxMs`: on ticks where a model
 *   ran and a frame was drawn, time after `render` minus the Frame_Time (both
 *   raw `performance.now()`). `latencyUnavailable`: such ticks without a
 *   finite Frame_Time. `frameTimeOrigin` names the origin of the last tick.
 * - `longestRenderGapMs`: longest interval between two drawn frames with at
 *   least one new camera frame in between.
 * - `longTasks`: Long Tasks API entries recorded in the window; `null` when
 *   the API is unsupported.
 * - `videoTextureUploads`: VideoTexture uploads in the window; `null` when
 *   the Render_Engine does not report them.
 * - `cameraResolution`: size of the last delivered video frame.
 * - `cameraSettings`: `MediaStreamTrack.getSettings()` of the video track,
 *   read once when the loop starts. Browser-reported, not measured.
 * - `delegate` per model: the delegate the loaded task instance was created
 *   with; `null` when the model is not loaded.
 *
 * Percentiles over a whole run belong to the dev-only Benchmark_Runner; a 1 s
 * window holds too few samples for one.
 *
 * Privacy (Requirement 12.7): only numbers, enum names and timestamps are
 * stored; never media, frames or landmarks.
 */
import type { QualityMode, QualityTierName } from "../quality/qualityController";
import type { ModelTickOutcome, ModelTickStatus } from "../scheduler/frameScheduler";
import type { Delegate, TrackingModel } from "../tracking/trackingEngine";
import type { FrameTimeOrigin } from "../scheduler/videoFrameClock";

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

/** The part of the scheduler `TickResult` the collector reads, plus the M4.3 per-tick timings. */
export interface DiagnosticsTick {
  readonly now: number;
  readonly newFrame: boolean;
  readonly hand: Pick<ModelTickOutcome, "status" | "durationMs">;
  readonly face: Pick<ModelTickOutcome, "status" | "durationMs">;
  /** Video_Frame id; `null`, absent or 0 when frame identity is unknown. */
  readonly frameId?: number | null;
  /** `presentedFrames` of the latest Video_Frame; read only on frame-known ticks. */
  readonly presentedFrames?: number;
  /** Main-thread time of the tick in ms; absent when not measured. */
  readonly tickMs?: number;
  /** False when the Render_Engine drew nothing this tick. Absent counts as drawn. */
  readonly rendered?: boolean;
  /** Pipeline_Latency of this tick in ms; absent or `NaN` when there is none. */
  readonly pipelineLatencyMs?: number;
  /** True when a model ran and a frame was drawn, but the Frame_Time was missing. */
  readonly latencyUnavailable?: boolean;
  readonly frameTimeOrigin?: FrameTimeOrigin | null;
  /** Cumulative VideoTexture upload counter of the Render_Engine; absent when not reported. */
  readonly videoTextureUploads?: number;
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
  readonly usefulTrackingHz: number | null;
  readonly redundantInference: number | null;
  readonly inferenceMeanMs: number | null;
  readonly inferenceMaxMs: number | null;
  readonly delegate: Delegate | null;
}

export interface DiagnosticsSnapshot {
  /** Effect time the snapshot was taken at. */
  readonly t: number;
  readonly windowMs: number;
  readonly captureState: DiagnosticsCaptureState;
  readonly tickRate: number | null;
  readonly renderFps: number | null;
  readonly cameraFps: number | null;
  readonly droppedFrames: number | null;
  readonly unobservedFrames: number | null;
  readonly tickMeanMs: number | null;
  readonly tickMaxMs: number | null;
  readonly pipelineLatencyMeanMs: number | null;
  readonly pipelineLatencyMaxMs: number | null;
  readonly latencyUnavailable: number | null;
  readonly frameTimeOrigin: FrameTimeOrigin | null;
  readonly longestRenderGapMs: number | null;
  readonly longTasks: number | null;
  readonly videoTextureUploads: number | null;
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
  /** Whether a Long Tasks observer feeds `recordLongTask`. `longTasks` stays `null` until set to true. */
  setLongTasksSupported(supported: boolean): void;
  /** Records one Long Tasks API entry at the current effect time. Allocation-free. */
  recordLongTask(durationMs: number): void;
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
  sum: number;
  max: number;
}

function aggregate(ring: Ring, from: number, to: number, out: Aggregate): Aggregate {
  out.complete = true;
  out.count = 0;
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
    out.sum += value;
    if (value > out.max) out.max = value;
  }
  // A full ring whose oldest sample is still inside the window lost samples.
  if (!reachedStart && ring.size === capacity) out.complete = false;
  return out;
}

// Per-tick flag bits.
const TICK_NEW_FRAME = 0;
const TICK_DROPPED = 1;
const TICK_RENDERED = 2;
const TICK_FRAME_KNOWN = 3;
const TICK_LATENCY_UNAVAILABLE = 4;
const TICK_HAND_USEFUL = 5;
const TICK_HAND_REDUNDANT = 6;
const TICK_FACE_USEFUL = 7;
const TICK_FACE_REDUNDANT = 8;
const TICK_UPLOADS_KNOWN = 9;
const TICK_FLAG_COUNT = 10;

const bit = (index: number): number => 1 << index;

/** One row per tick. Columns are preallocated; `NaN` marks "no value". */
interface TickRing {
  readonly times: Float64Array;
  readonly flags: Uint16Array;
  readonly cameraFrames: Float64Array;
  readonly unobserved: Float64Array;
  readonly tickMs: Float64Array;
  readonly renderGapMs: Float64Array;
  readonly uploads: Float64Array;
  head: number;
  size: number;
}

function createTickRing(capacity: number): TickRing {
  const n = Math.max(1, Math.trunc(capacity));
  return {
    times: new Float64Array(n),
    flags: new Uint16Array(n),
    cameraFrames: new Float64Array(n),
    unobserved: new Float64Array(n),
    tickMs: new Float64Array(n),
    renderGapMs: new Float64Array(n),
    uploads: new Float64Array(n),
    head: 0,
    size: 0,
  };
}

/** Reused tick aggregate. */
interface TickAggregate {
  complete: boolean;
  count: number;
  /** Ticks with each flag bit set, indexed by bit. */
  readonly flagCounts: Uint32Array;
  cameraFrames: number;
  unobserved: number;
  tickCount: number;
  tickSum: number;
  tickMax: number;
  renderGapMax: number;
  uploads: number;
}

function aggregateTicks(ring: TickRing, from: number, to: number, out: TickAggregate): TickAggregate {
  out.complete = true;
  out.count = 0;
  out.flagCounts.fill(0);
  out.cameraFrames = 0;
  out.unobserved = 0;
  out.tickCount = 0;
  out.tickSum = 0;
  out.tickMax = Number.NEGATIVE_INFINITY;
  out.renderGapMax = Number.NEGATIVE_INFINITY;
  out.uploads = 0;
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
    out.count += 1;
    const flags = ring.flags[index]!;
    for (let b = 0; b < TICK_FLAG_COUNT; b++) if ((flags & bit(b)) !== 0) out.flagCounts[b]! += 1;
    out.cameraFrames += ring.cameraFrames[index]!;
    out.unobserved += ring.unobserved[index]!;
    const tickMs = ring.tickMs[index]!;
    if (!Number.isNaN(tickMs)) {
      out.tickCount += 1;
      out.tickSum += tickMs;
      if (tickMs > out.tickMax) out.tickMax = tickMs;
    }
    const gap = ring.renderGapMs[index]!;
    if (!Number.isNaN(gap) && gap > out.renderGapMax) out.renderGapMax = gap;
    out.uploads += ring.uploads[index]!;
  }
  if (!reachedStart && ring.size === capacity) out.complete = false;
  return out;
}

function positiveOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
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
  /** Frame id of the model's last `"ran"` outcome since the last reset; 0 when none. */
  lastRanFrameId: number;
  readonly usefulBit: number;
  readonly redundantBit: number;
}

export function createDiagnosticsCollector(options: DiagnosticsCollectorOptions): DiagnosticsCollector {
  const clock = options.now;
  const windowMs = Math.max(DIAGNOSTICS.WINDOW_MS, options.windowMs ?? DIAGNOSTICS.WINDOW_MS);
  const historyCapacity = Math.max(1, Math.trunc(options.historyCapacity ?? DIAGNOSTICS.QUALITY_HISTORY_CAPACITY));
  const inferenceCapacity = options.inferenceCapacity ?? DIAGNOSTICS.INFERENCE_SAMPLE_CAPACITY;
  const tickCapacity = options.tickCapacity ?? DIAGNOSTICS.TICK_SAMPLE_CAPACITY;
  const ticks = createTickRing(tickCapacity);
  const latency = createRing(tickCapacity);
  const longTasks = createRing(tickCapacity);
  const models: Record<TrackingModel, ModelSlot> = {
    hand: {
      ring: createRing(inferenceCapacity),
      required: false,
      requiredSince: null,
      delegate: null,
      lastRanFrameId: 0,
      usefulBit: TICK_HAND_USEFUL,
      redundantBit: TICK_HAND_REDUNDANT,
    },
    face: {
      ring: createRing(inferenceCapacity),
      required: false,
      requiredSince: null,
      delegate: null,
      lastRanFrameId: 0,
      usefulBit: TICK_FACE_USEFUL,
      redundantBit: TICK_FACE_REDUNDANT,
    },
  };
  const scratch: Aggregate = { complete: true, count: 0, sum: 0, max: 0 };
  const tickScratch: TickAggregate = {
    complete: true,
    count: 0,
    flagCounts: new Uint32Array(TICK_FLAG_COUNT),
    cameraFrames: 0,
    unobserved: 0,
    tickCount: 0,
    tickSum: 0,
    tickMax: 0,
    renderGapMax: 0,
    uploads: 0,
  };
  let baselineAt: number | null = null;
  let lastTickAt: number | null = null;
  // Per-reset baselines for the delta-based values.
  let lastPresentedFrames: number | null = null;
  let lastFrameId = 0;
  let lastRenderedAt: number | null = null;
  let frameSinceRender = false;
  let lastUploads: number | null = null;
  let frameTimeOrigin: FrameTimeOrigin | null = null;
  let longTasksSupported = false;
  let captureState: DiagnosticsCaptureState = "idle";
  let frameWidth = 0;
  let frameHeight = 0;
  let cameraSettings: CameraSettings | null = null;
  let qualityTier: QualityTierName | null = null;
  let qualityMode: QualityMode | null = null;
  const history: QualityTierHistoryEntry[] = [];

  /** Records the model outcome; returns flag bits for a drop and a useful or redundant run. */
  function recordModel(model: TrackingModel, outcome: DiagnosticsTick["hand"], now: number, frameId: number): number {
    const slot = models[model];
    if (outcome.status === "not-required") {
      slot.required = false;
      slot.requiredSince = null;
      return 0;
    }
    slot.required = true;
    if (slot.requiredSince === null) slot.requiredSince = now;
    let flags = DROP_STATUSES.has(outcome.status) ? bit(TICK_DROPPED) : 0;
    if (outcome.status === "ran") {
      push(slot.ring, now, Math.max(0, outcome.durationMs));
      if (frameId > 0) {
        flags |= bit(frameId === slot.lastRanFrameId ? slot.redundantBit : slot.usefulBit);
        slot.lastRanFrameId = frameId;
      }
    }
    return flags;
  }

  function covered(since: number | null, now: number): boolean {
    return since !== null && now - since >= windowMs;
  }

  function rate(count: number): number {
    return (count * 1000) / windowMs;
  }

  function flagCount(a: TickAggregate, index: number): number {
    return a.flagCounts[index]!;
  }

  /** True when every tick in a complete, non-empty window carried a frame id. */
  function allFrameKnown(a: TickAggregate | null): a is TickAggregate {
    return a !== null && a.count > 0 && flagCount(a, TICK_FRAME_KNOWN) === a.count;
  }

  function modelSnapshot(model: TrackingModel, now: number, ticksInWindow: TickAggregate | null): ModelDiagnostics {
    const slot = models[model];
    let trackingHz: number | null = null;
    let usefulTrackingHz: number | null = null;
    let redundantInference: number | null = null;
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
      if (allFrameKnown(ticksInWindow)) {
        usefulTrackingHz = rate(flagCount(ticksInWindow, slot.usefulBit));
        redundantInference = flagCount(ticksInWindow, slot.redundantBit);
      }
    }
    return Object.freeze({
      required: slot.required,
      trackingHz,
      usefulTrackingHz,
      redundantInference,
      inferenceMeanMs,
      inferenceMaxMs,
      delegate: slot.delegate,
    });
  }

  return {
    recordTick(tick, width, height) {
      const now = tick.now;
      if (baselineAt === null) baselineAt = now;
      lastTickAt = now;
      const frameId = finite(tick.frameId) && tick.frameId > 0 ? tick.frameId : 0;
      let flags = recordModel("hand", tick.hand, now, frameId) | recordModel("face", tick.face, now, frameId);
      // A drop needs a new camera frame (M1 definition).
      if (tick.newFrame) flags |= bit(TICK_NEW_FRAME);
      else flags &= ~bit(TICK_DROPPED);
      const rendered = tick.rendered !== false;
      if (rendered) flags |= bit(TICK_RENDERED);

      // Camera frames from the presentedFrames delta; the first frame-known tick sets the baseline.
      let cameraFrames = 0;
      let unobserved = 0;
      const newVideoFrame = frameId > 0 ? frameId !== lastFrameId : tick.newFrame;
      if (frameId > 0) {
        flags |= bit(TICK_FRAME_KNOWN);
        const presented = tick.presentedFrames;
        if (finite(presented)) {
          if (lastPresentedFrames !== null && presented >= lastPresentedFrames) {
            cameraFrames = presented - lastPresentedFrames;
            // The tick observes at most one of the frames presented since the previous tick.
            unobserved = Math.max(0, cameraFrames - (newVideoFrame ? 1 : 0));
          }
          lastPresentedFrames = presented;
        }
      } else {
        lastPresentedFrames = null;
      }
      lastFrameId = frameId;

      if (tick.latencyUnavailable === true) flags |= bit(TICK_LATENCY_UNAVAILABLE);
      if (finite(tick.pipelineLatencyMs)) push(latency, now, Math.max(0, tick.pipelineLatencyMs));
      if (tick.frameTimeOrigin !== undefined) frameTimeOrigin = tick.frameTimeOrigin;

      // Render gap: time between two drawn frames with a new camera frame in between.
      if (newVideoFrame) frameSinceRender = true;
      let renderGapMs = Number.NaN;
      if (rendered) {
        if (lastRenderedAt !== null && frameSinceRender) renderGapMs = now - lastRenderedAt;
        lastRenderedAt = now;
        frameSinceRender = false;
      }

      let uploads = 0;
      if (finite(tick.videoTextureUploads)) {
        flags |= bit(TICK_UPLOADS_KNOWN);
        if (lastUploads !== null && tick.videoTextureUploads >= lastUploads) uploads = tick.videoTextureUploads - lastUploads;
        lastUploads = tick.videoTextureUploads;
      }

      const i = ticks.head;
      ticks.times[i] = now;
      ticks.flags[i] = flags;
      ticks.cameraFrames[i] = cameraFrames;
      ticks.unobserved[i] = unobserved;
      ticks.tickMs[i] = finite(tick.tickMs) ? Math.max(0, tick.tickMs) : Number.NaN;
      ticks.renderGapMs[i] = renderGapMs;
      ticks.uploads[i] = uploads;
      ticks.head = (i + 1) % ticks.times.length;
      if (ticks.size < ticks.times.length) ticks.size += 1;

      if (width > 0 && height > 0) {
        frameWidth = width;
        frameHeight = height;
      }
    },
    resetWindows() {
      baselineAt = null;
      lastTickAt = null;
      lastPresentedFrames = null;
      lastFrameId = 0;
      lastRenderedAt = null;
      frameSinceRender = false;
      lastUploads = null;
      ticks.head = 0;
      ticks.size = 0;
      clear(latency);
      clear(longTasks);
      for (const slot of Object.values(models)) {
        clear(slot.ring);
        slot.requiredSince = null;
        slot.lastRanFrameId = 0;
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
    setLongTasksSupported(supported) {
      longTasksSupported = supported;
      if (!supported) clear(longTasks);
    },
    recordLongTask(durationMs) {
      if (!longTasksSupported || !finite(durationMs)) return;
      push(longTasks, clock(), Math.max(0, durationMs));
    },
    getSnapshot() {
      // The clock is effect time; it never runs ahead of a reset baseline.
      const now = Math.max(clock(), lastTickAt ?? Number.NEGATIVE_INFINITY);
      let tickRate: number | null = null;
      let renderFps: number | null = null;
      let cameraFps: number | null = null;
      let droppedFrames: number | null = null;
      let unobservedFrames: number | null = null;
      let tickMeanMs: number | null = null;
      let tickMaxMs: number | null = null;
      let pipelineLatencyMeanMs: number | null = null;
      let pipelineLatencyMaxMs: number | null = null;
      let latencyUnavailable: number | null = null;
      let longestRenderGapMs: number | null = null;
      let longTaskCount: number | null = null;
      let videoTextureUploads: number | null = null;
      let ticksInWindow: TickAggregate | null = null;
      if (covered(baselineAt, now)) {
        const a = aggregateTicks(ticks, now - windowMs, now, tickScratch);
        if (a.complete) {
          ticksInWindow = a;
          tickRate = rate(a.count);
          renderFps = rate(flagCount(a, TICK_RENDERED));
          droppedFrames = flagCount(a, TICK_DROPPED);
          if (a.tickCount > 0) {
            tickMeanMs = a.tickSum / a.tickCount;
            tickMaxMs = a.tickMax;
          }
          if (a.renderGapMax >= 0) longestRenderGapMs = a.renderGapMax;
          if (a.count > 0 && flagCount(a, TICK_UPLOADS_KNOWN) === a.count) videoTextureUploads = a.uploads;
          if (allFrameKnown(a)) {
            cameraFps = rate(a.cameraFrames);
            unobservedFrames = a.unobserved;
            latencyUnavailable = flagCount(a, TICK_LATENCY_UNAVAILABLE);
            const l = aggregate(latency, now - windowMs, now, scratch);
            if (l.complete && l.count > 0) {
              pipelineLatencyMeanMs = l.sum / l.count;
              pipelineLatencyMaxMs = l.max;
            }
          }
        }
        if (longTasksSupported) {
          const lt = aggregate(longTasks, now - windowMs, now, scratch);
          if (lt.complete) longTaskCount = lt.count;
        }
      }
      const hand = modelSnapshot("hand", now, ticksInWindow);
      const face = modelSnapshot("face", now, ticksInWindow);
      return Object.freeze({
        t: now,
        windowMs,
        captureState,
        tickRate,
        renderFps,
        cameraFps,
        droppedFrames,
        unobservedFrames,
        tickMeanMs,
        tickMaxMs,
        pipelineLatencyMeanMs,
        pipelineLatencyMaxMs,
        latencyUnavailable,
        frameTimeOrigin,
        longestRenderGapMs,
        longTasks: longTaskCount,
        videoTextureUploads,
        hand,
        face,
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
