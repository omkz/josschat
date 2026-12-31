/**
 * Frame scheduler for the orchestrator tick (design "Runtime loop ownership",
 * steps 1 to 4; Requirements 4.5, 4.6, 6.11, 6.12).
 *
 * Framework-independent: no Svelte, no DOM globals, no `requestAnimationFrame`.
 * The orchestrator owns the loop and calls `tick` once per animation frame. The
 * clock and the model runner are injected so the scheduler is testable.
 *
 * Per tick:
 * 1. Render delta: `now - previousTickAt`, clamped with `clampDeltaMs`
 *    (Requirement 6.12). The first tick after creation or `reset` reports 0.
 * 2. New camera frame (M4.3 O1): with a Video_Frame id (`TickInput.frameId`),
 *    a model has a new frame only when the id differs from the id of its own
 *    last `"ran"` outcome, so it never runs twice on one camera frame. Without
 *    an id, the frame source must have `readyState >= HAVE_CURRENT_DATA` and a
 *    `currentTime` (or element) different from the last one seen (M1
 *    fallback). Without a new frame no model runs; rendering still runs.
 * 3. Due check (M4.3 O2): only the required models are considered. Each model
 *    keeps a cadence anchor, the scheduled time of its last run. It is due
 *    when it has no anchor (creation/reset), or when the cadence time reaches
 *    `anchor + interval × (1 - CADENCE_SLACK_RATIO)`, with `interval = 1000 /
 *    hz` (Requirement 4.5). The slack absorbs tick and frame-time jitter, so a
 *    30 Hz target on a 60 Hz tick grid no longer slips to every third tick.
 *    After a run the anchor advances by one interval, which keeps the phase
 *    and the average rate at or below the target; when that leaves it more
 *    than one interval behind the cadence time (a stall, a pause), it moves to
 *    the cadence time, so missed runs are never replayed. A non-positive or
 *    non-finite cadence is never due.
 *
 *    Cadence time, on effect time (`TickInput.frameTime` is converted by the
 *    caller): with frame identity, the frame's Frame_Time. A frame without a
 *    finite Frame_Time gets an estimate: the last valid Frame_Time plus the
 *    tick time elapsed since the tick that saw it (Requirement 3.5). The
 *    estimate stays on the Frame_Time origin, so tracking continues through a
 *    long outage without freezing, and it advances only as fast as ticks do,
 *    so it cannot run a model early beyond tick jitter. Times of another
 *    origin (presentation or raw tick time) are never substituted: they are
 *    later than the capture time, and mixing them in would run a model early. Before any cadence time is
 *    known (after creation or `reset`) the tick time is used; it is never
 *    earlier than the capture, so an anchor set from it can only be late. The
 *    same applies to a first Frame_Time older than `MAX_FIRST_FRAME_AGE_MS`.
 *    A Frame_Time after the tick time is capped at the tick time.
 *    Without frame identity, or when the caller passes no `frameTime`, the
 *    tick time is the cadence time (M1 fallback).
 *    The cadence time is clamped so it never decreases, so an out-of-order
 *    frame time cannot make a model due early or move an anchor backward.
 *    Each estimated frame time is counted (`getCadenceFallbacks`).
 * 4. Order and budget: hand runs before face. The first model always runs. The
 *    second due model runs only if the elapsed time since the tick started is
 *    within `FRAME_INFERENCE_BUDGET_MS`; otherwise it is budget-skipped, its
 *    `lastRunAt` is not advanced (so it stays due) and its `consecutiveSkips`
 *    is incremented. A model whose `consecutiveSkips` has reached
 *    `MAX_CONSECUTIVE_MODEL_SKIPS` is forced: it runs first on its next due
 *    tick regardless of the budget, pre-empting the other model, which then
 *    faces the budget check instead. The rule is symmetric. If both models are
 *    forced in the same tick, both run (hand first), so neither exceeds the
 *    bound.
 * 5. Timestamps: each call gets `max(clockNow, lastTimestamp[model] + 1)` and,
 *    within one tick, strictly more than the previous call of that tick, so a
 *    task instance never sees a non-increasing timestamp and two calls in the
 *    same tick never share one. The timestamp is recorded before the call,
 *    because a throwing `detectForVideo` may already have consumed it.
 *
 * Runner statuses other than `"ran"` (`"busy"`, `"not-loaded"`, `"paused"`,
 * `"disposed"`, `"stale-timestamp"`) leave `lastRunAt` and `consecutiveSkips`
 * unchanged, so the model stays due and the frame is dropped, not queued
 * (Requirement 4.6). Errors thrown by the runner propagate after the
 * scheduler's own state is made consistent; `lastRunAt` is not advanced.
 */
import { clampDeltaMs } from "../render/renderTiming";
import type { ProcessFrameStatus, TrackingModel } from "../tracking/trackingEngine";

/** Values are PROVISIONAL pending Requirement 18 real-device tuning; none are measurements. */
export const FRAME_SCHEDULER = Object.freeze({
  /** PROVISIONAL. Per-tick inference time after which a second due model is skipped. */
  FRAME_INFERENCE_BUDGET_MS: 20,
  /** PROVISIONAL. Starvation bound: budget skips in a row before a model is forced to run. */
  MAX_CONSECUTIVE_MODEL_SKIPS: 2,
  /** PROVISIONAL (M4.3 O2). Share of the cadence interval a model may run early to absorb jitter. */
  CADENCE_SLACK_RATIO: 0.25,
  /**
   * PROVISIONAL (M4.3 O2). The first cadence time after creation or `reset` comes from a
   * Frame_Time only when it is at most this much older than the tick; otherwise from the
   * tick time, so an implausibly old first time cannot anchor the cadence in the past.
   */
  MAX_FIRST_FRAME_AGE_MS: 100,
});

/** `HTMLMediaElement.HAVE_CURRENT_DATA`, inlined so the module needs no DOM globals. */
export const HAVE_CURRENT_DATA = 2;

/** The subset of `HTMLVideoElement` the new-frame check reads. */
export interface VideoFrameSource {
  readonly currentTime: number;
  readonly readyState: number;
}

/** Per-model cadence; a `QualityTier` satisfies this shape. */
export interface ModelCadence {
  readonly faceHz: number;
  readonly handHz: number;
}

/** Runs one model synchronously, normally `trackingEngine.processFrame(model, video, ts)`. */
export type ModelRunner = (model: TrackingModel, timestampMs: number) => ProcessFrameStatus;

/** Decides whether the frame source holds a camera frame not seen before. */
export type NewFrameDetector = (source: VideoFrameSource) => boolean;

/**
 * Outcome for one model in one tick.
 * - `"not-required"`: the Active_Effect does not need the model.
 * - `"no-frame"`: no new camera frame this tick, so no model ran.
 * - `"not-due"`: the cadence interval has not elapsed.
 * - `"budget-skipped"`: due, but the per-tick budget was used up; stays due.
 * - otherwise the runner's `ProcessFrameStatus`.
 */
export type ModelTickStatus = "not-required" | "no-frame" | "not-due" | "budget-skipped" | ProcessFrameStatus;

export interface ModelTickOutcome {
  readonly status: ModelTickStatus;
  /** Wall-clock duration of the runner call, 0 when the runner was not called (Requirement 12.1). */
  readonly durationMs: number;
  /** Timestamp passed to the runner, or `null` when it was not called. */
  readonly timestampMs: number | null;
  /** True when the model ran ahead of the other one because it hit the skip cap. */
  readonly forced: boolean;
}

export interface TickInput {
  readonly source: VideoFrameSource;
  /** The Active_Effect's required models; others are never run. */
  readonly models: readonly TrackingModel[];
  readonly cadence: ModelCadence;
  readonly run: ModelRunner;
  /**
   * Video_Frame id from the Video_Frame_Clock (M4.3), or `null` when frame
   * identity is unknown (no rVFC, or no frame observed yet). Passed through to
   * the result for diagnostics only; it does not affect scheduling.
   */
  readonly frameId?: number | null;
  /**
   * Frame_Time of that Video_Frame on effect time (M4.3 O2); `NaN` when
   * missing. `null` or absent without frame identity: the tick time is used.
   */
  readonly frameTime?: FrameTimeInput | null;
}

export interface FrameTimeInput {
  readonly frameTimeMs: number;
}

/**
 * Which time drove the cadence this tick: the Frame_Time, an estimate for a
 * frame without one (last valid Frame_Time plus elapsed tick time), or the
 * tick time (no frame identity, or no Frame_Time known yet).
 */
export type CadenceSource = "frame" | "estimated" | "tick";

/** Reused between ticks; valid until the next `tick` call. */
export interface TickResult {
  readonly now: number;
  /** Clamped render delta for `Render_Engine.render` (Requirement 6.12). */
  readonly deltaMs: number;
  readonly newFrame: boolean;
  /** `TickInput.frameId`, or `null` when unknown. */
  readonly frameId: number | null;
  readonly cadenceSource: CadenceSource;
  readonly hand: ModelTickOutcome;
  readonly face: ModelTickOutcome;
}

export interface ModelScheduleState {
  /** Tick time of the last `"ran"` outcome, `null` when the model is due immediately. */
  readonly lastRunAt: number | null;
  readonly consecutiveSkips: number;
  /** Last timestamp issued to the current task instance, `null` for a fresh instance. */
  readonly lastTimestamp: number | null;
}

export interface FrameSchedulerOptions {
  /** Monotonic clock in ms, normally `() => performance.now()`. */
  readonly now: () => number;
  /** Defaults to `createVideoFrameDetector()`. */
  readonly isNewFrame?: NewFrameDetector;
  readonly budgetMs?: number;
  readonly maxConsecutiveSkips?: number;
  readonly cadenceSlackRatio?: number;
}

export interface FrameScheduler {
  tick(input: TickInput): TickResult;
  /**
   * Timing_Baseline reset for resume after the Paused_State (Requirement 6.11):
   * every model is due on the next new frame, skip counters are zeroed, the
   * render-delta baseline is cleared (next delta is 0) and the new-frame
   * detector forgets the last frame. Per-instance timestamps are kept, because
   * the task instances survive a pause and still need increasing timestamps.
   */
  reset(): void;
  /**
   * Call when a model's task instance is created or replaced: the new instance
   * starts its own timestamp sequence, and the model is due immediately.
   */
  resetModelInstance(model: TrackingModel): void;
  getModelState(model: TrackingModel): ModelScheduleState;
  /** Ticks with frame identity whose frame had no finite Frame_Time. */
  getCadenceFallbacks(): number;
}

/**
 * Default new-frame check (design step 1): a frame is new when the source has
 * current data and either the source object or its `currentTime` changed
 * since the last check. `forget` makes the next ready frame count as new.
 */
export function createVideoFrameDetector(): NewFrameDetector & { forget(): void } {
  let lastSource: VideoFrameSource | null = null;
  let lastTime = Number.NaN;
  const detect = (source: VideoFrameSource): boolean => {
    if (source.readyState < HAVE_CURRENT_DATA) return false;
    const time = source.currentTime;
    if (source === lastSource && time === lastTime) return false;
    lastSource = source;
    lastTime = time;
    return true;
  };
  return Object.assign(detect, {
    forget(): void {
      lastSource = null;
      lastTime = Number.NaN;
    },
  });
}

interface MutableModelState {
  lastRunAt: number | null;
  /** Scheduled cadence time of the last run; `null` when due immediately. */
  anchor: number | null;
  /** Video_Frame id of the last `"ran"` outcome; 0 when none or unknown. */
  lastFrameId: number;
  consecutiveSkips: number;
  lastTimestamp: number | null;
  inFlight: boolean;
}

interface MutableOutcome {
  status: ModelTickStatus;
  durationMs: number;
  timestampMs: number | null;
  forced: boolean;
}

interface MutableResult {
  now: number;
  deltaMs: number;
  newFrame: boolean;
  frameId: number | null;
  cadenceSource: CadenceSource;
  readonly hand: MutableOutcome;
  readonly face: MutableOutcome;
}

const MODELS: readonly TrackingModel[] = ["hand", "face"];

function createOutcome(): MutableOutcome {
  return { status: "not-required", durationMs: 0, timestampMs: null, forced: false };
}

function freshModelState(): MutableModelState {
  return { lastRunAt: null, anchor: null, lastFrameId: 0, consecutiveSkips: 0, lastTimestamp: null, inFlight: false };
}

function intervalMs(hz: number): number {
  return Number.isFinite(hz) && hz > 0 ? 1000 / hz : Number.POSITIVE_INFINITY;
}

export function createFrameScheduler(options: FrameSchedulerOptions): FrameScheduler {
  const clock = options.now;
  const defaultDetector = options.isNewFrame ? null : createVideoFrameDetector();
  const isNewFrame: NewFrameDetector = options.isNewFrame ?? defaultDetector!;
  const budgetMs = options.budgetMs ?? FRAME_SCHEDULER.FRAME_INFERENCE_BUDGET_MS;
  const maxSkips = options.maxConsecutiveSkips ?? FRAME_SCHEDULER.MAX_CONSECUTIVE_MODEL_SKIPS;
  const slackRatio = Math.min(0.49, Math.max(0, options.cadenceSlackRatio ?? FRAME_SCHEDULER.CADENCE_SLACK_RATIO));

  const states: Record<TrackingModel, MutableModelState> = { hand: freshModelState(), face: freshModelState() };
  const result: MutableResult = {
    now: 0,
    deltaMs: 0,
    newFrame: false,
    frameId: null,
    cadenceSource: "tick",
    hand: createOutcome(),
    face: createOutcome(),
  };
  let previousTickAt: number | null = null;
  let lastTickFrameId = 0;
  let lastCadenceTime = Number.NEGATIVE_INFINITY;
  // Last valid Frame_Time and the tick time it was seen at, for the elapsed-time estimate.
  let lastValidFrameTime = Number.NaN;
  let lastValidTickAt = Number.NaN;
  let cadenceFallbacks = 0;

  function setOutcome(model: TrackingModel, status: ModelTickStatus): void {
    const o = result[model];
    o.status = status;
    o.durationMs = 0;
    o.timestampMs = null;
    o.forced = false;
  }

  function isDue(model: TrackingModel, cadenceTime: number, cadence: ModelCadence): boolean {
    const interval = intervalMs(model === "hand" ? cadence.handHz : cadence.faceHz);
    if (interval === Number.POSITIVE_INFINITY) return false;
    const anchor = states[model].anchor;
    return anchor === null || cadenceTime >= anchor + interval * (1 - slackRatio);
  }

  /** Advances the anchor by one interval, or to the cadence time when that would leave it more than an interval behind. */
  function advanceAnchor(model: TrackingModel, cadenceTime: number, cadence: ModelCadence): void {
    const state = states[model];
    const interval = intervalMs(model === "hand" ? cadence.handHz : cadence.faceHz);
    const scheduled = state.anchor === null || interval === Number.POSITIVE_INFINITY ? cadenceTime : state.anchor + interval;
    state.anchor = cadenceTime - scheduled > interval ? cadenceTime : scheduled;
  }

  /** Cadence time of this tick (see module comment, step 3). */
  function cadenceTimeOf(input: TickInput, now: number, frameKnown: boolean): number {
    // A caller that passes no `frameTime` at all schedules on tick time throughout (one origin).
    const frameTimed = frameKnown && input.frameTime != null;
    const frameTimeMs = input.frameTime?.frameTimeMs ?? Number.NaN;
    let time = now;
    let source: CadenceSource = "tick";
    const known = lastCadenceTime !== Number.NEGATIVE_INFINITY;
    if (frameTimed && Number.isFinite(frameTimeMs) && (known || now - frameTimeMs <= FRAME_SCHEDULER.MAX_FIRST_FRAME_AGE_MS)) {
      time = Math.min(frameTimeMs, now);
      source = "frame";
      lastValidFrameTime = time;
      lastValidTickAt = now;
    } else if (frameTimed) {
      cadenceFallbacks += 1;
      if (Number.isFinite(lastValidFrameTime)) {
        time = lastValidFrameTime + Math.max(0, now - lastValidTickAt);
        source = "estimated";
      }
    }
    result.cadenceSource = source;
    lastCadenceTime = Math.max(lastCadenceTime, time);
    return lastCadenceTime;
  }

  function runModel(model: TrackingModel, tickNow: number, minTimestamp: number, run: ModelRunner, frameId: number): number {
    const state = states[model];
    const outcome = result[model];
    const start = clock();
    const floor = state.lastTimestamp === null ? minTimestamp : Math.max(minTimestamp, state.lastTimestamp + 1);
    const timestampMs = Math.max(start, floor);
    state.lastTimestamp = timestampMs;
    outcome.timestampMs = timestampMs;
    state.inFlight = true;
    let status: ProcessFrameStatus;
    try {
      status = run(model, timestampMs);
    } finally {
      state.inFlight = false;
      outcome.durationMs = Math.max(0, clock() - start);
    }
    outcome.status = status;
    if (status === "ran") {
      state.lastRunAt = tickNow;
      state.lastFrameId = frameId;
      state.consecutiveSkips = 0;
    }
    return timestampMs;
  }

  return {
    tick(input: TickInput): TickResult {
      const now = clock();
      result.now = now;
      result.deltaMs = previousTickAt === null ? 0 : clampDeltaMs(now - previousTickAt);
      previousTickAt = now;
      const frameId = typeof input.frameId === "number" && input.frameId > 0 ? input.frameId : 0;
      result.frameId = frameId > 0 ? frameId : null;

      const handRequired = input.models.includes("hand");
      const faceRequired = input.models.includes("face");
      if (!handRequired) states.hand.consecutiveSkips = 0;
      if (!faceRequired) states.face.consecutiveSkips = 0;

      // The M1 detector always runs, so its state stays current if frame identity is lost later.
      const detectorFrame = isNewFrame(input.source);
      const ready = input.source.readyState >= HAVE_CURRENT_DATA;
      const newFrame = frameId > 0 ? ready && frameId !== lastTickFrameId : detectorFrame;
      if (frameId > 0) lastTickFrameId = frameId;
      result.newFrame = newFrame;
      // Per model (O1): with frame identity, a frame is new for a model it has not run on yet.
      const handFrame = frameId > 0 ? ready && frameId !== states.hand.lastFrameId : newFrame;
      const faceFrame = frameId > 0 ? ready && frameId !== states.face.lastFrameId : newFrame;
      setOutcome("hand", !handRequired ? "not-required" : handFrame ? "not-due" : "no-frame");
      setOutcome("face", !faceRequired ? "not-required" : faceFrame ? "not-due" : "no-frame");
      if (!(handRequired && handFrame) && !(faceRequired && faceFrame)) return result;

      const cadenceTime = cadenceTimeOf(input, now, frameId > 0);
      const handDue = handRequired && handFrame && !states.hand.inFlight && isDue("hand", cadenceTime, input.cadence);
      const faceDue = faceRequired && faceFrame && !states.face.inFlight && isDue("face", cadenceTime, input.cadence);
      if (handRequired && states.hand.inFlight) setOutcome("hand", "busy");
      if (faceRequired && states.face.inFlight) setOutcome("face", "busy");

      const faceForced = faceDue && states.face.consecutiveSkips >= maxSkips;
      const handForced = handDue && states.hand.consecutiveSkips >= maxSkips;
      const faceFirst = faceForced && !handForced;
      const first: TrackingModel = faceFirst ? "face" : "hand";
      const second: TrackingModel = faceFirst ? "hand" : "face";

      let ranCount = 0;
      let lastIssued = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < 2; i++) {
        const model = i === 0 ? first : second;
        const due = model === "hand" ? handDue : faceDue;
        if (!due) continue;
        const forced = model === "hand" ? handForced : faceForced;
        if (ranCount > 0 && !forced && clock() - now > budgetMs) {
          states[model].consecutiveSkips += 1;
          setOutcome(model, "budget-skipped");
          continue;
        }
        result[model].forced = forced;
        lastIssued = runModel(model, now, lastIssued + 1, input.run, frameId);
        if (result[model].status === "ran") advanceAnchor(model, cadenceTime, input.cadence);
        ranCount += 1;
      }
      return result;
    },

    reset(): void {
      for (const model of MODELS) {
        states[model].lastRunAt = null;
        states[model].anchor = null;
        states[model].lastFrameId = 0;
        states[model].consecutiveSkips = 0;
      }
      previousTickAt = null;
      lastTickFrameId = 0;
      // The Video_Frame_Clock restarts its ids after a pause; a new cadence baseline starts too.
      lastCadenceTime = Number.NEGATIVE_INFINITY;
      lastValidFrameTime = Number.NaN;
      lastValidTickAt = Number.NaN;
      defaultDetector?.forget();
    },

    resetModelInstance(model: TrackingModel): void {
      const state = states[model];
      state.lastTimestamp = null;
      state.lastRunAt = null;
      state.anchor = null;
      state.lastFrameId = 0;
      state.consecutiveSkips = 0;
    },

    getModelState(model: TrackingModel): ModelScheduleState {
      const s = states[model];
      return { lastRunAt: s.lastRunAt, consecutiveSkips: s.consecutiveSkips, lastTimestamp: s.lastTimestamp };
    },

    getCadenceFallbacks: () => cadenceFallbacks,
  };
}
