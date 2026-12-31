/**
 * Dev-only Benchmark_Runner (M4.3 Requirement 2; design "Benchmark_Runner").
 *
 * Records one Benchmark_Scenario for a warm-up and a measurement period from
 * the Orchestrator's frame tap, and returns one BenchmarkResult. It only
 * reads: it never schedules frames, changes effects or changes settings. The
 * operator (or Playwright) sets the scenario up through the normal UI first.
 *
 * Time. Sample times are the Orchestrator's effect time (`tick.now`); the
 * Paused_State invalidates a run, so effect time and wall time agree inside a
 * valid run.
 *
 * Privacy. The result holds numbers, enum names, timestamps, the user agent
 * and the commit. Landmarks only feed the in-memory stability sums.
 */
import type { ModelTickStatus } from "../../engines/scheduler/frameScheduler";
import type { FrameTapSample, OrchestratorSnapshot, PlaygroundOrchestrator } from "../../features/playground/orchestrator";
import type { CameraSettings, QualityTierHistoryEntry } from "../../engines/diagnostics/diagnosticsCollector";
import { createSeries, summarize, summarizeRate, type RateSummary, type Series, type Summary } from "./series";
import { createStabilityAccumulator, type FaceStability, type HandStability } from "./stability";

export const BENCHMARK_SCENARIOS = Object.freeze(["camera-only", "hand", "face-hand", "active-effects", "match"] as const);
export type BenchmarkScenario = (typeof BENCHMARK_SCENARIOS)[number];
export type BenchmarkRunType = "device" | "synthetic";
export type StabilityMode = "still" | "motion";

export const BENCHMARK_DEFAULTS = Object.freeze({
  WARMUP_MS: 10_000,
  MEASURE_MS: 30_000,
  /** Expected maximum event rate used to size each series; series grow beyond it. */
  SERIES_EVENTS_PER_S: 240,
  /** Per-minute values are reported for runs at least this long (Sustained_Run). */
  PER_MINUTE_MIN_MS: 120_000,
  /** Extra time after the planned end before a run without ticks fails. */
  TIMEOUT_SLACK_MS: 15_000,
  /** PROVISIONAL. Minimum hand inference frames with landmarks for a stability run to be valid. */
  MIN_STABILITY_SAMPLES: 20,
});

export const BENCHMARK_RESULT_SCHEMA_VERSION = 1;

export interface BenchmarkOptions {
  readonly scenario: BenchmarkScenario;
  readonly runType: BenchmarkRunType;
  /** Free-text note for the report, for example the change under test. */
  readonly label?: string;
  readonly stability?: StabilityMode;
  readonly warmupMs?: number;
  readonly measureMs?: number;
}

export type BenchmarkTarget = Pick<PlaygroundOrchestrator, "setFrameTap" | "subscribe" | "getSnapshot" | "diagnostics">;

export interface OutgoingVideoStats {
  /** `RTCStats.id` of the outbound stream; a different id means a different stream. */
  readonly id?: string;
  readonly framesSent: number;
  readonly frameWidth: number | null;
  readonly frameHeight: number | null;
  /** `RTCStats.timestamp`, ms. */
  readonly timestamp: number;
}

export interface EnvironmentInfo {
  readonly userAgent: string;
  readonly userAgentBrands: readonly string[] | null;
  readonly platform: string | null;
  readonly hardwareConcurrency: number | null;
  readonly deviceMemoryGb: number | null;
  readonly devicePixelRatio: number | null;
  readonly screen: { readonly width: number; readonly height: number } | null;
}

export interface BenchmarkEnvironment {
  readonly commit: string;
  isHidden(): boolean;
  /** `performance.memory.usedJSHeapSize` (approximate, Chrome only) or `null`. */
  heapUsedBytes(): number | null;
  /** Starts a Long Tasks observer for the run; `null` when unsupported. Returns the disconnect function. */
  observeLongTasks(onEntry: (durationMs: number) => void): (() => void) | null;
  /** Outgoing video of a connected Match; `null` when no Match is connected. */
  readonly rtc: {
    connected(): boolean;
    outgoingVideo(): Promise<OutgoingVideoStats | null>;
  } | null;
  describe(): EnvironmentInfo;
  recordedAt(): string;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface GlCounts {
  readonly geometries: number | null;
  readonly textures: number | null;
  readonly programs: number | null;
}

export interface BenchmarkResult {
  readonly schemaVersion: typeof BENCHMARK_RESULT_SCHEMA_VERSION;
  readonly kind: "josschat-benchmark";
  readonly commit: string;
  readonly recordedAt: string;
  readonly runType: BenchmarkRunType;
  readonly scenario: BenchmarkScenario;
  readonly label: string | null;
  readonly stabilityMode: StabilityMode | null;
  readonly warmupMs: number;
  readonly measureMs: number;
  /** Effect time actually covered by measurement samples. */
  readonly measuredMs: number;
  readonly valid: boolean;
  readonly invalidReasons: readonly string[];
  readonly environment: EnvironmentInfo;
  readonly camera: {
    readonly settings: CameraSettings | null;
    readonly resolution: { readonly width: number; readonly height: number } | null;
  };
  readonly delegates: { readonly hand: string | null; readonly face: string | null };
  readonly quality: {
    readonly tierAtStart: string;
    readonly modeAtStart: string;
    readonly tierChanges: number;
    readonly history: readonly QualityTierHistoryEntry[];
  };
  /** True when every measured tick carried a Video_Frame id. */
  readonly frameIdentity: boolean;
  readonly frameTimeOrigin: "capture" | "presentation" | null;
  readonly rates: {
    readonly tickRate: RateSummary;
    readonly renderFps: RateSummary;
    /** `null` without frame identity. */
    readonly cameraFps: RateSummary | null;
    readonly trackingHz: { readonly hand: RateSummary; readonly face: RateSummary };
    readonly usefulTrackingHz: { readonly hand: RateSummary | null; readonly face: RateSummary | null };
  };
  readonly counts: {
    readonly ticks: number;
    readonly renderedFrames: number;
    readonly cameraFrames: number | null;
    readonly droppedFrames: number;
    readonly unobservedFrames: number | null;
    readonly redundantInference: { readonly hand: number | null; readonly face: number | null };
    readonly longTasks: number | null;
    readonly latencyUnavailable: number;
    readonly videoTextureUploads: number | null;
  };
  readonly durations: {
    readonly tickMs: Summary;
    readonly tickIntervalMs: Summary;
    readonly renderIntervalMs: Summary;
    readonly inferenceMs: { readonly hand: Summary; readonly face: Summary };
    readonly pipelineLatencyMs: Summary;
    readonly longTaskMs: Summary | null;
  };
  readonly longestRenderGapMs: number | null;
  readonly stability: { readonly hand: HandStability | null; readonly face: FaceStability | null };
  readonly memory: {
    /** Approximate (`performance.memory`); compare only after a forced GC. */
    readonly heapUsedStartBytes: number | null;
    readonly heapUsedEndBytes: number | null;
    readonly glStart: GlCounts | null;
    readonly glEnd: GlCounts | null;
  };
  readonly rtc: { readonly framesPerSecond: number | null; readonly frameWidth: number | null; readonly frameHeight: number | null } | null;
  /** Effects seen active during measurement; `null` outside the active-effects scenario. */
  readonly effectsSeen: { readonly fireball: boolean; readonly shield: boolean; readonly ghost: boolean } | null;
  readonly perMinute: readonly PerMinute[] | null;
  readonly seriesGrowths: number;
}

export interface PerMinute {
  readonly minute: number;
  readonly renderFps: number;
  readonly tickRate: number;
  readonly usefulTrackingHzHand: number | null;
  readonly inferenceHandMs: Summary;
  readonly tierChanges: number;
}

const DROP_STATUSES: ReadonlySet<ModelTickStatus> = new Set<ModelTickStatus>(["budget-skipped", "busy", "stale-timestamp"]);

export class BenchmarkSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchmarkSetupError";
  }
}

function positive(value: number | undefined, fallback: number, name: string, min: number): number {
  const v = value ?? fallback;
  if (!Number.isFinite(v) || v < min) throw new BenchmarkSetupError(`${name} must be a number of at least ${min} ms`);
  return v;
}

/** Checks the first measured tick against the scenario's model requirements. Returns an error message or null. */
export function scenarioMismatch(scenario: BenchmarkScenario, sample: Pick<FrameTapSample, "tick" | "activeEffect">, matchConnected: boolean): string | null {
  const hand = sample.tick.hand.status !== "not-required";
  const face = sample.tick.face.status !== "not-required";
  switch (scenario) {
    case "camera-only":
      return hand || face ? "camera-only needs no tracking model: choose None or turn Gesture tracking off" : null;
    case "hand":
      return hand && !face ? null : "hand needs hand tracking only (Gesture_Mode idle, or Spell)";
    case "face-hand":
      return hand && face ? null : "face-hand needs face and hand tracking (Ghost active)";
    case "active-effects":
      return hand ? null : "active-effects needs hand tracking";
    case "match":
      if (!matchConnected) return "match needs a connected Match";
      return hand ? null : "match needs hand tracking with an active effect";
  }
}

/**
 * Outgoing frame rate from two `outbound-rtp` readings, or the reason the pair
 * cannot give one: a missing reading, another stream, a counter reset, a
 * non-finite or non-increasing interval, or a non-finite rate.
 */
export function outgoingFrameRate(
  start: OutgoingVideoStats | null,
  end: OutgoingVideoStats | null,
): { readonly fps: number } | { readonly reason: string } {
  if (start === null || end === null) return { reason: "no outgoing video stats" };
  if (start.id !== undefined && end.id !== undefined && start.id !== end.id) return { reason: "outgoing video stream changed" };
  const counters = [start.framesSent, end.framesSent];
  if (counters.some((n) => !Number.isFinite(n) || n < 0)) return { reason: "invalid outgoing frame counter" };
  if (end.framesSent < start.framesSent) return { reason: "outgoing frame counter reset" };
  const elapsed = end.timestamp - start.timestamp;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return { reason: "invalid outgoing stats interval" };
  const fps = ((end.framesSent - start.framesSent) * 1000) / elapsed;
  if (!Number.isFinite(fps) || fps < 0) return { reason: "invalid outgoing frame rate" };
  return { fps };
}

function copyGl(stats: FrameTapSample["renderStats"]): GlCounts | null {
  return stats ? { geometries: stats.geometries, textures: stats.textures, programs: stats.programs } : null;
}

/**
 * Runs one benchmark. Rejects with `BenchmarkSetupError` when the camera loop
 * is not running or the scenario does not match the app state; otherwise
 * resolves with a result that may be marked invalid.
 */
export function runBenchmark(target: BenchmarkTarget, env: BenchmarkEnvironment, options: BenchmarkOptions): Promise<BenchmarkResult> {
  return new Promise<BenchmarkResult>((resolve, reject) => {
    if (!BENCHMARK_SCENARIOS.includes(options.scenario)) {
      reject(new BenchmarkSetupError(`unknown scenario; use one of ${BENCHMARK_SCENARIOS.join(", ")}`));
      return;
    }
    if (options.runType !== "device" && options.runType !== "synthetic") {
      reject(new BenchmarkSetupError('runType must be "device" or "synthetic"'));
      return;
    }
    if (options.stability !== undefined && options.stability !== "still" && options.stability !== "motion") {
      reject(new BenchmarkSetupError('stability must be "still" or "motion"'));
      return;
    }
    let warmupMs: number;
    let measureMs: number;
    try {
      warmupMs = positive(options.warmupMs, BENCHMARK_DEFAULTS.WARMUP_MS, "warmupMs", 0);
      measureMs = positive(options.measureMs, BENCHMARK_DEFAULTS.MEASURE_MS, "measureMs", 1000);
    } catch (cause) {
      reject(cause);
      return;
    }
    const startSnapshot = target.getSnapshot();
    if (startSnapshot.phase !== "running") {
      reject(new BenchmarkSetupError("start the camera first: the camera loop is not running"));
      return;
    }

    const capacity = (measureMs / 1000) * BENCHMARK_DEFAULTS.SERIES_EVENTS_PER_S;
    const tickMs = createSeries(capacity);
    const tickInterval = createSeries(capacity);
    const renderInterval = createSeries(capacity);
    const inferenceHand = createSeries(capacity);
    const inferenceFace = createSeries(capacity);
    const latency = createSeries(capacity);
    const longTaskMs = createSeries(capacity / 10);
    const allSeries: Series[] = [tickMs, tickInterval, renderInterval, inferenceHand, inferenceFace, latency, longTaskMs];
    const seconds = Math.floor(measureMs / 1000);
    const perSecond = {
      ticks: new Float64Array(seconds),
      rendered: new Float64Array(seconds),
      camera: new Float64Array(seconds),
      ranHand: new Float64Array(seconds),
      ranFace: new Float64Array(seconds),
      usefulHand: new Float64Array(seconds),
      usefulFace: new Float64Array(seconds),
    };
    const perMinuteEnabled = measureMs >= BENCHMARK_DEFAULTS.PER_MINUTE_MIN_MS;
    const minutes = perMinuteEnabled ? Math.floor(measureMs / 60_000) : 0;
    const perMinuteCounts = {
      ticks: new Float64Array(minutes),
      rendered: new Float64Array(minutes),
      usefulHand: new Float64Array(minutes),
      tierChanges: new Float64Array(minutes),
    };
    const stability = createStabilityAccumulator();
    const invalid = new Set<string>();
    const effectsSeen = { fireball: false, shield: false, ghost: false };

    let phase: "waiting" | "warmup" | "measure" | "done" = "waiting";
    let warmupEndsAt = 0;
    let measureStartedAt = 0;
    let lastSampleAt = 0;
    let prevTickAt: number | null = null;
    let prevRenderedAt: number | null = null;
    let frameSinceRender = false;
    let longestRenderGap = Number.NEGATIVE_INFINITY;
    let prevFrameId = 0;
    let prevPresented: number | null = null;
    let prevUploads: number | null = null;
    let frameUnknownTicks = 0;
    let frameTimeOrigin: BenchmarkResult["frameTimeOrigin"] = null;
    const lastRanFrame = { hand: 0, face: 0 };
    const counts = {
      ticks: 0,
      rendered: 0,
      camera: 0,
      unobserved: 0,
      dropped: 0,
      ranHand: 0,
      ranFace: 0,
      usefulHand: 0,
      usefulFace: 0,
      redundantHand: 0,
      redundantFace: 0,
      latencyUnavailable: 0,
      uploads: 0,
      uploadsKnown: true,
      tierChanges: 0,
      longTasks: 0,
    };
    let prevTier = startSnapshot.qualityTier;
    let frameWidth = 0;
    let frameHeight = 0;
    let heapStart: number | null = null;
    let glStart: GlCounts | null = null;
    let glEnd: GlCounts | null = null;
    let rtcStart: Promise<OutgoingVideoStats | null> | null = null;

    const stopLongTasks = env.observeLongTasks((durationMs) => {
      if (phase !== "measure") return;
      counts.longTasks += 1;
      longTaskMs.push(lastSampleAt, durationMs);
    });

    function checkSnapshot(snap: OrchestratorSnapshot): void {
      if (snap.phase === "paused") invalid.add("paused (tab hidden)");
      else if (snap.phase === "idle") invalid.add("camera stopped");
      else if (snap.phase === "error") invalid.add("camera loop error");
      else if (snap.phase === "disposed") invalid.add("disposed");
      if (snap.models === "error") invalid.add("model load error");
      const manualChange =
        snap.qualityMode !== startSnapshot.qualityMode || (snap.qualityMode === "manual" && snap.qualityTier !== startSnapshot.qualityTier);
      if (manualChange) invalid.add("quality changed by hand");
      if (snap.phase !== "running") finish();
    }
    const unsubscribe = target.subscribe(checkSnapshot);
    const timeout = env.setTimeout(() => {
      invalid.add("timeout: no camera loop ticks");
      finish();
    }, warmupMs + measureMs + BENCHMARK_DEFAULTS.TIMEOUT_SLACK_MS);

    function bucket(at: number, size: number, length: number): number {
      const index = Math.floor((at - measureStartedAt) / size);
      return index >= 0 && index < length ? index : -1;
    }

    function measure(sample: FrameTapSample): void {
      const t = sample.tick;
      const now = t.now;
      if (options.scenario === "active-effects") {
        const states = target.getSnapshot().effectStates;
        if (states) {
          if (states.fireball !== "idle" && states.fireball !== "cooldown") effectsSeen.fireball = true;
          if (states.shield === "raised") effectsSeen.shield = true;
          if (states.ghost === "transformed") effectsSeen.ghost = true;
        }
      }
      const second = bucket(now, 1000, seconds);
      const minute = perMinuteEnabled ? bucket(now, 60_000, minutes) : -1;
      counts.ticks += 1;
      if (second >= 0) perSecond.ticks[second]! += 1;
      if (minute >= 0) perMinuteCounts.ticks[minute]! += 1;
      tickMs.push(now, sample.tickMs);
      if (prevTickAt !== null) tickInterval.push(now, now - prevTickAt);
      prevTickAt = now;

      const frame = sample.frame;
      const frameId = frame ? frame.frameId : 0;
      const newVideoFrame = frame ? frameId !== prevFrameId : t.newFrame;
      if (frame) {
        if (frame.frameTimeOrigin !== null) frameTimeOrigin = frame.frameTimeOrigin;
        if (prevPresented !== null && frame.presentedFrames >= prevPresented) {
          const delta = frame.presentedFrames - prevPresented;
          counts.camera += delta;
          counts.unobserved += Math.max(0, delta - (newVideoFrame ? 1 : 0));
          if (second >= 0) perSecond.camera[second]! += delta;
        }
        prevPresented = frame.presentedFrames;
      } else {
        frameUnknownTicks += 1;
        prevPresented = null;
      }
      prevFrameId = frameId;

      if (newVideoFrame) frameSinceRender = true;
      if (sample.rendered) {
        counts.rendered += 1;
        if (second >= 0) perSecond.rendered[second]! += 1;
        if (minute >= 0) perMinuteCounts.rendered[minute]! += 1;
        if (prevRenderedAt !== null) {
          renderInterval.push(now, now - prevRenderedAt);
          if (frameSinceRender) longestRenderGap = Math.max(longestRenderGap, now - prevRenderedAt);
        }
        prevRenderedAt = now;
        frameSinceRender = false;
      }

      if (t.newFrame && (DROP_STATUSES.has(t.hand.status) || DROP_STATUSES.has(t.face.status))) counts.dropped += 1;

      if (t.hand.status === "ran") {
        counts.ranHand += 1;
        if (second >= 0) perSecond.ranHand[second]! += 1;
        inferenceHand.push(now, t.hand.durationMs);
        if (frameId > 0) {
          if (frameId === lastRanFrame.hand) counts.redundantHand += 1;
          else {
            counts.usefulHand += 1;
            if (second >= 0) perSecond.usefulHand[second]! += 1;
            if (minute >= 0) perMinuteCounts.usefulHand[minute]! += 1;
          }
          lastRanFrame.hand = frameId;
        }
        const hand = sample.hands[0];
        if (hand && t.hand.timestampMs !== null) stability.addHand(hand.handId, hand.landmarks, hand.smoothed, t.hand.timestampMs);
      }
      if (t.face.status === "ran") {
        counts.ranFace += 1;
        if (second >= 0) perSecond.ranFace[second]! += 1;
        inferenceFace.push(now, t.face.durationMs);
        if (frameId > 0) {
          if (frameId === lastRanFrame.face) counts.redundantFace += 1;
          else {
            counts.usefulFace += 1;
            if (second >= 0) perSecond.usefulFace[second]! += 1;
          }
          lastRanFrame.face = frameId;
        }
        if (sample.face) stability.addFace(sample.face.points);
      }

      if (Number.isFinite(sample.pipelineLatencyMs)) latency.push(now, sample.pipelineLatencyMs);
      if (sample.latencyUnavailable) counts.latencyUnavailable += 1;

      const uploads = sample.renderStats ? sample.renderStats.videoTextureUploads : null;
      if (uploads === null) counts.uploadsKnown = false;
      else {
        if (prevUploads !== null) counts.uploads += Math.max(0, uploads - prevUploads);
        prevUploads = uploads;
      }

      if (sample.qualityTier !== prevTier) {
        counts.tierChanges += 1;
        if (minute >= 0) perMinuteCounts.tierChanges[minute]! += 1;
        prevTier = sample.qualityTier;
      }
      if (sample.frameWidth > 0) {
        frameWidth = sample.frameWidth;
        frameHeight = sample.frameHeight;
      }
      glEnd = copyGl(sample.renderStats);
    }

    target.setFrameTap({
      onTick(sample) {
        if (phase === "done") return;
        const now = sample.tick.now;
        lastSampleAt = now;
        if (env.isHidden()) invalid.add("tab hidden");
        if (phase === "waiting") {
          const mismatch = scenarioMismatch(options.scenario, sample, env.rtc?.connected() ?? false);
          if (mismatch !== null) {
            phase = "done";
            cleanup();
            reject(new BenchmarkSetupError(mismatch));
            return;
          }
          phase = "warmup";
          warmupEndsAt = now + warmupMs;
        }
        // The scenario must hold for the whole run, not only on the first tick.
        const changed = scenarioMismatch(options.scenario, sample, env.rtc?.connected() ?? false);
        if (changed !== null) invalid.add(`scenario changed: ${changed}`);
        if (phase === "warmup") {
          if (now < warmupEndsAt) {
            // Baselines for delta values, so the first measured tick has a predecessor.
            prevFrameId = sample.frame ? sample.frame.frameId : 0;
            prevPresented = sample.frame ? sample.frame.presentedFrames : null;
            prevUploads = sample.renderStats ? sample.renderStats.videoTextureUploads : null;
            prevTier = sample.qualityTier;
            if (sample.frame) {
              if (sample.tick.hand.status === "ran") lastRanFrame.hand = sample.frame.frameId;
              if (sample.tick.face.status === "ran") lastRanFrame.face = sample.frame.frameId;
            }
            return;
          }
          phase = "measure";
          measureStartedAt = now;
          heapStart = env.heapUsedBytes();
          glStart = copyGl(sample.renderStats);
          rtcStart = env.rtc && options.scenario === "match" ? env.rtc.outgoingVideo() : null;
          // The measurement period is [measureStartedAt, measureStartedAt + measureMs).
          measure(sample);
          return;
        }
        if (now >= measureStartedAt + measureMs) {
          finish();
          return;
        }
        measure(sample);
      },
      onRemoved(cause) {
        invalid.add(`frame tap failed: ${cause instanceof Error ? cause.name : "error"}`);
        finish();
      },
    });

    function cleanup(): void {
      target.setFrameTap(null);
      unsubscribe();
      stopLongTasks?.();
      env.clearTimeout(timeout);
    }

    function finish(): void {
      if (phase === "done") return;
      const wasMeasuring = phase === "measure";
      phase = "done";
      cleanup();
      if (!wasMeasuring) invalid.add("measurement period not reached");
      const heapEnd = env.heapUsedBytes();
      const rtcEnd = env.rtc && options.scenario === "match" ? env.rtc.outgoingVideo() : null;
      Promise.all([rtcStart ?? Promise.resolve(null), rtcEnd ?? Promise.resolve(null)])
        .catch(() => [null, null] as const)
        .then(([start, end]) => resolve(buildResult(heapEnd, start, end)));
    }

    function buildResult(heapEnd: number | null, rtcStartStats: OutgoingVideoStats | null, rtcEndStats: OutgoingVideoStats | null): BenchmarkResult {
      const measuredMs = Math.max(0, Math.min(measureMs, lastSampleAt - measureStartedAt));
      const frameIdentity = counts.ticks > 0 && frameUnknownTicks === 0;
      const fullSeconds = Math.min(seconds, Math.floor(measuredMs / 1000));
      const rate = (perSec: Float64Array, total: number) => summarizeRate(perSec.subarray(0, fullSeconds), total, measuredMs);
      const snapshot = target.diagnostics.getSnapshot();
      let rtc: BenchmarkResult["rtc"] = null;
      if (options.scenario === "match") {
        const rate = outgoingFrameRate(rtcStartStats, rtcEndStats);
        rtc = {
          framesPerSecond: "fps" in rate ? rate.fps : null,
          frameWidth: rtcEndStats?.frameWidth ?? null,
          frameHeight: rtcEndStats?.frameHeight ?? null,
        };
        if ("reason" in rate) invalid.add(rate.reason);
      }
      if (options.scenario === "active-effects" && !effectsSeen.fireball && !effectsSeen.shield && !effectsSeen.ghost) {
        invalid.add("no effect was active during measurement");
      }
      const stabilityMode = options.stability ?? null;
      const handStability = stabilityMode === null ? null : narrowHand(stability.hand(frameWidth), stabilityMode);
      if (handStability !== null) {
        if (handStability.samples < BENCHMARK_DEFAULTS.MIN_STABILITY_SAMPLES) {
          invalid.add(`insufficient landmark samples: ${handStability.samples} < ${BENCHMARK_DEFAULTS.MIN_STABILITY_SAMPLES}`);
        } else if (stabilityMode === "still" && handStability.jitterRms === null) {
          invalid.add("no Stationary_Jitter measured");
        } else if (stabilityMode === "motion" && handStability.motionLagMs === null) {
          invalid.add("hand moved too slowly for a Motion_Lag estimate");
        }
      }
      const perMinute: PerMinute[] | null = perMinuteEnabled
        ? Array.from({ length: Math.min(minutes, Math.floor(measuredMs / 60_000)) }, (_, m) => ({
            minute: m + 1,
            renderFps: perMinuteCounts.rendered[m]! / 60,
            tickRate: perMinuteCounts.ticks[m]! / 60,
            usefulTrackingHzHand: frameIdentity ? perMinuteCounts.usefulHand[m]! / 60 : null,
            inferenceHandMs: summarize(inferenceHand.valuesBetween(measureStartedAt + m * 60_000, measureStartedAt + (m + 1) * 60_000)),
            tierChanges: perMinuteCounts.tierChanges[m]!,
          }))
        : null;
      return {
        schemaVersion: BENCHMARK_RESULT_SCHEMA_VERSION,
        kind: "josschat-benchmark",
        commit: env.commit,
        recordedAt: env.recordedAt(),
        runType: options.runType,
        scenario: options.scenario,
        label: options.label ?? null,
        stabilityMode,
        warmupMs,
        measureMs,
        measuredMs,
        valid: invalid.size === 0,
        invalidReasons: [...invalid],
        environment: env.describe(),
        camera: { settings: snapshot.cameraSettings, resolution: frameWidth > 0 ? { width: frameWidth, height: frameHeight } : null },
        delegates: { hand: snapshot.hand.delegate, face: snapshot.face.delegate },
        quality: {
          tierAtStart: startSnapshot.qualityTier,
          modeAtStart: startSnapshot.qualityMode,
          tierChanges: counts.tierChanges,
          history: target.diagnostics.getQualityTierHistory(),
        },
        frameIdentity,
        frameTimeOrigin,
        rates: {
          tickRate: rate(perSecond.ticks, counts.ticks),
          renderFps: rate(perSecond.rendered, counts.rendered),
          cameraFps: frameIdentity ? rate(perSecond.camera, counts.camera) : null,
          trackingHz: { hand: rate(perSecond.ranHand, counts.ranHand), face: rate(perSecond.ranFace, counts.ranFace) },
          usefulTrackingHz: {
            hand: frameIdentity ? rate(perSecond.usefulHand, counts.usefulHand) : null,
            face: frameIdentity ? rate(perSecond.usefulFace, counts.usefulFace) : null,
          },
        },
        counts: {
          ticks: counts.ticks,
          renderedFrames: counts.rendered,
          cameraFrames: frameIdentity ? counts.camera : null,
          droppedFrames: counts.dropped,
          unobservedFrames: frameIdentity ? counts.unobserved : null,
          redundantInference: {
            hand: frameIdentity ? counts.redundantHand : null,
            face: frameIdentity ? counts.redundantFace : null,
          },
          longTasks: stopLongTasks ? counts.longTasks : null,
          latencyUnavailable: counts.latencyUnavailable,
          videoTextureUploads: counts.uploadsKnown && counts.ticks > 0 ? counts.uploads : null,
        },
        durations: {
          tickMs: summarize(tickMs.values()),
          tickIntervalMs: summarize(tickInterval.values()),
          renderIntervalMs: summarize(renderInterval.values()),
          inferenceMs: { hand: summarize(inferenceHand.values()), face: summarize(inferenceFace.values()) },
          pipelineLatencyMs: summarize(latency.values()),
          longTaskMs: stopLongTasks ? summarize(longTaskMs.values()) : null,
        },
        longestRenderGapMs: longestRenderGap >= 0 ? longestRenderGap : null,
        stability: {
          hand: handStability,
          face: stabilityMode === "still" ? stability.face(frameWidth) : null,
        },
        memory: { heapUsedStartBytes: heapStart, heapUsedEndBytes: heapEnd, glStart, glEnd },
        rtc,
        effectsSeen: options.scenario === "active-effects" ? { ...effectsSeen } : null,
        perMinute,
        seriesGrowths: allSeries.reduce((sum, s) => sum + s.growths, 0),
      };
    }
  });
}

/** Keeps only the aggregate the stability mode measures: jitter for `"still"`, lag for `"motion"`. */
function narrowHand(hand: HandStability, mode: StabilityMode): HandStability {
  return mode === "still"
    ? { ...hand, motionLagMs: null }
    : { ...hand, jitterRms: null, jitterPx: null };
}
