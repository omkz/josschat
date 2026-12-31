import { describe, expect, it } from "vitest";
import { createDiagnosticsCollector } from "../../engines/diagnostics/diagnosticsCollector";
import type { ModelTickStatus, TickResult } from "../../engines/scheduler/frameScheduler";
import type { VideoFrameInfo } from "../../engines/scheduler/videoFrameClock";
import type { FrameTap, FrameTapSample, OrchestratorSnapshot } from "../../features/playground/orchestrator";
import {
  BenchmarkSetupError,
  outgoingFrameRate,
  runBenchmark,
  scenarioMismatch,
  type BenchmarkEnvironment,
  type BenchmarkTarget,
  type OutgoingVideoStats,
} from "./runner";

interface TickSpec {
  hand?: ModelTickStatus;
  face?: ModelTickStatus;
  handMs?: number;
  frameId?: number;
  presentedFrames?: number;
  rendered?: boolean;
  latencyMs?: number;
  /** Hand landmarks for the stability sums; one point set for raw and smoothed. */
  handAt?: { x: number; y: number };
  tier?: OrchestratorSnapshot["qualityTier"];
  newFrame?: boolean;
}

function createTarget(initial: Partial<OrchestratorSnapshot> = {}) {
  let tap: FrameTap | null = null;
  const listeners = new Set<(s: OrchestratorSnapshot) => void>();
  let snapshot = { phase: "running", models: "ready", qualityTier: "high", qualityMode: "auto", ...initial } as OrchestratorSnapshot;
  const collector = createDiagnosticsCollector({ now: () => 0 });
  const target: BenchmarkTarget = {
    setFrameTap: (next) => {
      tap = next;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    diagnostics: { getSnapshot: () => collector.getSnapshot(), getQualityTierHistory: () => [] },
  };
  let now = 0;
  const frame: { -readonly [K in keyof VideoFrameInfo]: VideoFrameInfo[K] } = {
    frameId: 0,
    presentedFrames: 0,
    captureTimeMs: null,
    presentationTimeMs: 0,
    frameTimeMs: 0,
    frameTimeOrigin: "presentation",
  };
  return {
    target,
    get tap() {
      return tap;
    },
    publish(patch: Partial<OrchestratorSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const l of [...listeners]) l(snapshot);
    },
    /** Delivers one tick `stepMs` after the previous one. */
    tick(stepMs: number, spec: TickSpec = {}) {
      now += stepMs;
      const withFrame = spec.frameId !== undefined;
      if (withFrame) {
        frame.frameId = spec.frameId!;
        frame.presentedFrames = spec.presentedFrames ?? spec.frameId!;
      }
      const outcome = (status: ModelTickStatus, ms: number) => ({ status, durationMs: ms, timestampMs: status === "ran" ? now : null, forced: false });
      const tick: TickResult = {
        now,
        deltaMs: stepMs,
        newFrame: spec.newFrame ?? true,
        frameId: withFrame ? frame.frameId : null,
        cadenceSource: withFrame ? "frame" : "tick",
        hand: outcome(spec.hand ?? "ran", spec.handMs ?? 5),
        face: outcome(spec.face ?? "not-required", 0),
      };
      const sample: FrameTapSample = {
        tick,
        frame: withFrame ? frame : null,
        tickMs: 8,
        rendered: spec.rendered ?? true,
        pipelineLatencyMs: spec.latencyMs ?? Number.NaN,
        latencyUnavailable: false,
        hands: spec.handAt
          ? [
              {
                handId: 1,
                landmarks: Array.from({ length: 21 }, () => ({ ...spec.handAt!, z: 0 })),
                smoothed: Array.from({ length: 21 }, () => ({ ...spec.handAt!, z: 0 })),
                handedness: { categoryName: "Right", score: 1 },
                lastSeenAt: now,
              },
            ]
          : [],
        face: null,
        activeEffect: "gesture",
        qualityTier: spec.tier ?? "high",
        qualityMode: "auto",
        frameWidth: 640,
        frameHeight: 480,
        renderStats: { videoTextureUploads: 0, geometries: 4, textures: 2, programs: 3 },
      };
      tap?.onTick(sample);
    },
  };
}

function createEnv(overrides: Partial<BenchmarkEnvironment> = {}) {
  const timers: (() => void)[] = [];
  const env: BenchmarkEnvironment = {
    commit: "abc1234",
    isHidden: () => false,
    heapUsedBytes: () => 1000,
    observeLongTasks: () => null,
    rtc: null,
    describe: () => ({
      userAgent: "Test",
      userAgentBrands: null,
      platform: "Linux",
      hardwareConcurrency: 8,
      deviceMemoryGb: null,
      devicePixelRatio: 1,
      screen: null,
    }),
    recordedAt: () => "2025-01-01T00:00:00.000Z",
    setTimeout: (callback) => timers.push(callback),
    clearTimeout: () => undefined,
    ...overrides,
  };
  return { env, fireTimeouts: () => timers.splice(0).forEach((cb) => cb()) };
}

/** Runs `ticks` 60 Hz ticks with a 30 FPS camera after a 1 s warm-up and returns the result. */
async function runSteady(options: { measureMs?: number } = {}) {
  const t = createTarget();
  const { env } = createEnv();
  const promise = runBenchmark(t.target, env, { scenario: "hand", runType: "synthetic", warmupMs: 1000, measureMs: options.measureMs ?? 5000 });
  let frameId = 0;
  for (let i = 0; i < 60 * 7; i++) {
    if (i % 2 === 0) frameId += 1;
    // The hand runs on every tick: every second run repeats a frame.
    t.tick(1000 / 60, { frameId, latencyMs: 40 + (i % 5) });
  }
  return promise;
}

describe("Benchmark_Runner", () => {
  it("measures rates, counts and full-run percentiles after the warm-up", async () => {
    const result = await runSteady();
    expect(result.valid).toBe(true);
    expect(result.kind).toBe("josschat-benchmark");
    expect(result.commit).toBe("abc1234");
    expect(result.frameIdentity).toBe(true);
    expect(result.rates.tickRate.mean).toBeCloseTo(60, 0);
    expect(result.rates.cameraFps?.p50).toBe(30);
    expect(result.rates.usefulTrackingHz.hand?.p50).toBe(30);
    expect(result.rates.trackingHz.hand.p50).toBe(60);
    expect(result.counts.redundantInference.hand).toBeGreaterThan(0);
    expect(result.durations.pipelineLatencyMs.count).toBe(result.counts.ticks);
    expect(result.durations.pipelineLatencyMs.p95).toBe(44);
    expect(result.durations.inferenceMs.hand.p50).toBe(5);
    expect(result.memory.glStart).toEqual({ geometries: 4, textures: 2, programs: 3 });
    expect(result.perMinute).toBeNull();
    expect(result.seriesGrowths).toBe(0);
    // Numbers, enums and strings only: the result survives JSON unchanged.
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("reports frame-based values as null without frame identity", async () => {
    const t = createTarget();
    const { env } = createEnv();
    const promise = runBenchmark(t.target, env, { scenario: "hand", runType: "synthetic", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 200; i++) t.tick(20);
    const result = await promise;
    expect(result.frameIdentity).toBe(false);
    expect(result.rates.cameraFps).toBeNull();
    expect(result.rates.usefulTrackingHz.hand).toBeNull();
    expect(result.counts.redundantInference.hand).toBeNull();
    expect(result.rates.trackingHz.hand.mean).toBeCloseTo(50, 0);
  });

  it("rejects when the camera loop is not running or the scenario does not match", async () => {
    const idle = createTarget({ phase: "idle" });
    await expect(runBenchmark(idle.target, createEnv().env, { scenario: "hand", runType: "device" })).rejects.toBeInstanceOf(BenchmarkSetupError);
    const t = createTarget();
    const promise = runBenchmark(t.target, createEnv().env, { scenario: "camera-only", runType: "device" });
    t.tick(16);
    await expect(promise).rejects.toThrow(/camera-only/);
    expect(t.tap).toBeNull();
    await expect(runBenchmark(t.target, createEnv().env, { scenario: "hand", runType: "device", measureMs: 10 })).rejects.toThrow(/measureMs/);
  });

  it("marks a run invalid on pause, ends it, and removes the tap", async () => {
    const t = createTarget();
    const promise = runBenchmark(t.target, createEnv().env, { scenario: "hand", runType: "device", warmupMs: 0, measureMs: 5000 });
    for (let i = 0; i < 50; i++) t.tick(20);
    t.publish({ phase: "paused" });
    const result = await promise;
    expect(result.valid).toBe(false);
    expect(result.invalidReasons).toContain("paused (tab hidden)");
    expect(t.tap).toBeNull();
  });

  it("marks a manual quality change invalid but keeps automatic tier changes as data", async () => {
    const t = createTarget();
    const promise = runBenchmark(t.target, createEnv().env, { scenario: "hand", runType: "device", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 60; i++) t.tick(20, { tier: i < 30 ? "high" : "reducedCadence" });
    t.publish({ qualityTier: "reducedCadence" });
    for (let i = 0; i < 60; i++) t.tick(20, { tier: "reducedCadence" });
    const auto = await promise;
    expect(auto.valid).toBe(true);
    expect(auto.quality.tierChanges).toBe(1);

    const m = createTarget();
    const manual = runBenchmark(m.target, createEnv().env, { scenario: "hand", runType: "device", warmupMs: 0, measureMs: 2000 });
    m.tick(20);
    m.publish({ qualityMode: "manual", qualityTier: "low" });
    for (let i = 0; i < 120; i++) m.tick(20);
    const result = await manual;
    expect(result.valid).toBe(false);
    expect(result.invalidReasons).toContain("quality changed by hand");
  });

  it("marks a hidden tab and a timeout invalid", async () => {
    let hidden = false;
    const t = createTarget();
    const { env } = createEnv({ isHidden: () => hidden });
    const promise = runBenchmark(t.target, env, { scenario: "hand", runType: "device", warmupMs: 0, measureMs: 1000 });
    t.tick(20);
    hidden = true;
    for (let i = 0; i < 60; i++) t.tick(20);
    expect((await promise).invalidReasons).toContain("tab hidden");

    const stalled = createTarget();
    const timers = createEnv();
    const pending = runBenchmark(stalled.target, timers.env, { scenario: "hand", runType: "device", warmupMs: 0, measureMs: 1000 });
    timers.fireTimeouts();
    const result = await pending;
    expect(result.invalidReasons).toContain("timeout: no camera loop ticks");
    expect(result.invalidReasons).toContain("measurement period not reached");
  });

  it("measures the outgoing frame rate of a Match from framesSent", async () => {
    const t = createTarget();
    const stats: OutgoingVideoStats[] = [
      { framesSent: 100, frameWidth: 640, frameHeight: 480, timestamp: 1000 },
      { framesSent: 160, frameWidth: 640, frameHeight: 480, timestamp: 3000 },
    ];
    const { env } = createEnv({ rtc: { connected: () => true, outgoingVideo: async () => stats.shift() ?? null } });
    const promise = runBenchmark(t.target, env, { scenario: "match", runType: "device", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 110; i++) t.tick(20);
    const result = await promise;
    expect(result.rtc).toEqual({ framesPerSecond: 30, frameWidth: 640, frameHeight: 480 });
    expect(result.valid).toBe(true);
  });

  it("keeps per-minute values for long runs", async () => {
    const t = createTarget();
    const promise = runBenchmark(t.target, createEnv().env, { scenario: "hand", runType: "device", warmupMs: 0, measureMs: 120_000 });
    for (let i = 0; i < 6100; i++) t.tick(20, { frameId: i + 1 });
    const result = await promise;
    expect(result.perMinute).toHaveLength(2);
    expect(result.perMinute?.[0]?.tickRate).toBeCloseTo(50, 0);
    expect(result.perMinute?.[0]?.inferenceHandMs.p50).toBe(5);
  });

  it("matches scenarios against the required models", () => {
    const sample = (hand: ModelTickStatus, face: ModelTickStatus) =>
      ({ tick: { hand: { status: hand }, face: { status: face } }, activeEffect: "gesture" }) as unknown as FrameTapSample;
    expect(scenarioMismatch("camera-only", sample("not-required", "not-required"), false)).toBeNull();
    expect(scenarioMismatch("hand", sample("ran", "not-required"), false)).toBeNull();
    expect(scenarioMismatch("hand", sample("ran", "ran"), false)).not.toBeNull();
    expect(scenarioMismatch("face-hand", sample("ran", "not-due"), false)).toBeNull();
    expect(scenarioMismatch("match", sample("ran", "not-required"), false)).toMatch(/connected Match/);
    expect(scenarioMismatch("match", sample("ran", "not-required"), true)).toBeNull();
  });
});


describe("Benchmark_Runner validation (before Task 3)", () => {
  it("rejects a stability run with too few landmark samples, and accepts one with enough", async () => {
    const few = createTarget();
    const short = runBenchmark(few.target, createEnv().env, { scenario: "hand", runType: "device", stability: "still", warmupMs: 0, measureMs: 2000 });
    // The hand is in view for only 10 inference frames.
    for (let i = 0; i < 110; i++) few.tick(20, i < 10 ? { handAt: { x: 0.5, y: 0.5 } } : {});
    const fewResult = await short;
    expect(fewResult.valid).toBe(false);
    expect(fewResult.invalidReasons.some((r) => r.startsWith("insufficient landmark samples"))).toBe(true);

    const enough = createTarget();
    const full = runBenchmark(enough.target, createEnv().env, { scenario: "hand", runType: "device", stability: "still", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 110; i++) enough.tick(20, { handAt: { x: 0.5 + (i % 2) * 0.001, y: 0.5 } });
    const ok = await full;
    expect(ok.invalidReasons).toEqual([]);
    expect(ok.stability.hand?.samples).toBeGreaterThanOrEqual(20);
  });

  it("rejects a motion run whose hand barely moved", async () => {
    const t = createTarget();
    const promise = runBenchmark(t.target, createEnv().env, { scenario: "hand", runType: "device", stability: "motion", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 110; i++) t.tick(20, { handAt: { x: 0.5, y: 0.5 } });
    expect((await promise).invalidReasons).toContain("hand moved too slowly for a Motion_Lag estimate");
  });

  it("marks a run invalid when the scenario stops matching during measurement", async () => {
    const t = createTarget();
    const promise = runBenchmark(t.target, createEnv().env, { scenario: "hand", runType: "device", warmupMs: 0, measureMs: 2000 });
    // Ghost transforms halfway: the face model becomes required in a hand-only run.
    for (let i = 0; i < 110; i++) t.tick(20, i < 50 ? {} : { face: "ran" });
    const result = await promise;
    expect(result.valid).toBe(false);
    expect(result.invalidReasons.some((r) => r.startsWith("scenario changed: hand needs hand tracking only"))).toBe(true);
  });

  it("marks a Match run invalid when the Match disconnects during measurement", async () => {
    const t = createTarget();
    let connected = true;
    const stats: OutgoingVideoStats[] = [
      { framesSent: 100, frameWidth: 640, frameHeight: 480, timestamp: 1000 },
      { framesSent: 160, frameWidth: 640, frameHeight: 480, timestamp: 3000 },
    ];
    const { env } = createEnv({ rtc: { connected: () => connected, outgoingVideo: async () => stats.shift() ?? null } });
    const promise = runBenchmark(t.target, env, { scenario: "match", runType: "device", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 110; i++) {
      if (i === 60) connected = false;
      t.tick(20);
    }
    expect((await promise).invalidReasons).toContain("scenario changed: match needs a connected Match");
  });

  it("requires an effect to be active during an active-effects run", async () => {
    const idle = createTarget({ effectStates: { fireball: "idle", shield: "lowered", ghost: "neutral" } });
    const none = runBenchmark(idle.target, createEnv().env, { scenario: "active-effects", runType: "device", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 110; i++) idle.tick(20);
    const noneResult = await none;
    expect(noneResult.invalidReasons).toContain("no effect was active during measurement");
    expect(noneResult.effectsSeen).toEqual({ fireball: false, shield: false, ghost: false });

    const active = createTarget({ effectStates: { fireball: "idle", shield: "lowered", ghost: "neutral" } });
    const run = runBenchmark(active.target, createEnv().env, { scenario: "active-effects", runType: "device", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 110; i++) {
      if (i === 30) active.publish({ effectStates: { fireball: "charging", shield: "lowered", ghost: "transformed" } });
      if (i === 60) active.publish({ effectStates: { fireball: "idle", shield: "lowered", ghost: "neutral" } });
      active.tick(20);
    }
    const result = await run;
    expect(result.invalidReasons).toEqual([]);
    expect(result.effectsSeen).toEqual({ fireball: true, shield: false, ghost: true });
  });

  it("rejects RTC counter resets, stream changes, invalid intervals and negative rates", async () => {
    const at = (framesSent: number, timestamp: number, id?: string): OutgoingVideoStats => ({ id, framesSent, frameWidth: 640, frameHeight: 480, timestamp });
    expect(outgoingFrameRate(at(100, 1000), at(160, 3000))).toEqual({ fps: 30 });
    expect(outgoingFrameRate(at(100, 1000), at(100, 3000))).toEqual({ fps: 0 });
    expect(outgoingFrameRate(null, at(160, 3000))).toEqual({ reason: "no outgoing video stats" });
    expect(outgoingFrameRate(at(500, 1000), at(20, 3000))).toEqual({ reason: "outgoing frame counter reset" });
    expect(outgoingFrameRate(at(100, 1000, "a"), at(160, 3000, "b"))).toEqual({ reason: "outgoing video stream changed" });
    expect(outgoingFrameRate(at(100, 3000), at(160, 3000))).toEqual({ reason: "invalid outgoing stats interval" });
    expect(outgoingFrameRate(at(100, 3000), at(160, 1000))).toEqual({ reason: "invalid outgoing stats interval" });
    expect(outgoingFrameRate(at(100, 1000), at(160, Number.NaN))).toEqual({ reason: "invalid outgoing stats interval" });
    expect(outgoingFrameRate(at(-5, 1000), at(160, 3000))).toEqual({ reason: "invalid outgoing frame counter" });
    expect(outgoingFrameRate(at(100, 1000), at(Number.POSITIVE_INFINITY, 3000))).toEqual({ reason: "invalid outgoing frame counter" });

    // End to end: a reset makes the Match run invalid with no frame rate reported.
    const t = createTarget();
    const stats = [at(500, 1000), at(20, 3000)];
    const { env } = createEnv({ rtc: { connected: () => true, outgoingVideo: async () => stats.shift() ?? null } });
    const promise = runBenchmark(t.target, env, { scenario: "match", runType: "device", warmupMs: 0, measureMs: 2000 });
    for (let i = 0; i < 110; i++) t.tick(20);
    const result = await promise;
    expect(result.rtc?.framesPerSecond).toBeNull();
    expect(result.invalidReasons).toContain("outgoing frame counter reset");
  });
});
