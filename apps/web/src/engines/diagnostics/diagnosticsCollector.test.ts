import { describe, expect, it } from "vitest";
import type { ModelTickStatus } from "../scheduler/frameScheduler";
import {
  createDiagnosticsCollector,
  DIAGNOSTICS,
  readCameraSettings,
  type DiagnosticsTick,
} from "./diagnosticsCollector";

interface TickSpec {
  newFrame?: boolean;
  hand?: ModelTickStatus;
  handMs?: number;
  face?: ModelTickStatus;
  faceMs?: number;
}

/** Fake effect-time clock plus a tick recorder. */
function setup(options: { tickCapacity?: number; historyCapacity?: number } = {}) {
  let time = 0;
  const collector = createDiagnosticsCollector({ now: () => time, ...options });
  const tick = (spec: TickSpec = {}): void => {
    const sample: DiagnosticsTick = {
      now: time,
      newFrame: spec.newFrame ?? true,
      hand: { status: spec.hand ?? "ran", durationMs: spec.handMs ?? 0 },
      face: { status: spec.face ?? "not-required", durationMs: spec.faceMs ?? 0 },
    };
    collector.recordTick(sample, 640, 480);
  };
  return {
    collector,
    tick,
    advance(ms: number) {
      time += ms;
    },
    /** `count` ticks `stepMs` apart, the first one at the current time. */
    run(count: number, stepMs: number, spec: TickSpec | ((i: number) => TickSpec) = {}) {
      for (let i = 0; i < count; i++) {
        if (i > 0) time += stepMs;
        tick(typeof spec === "function" ? spec(i) : spec);
      }
    },
  };
}

describe("diagnostics collector windows (12.1, 12.2)", () => {
  it("uses a rolling window of at least one second", () => {
    expect(DIAGNOSTICS.WINDOW_MS).toBeGreaterThanOrEqual(1000);
    expect(setup().collector.getSnapshot().windowMs).toBe(DIAGNOSTICS.WINDOW_MS);
  });

  it("reports null, never 0, before a full window is observed (12.6)", () => {
    const s = setup();
    let snap = s.collector.getSnapshot();
    expect(snap.renderFps).toBeNull();
    expect(snap.cameraFps).toBeNull();
    expect(snap.droppedFrames).toBeNull();
    expect(snap.hand.trackingHz).toBeNull();
    expect(snap.hand.inferenceMeanMs).toBeNull();
    expect(snap.cameraResolution).toBeNull();
    expect(snap.qualityTier).toBeNull();
    expect(snap.hand.delegate).toBeNull();

    s.run(40, 20); // 780 ms observed
    snap = s.collector.getSnapshot();
    expect(snap.renderFps).toBeNull();
    expect(snap.hand.trackingHz).toBeNull();
    expect(snap.cameraResolution).toEqual({ width: 640, height: 480 });
  });

  it("measures render FPS and per-model rate and inference time; camera FPS needs frame identity (M4.3 R1.1)", () => {
    const s = setup();
    // 20 ms ticks; a new camera frame every other tick; the hand runs on new frames only.
    s.run(101, 20, (i) =>
      i % 2 === 0 ? { newFrame: true, hand: "ran", handMs: i % 4 === 0 ? 4 : 8 } : { newFrame: false, hand: "no-frame" },
    );
    const snap = s.collector.getSnapshot();
    expect(snap.renderFps).toBe(50);
    expect(snap.tickRate).toBe(50);
    // M4.3: without Video_Frame ids the camera rate is "not measured", never a tick count.
    expect(snap.cameraFps).toBeNull();
    expect(snap.droppedFrames).toBe(0);
    expect(snap.hand.required).toBe(true);
    expect(snap.hand.trackingHz).toBe(25);
    // Hand runs at i = 52, 54, ..., 100: 13 of them (multiples of 4) take 4 ms, 12 take 8 ms.
    expect(snap.hand.inferenceMeanMs).toBeCloseTo((13 * 4 + 12 * 8) / 25, 9);
    expect(snap.hand.inferenceMaxMs).toBe(8);
    expect(snap.face).toEqual({
      required: false,
      trackingHz: null,
      usefulTrackingHz: null,
      redundantInference: null,
      inferenceMeanMs: null,
      inferenceMaxMs: null,
      delegate: null,
    });
  });

  it("reports a measured zero rate with no inference time when a required model never ran", () => {
    const s = setup();
    s.run(60, 20, { hand: "not-loaded" });
    const snap = s.collector.getSnapshot();
    expect(snap.hand.trackingHz).toBe(0);
    expect(snap.hand.inferenceMeanMs).toBeNull();
    expect(snap.hand.inferenceMaxMs).toBeNull();
  });

  it("drops old samples out of the window", () => {
    const s = setup();
    s.run(60, 20, { handMs: 30 }); // 1180 ms of slow inference
    s.advance(20);
    s.run(60, 20, { handMs: 2 }); // next 1180 ms fast
    const snap = s.collector.getSnapshot();
    expect(snap.hand.inferenceMaxMs).toBe(2);
    expect(snap.renderFps).toBe(50);
  });

  it("counts dropped frames: new frames where a due model was budget-skipped, busy or rejected", () => {
    const s = setup();
    const statuses: ModelTickStatus[] = ["budget-skipped", "busy", "stale-timestamp", "not-due", "not-loaded", "paused"];
    s.run(60, 20, (i) => ({ hand: "ran", face: statuses[i % statuses.length]! }));
    // Window (now - 1000, now] holds 50 ticks; each status appears in a fixed share.
    const snap = s.collector.getSnapshot();
    let expected = 0;
    for (let i = 10; i < 60; i++) if (i % statuses.length < 3) expected += 1;
    expect(snap.droppedFrames).toBe(expected);
  });

  it("does not count a tick without a new camera frame as dropped", () => {
    const s = setup();
    s.run(60, 20, { newFrame: false, hand: "budget-skipped" });
    expect(s.collector.getSnapshot().droppedFrames).toBe(0);
  });

  it("waits a full window after a model becomes required", () => {
    const s = setup();
    s.run(60, 20, { face: "not-required" });
    s.advance(20);
    s.run(30, 20, { face: "ran", faceMs: 5 }); // face required for 580 ms
    let snap = s.collector.getSnapshot();
    expect(snap.renderFps).toBe(50);
    expect(snap.face.required).toBe(true);
    expect(snap.face.trackingHz).toBeNull();
    s.advance(20);
    s.run(30, 20, { face: "ran", faceMs: 5 });
    snap = s.collector.getSnapshot();
    expect(snap.face.trackingHz).toBe(50);
    expect(snap.face.inferenceMeanMs).toBe(5);
  });

  it("reports null instead of a truncated count when the ring overflows inside the window", () => {
    const s = setup({ tickCapacity: 30 });
    s.run(80, 20);
    expect(s.collector.getSnapshot().renderFps).toBeNull();
  });
});

describe("diagnostics collector baseline reset (6.11)", () => {
  it("excludes paused time: after a reset every window starts again", () => {
    const s = setup();
    s.run(60, 20, { handMs: 3 });
    expect(s.collector.getSnapshot().renderFps).toBe(50);

    s.collector.setCaptureState("paused");
    s.collector.resetWindows();
    s.collector.setCaptureState("active");
    s.advance(20);
    let snap = s.collector.getSnapshot();
    expect(snap.captureState).toBe("active");
    expect(snap.renderFps).toBeNull();
    expect(snap.hand.trackingHz).toBeNull();

    s.run(51, 20, { handMs: 3 });
    snap = s.collector.getSnapshot();
    expect(snap.renderFps).toBe(50);
    expect(snap.hand.trackingHz).toBe(50);
  });

  it("keeps delegates, quality and camera settings across a window reset, and clearCamera forgets the camera", () => {
    const s = setup();
    s.collector.setDelegate("hand", "gpu");
    s.collector.recordQuality("high", "auto", 0);
    s.collector.setCameraSettings({ width: 1280, height: 720, frameRate: 30 });
    s.tick();
    s.collector.resetWindows();
    let snap = s.collector.getSnapshot();
    expect(snap.hand.delegate).toBe("gpu");
    expect(snap.qualityTier).toBe("high");
    expect(snap.qualityMode).toBe("auto");
    expect(snap.cameraSettings).toEqual({ width: 1280, height: 720, frameRate: 30 });
    expect(snap.cameraResolution).toEqual({ width: 640, height: 480 });

    s.collector.clearCamera();
    snap = s.collector.getSnapshot();
    expect(snap.cameraSettings).toBeNull();
    expect(snap.cameraResolution).toBeNull();
  });
});

describe("quality-tier history", () => {
  it("appends only on a tier or mode change and stays bounded", () => {
    const s = setup({ historyCapacity: 3 });
    s.collector.recordQuality("high", "auto", 0);
    s.collector.recordQuality("high", "auto", 10);
    s.collector.recordQuality("reducedCadence", "auto", 20);
    expect(s.collector.getQualityTierHistory()).toEqual([
      { t: 0, tier: "high", mode: "auto" },
      { t: 20, tier: "reducedCadence", mode: "auto" },
    ]);
    s.collector.recordQuality("reducedCadence", "manual", 30);
    s.collector.recordQuality("low", "manual", 40);
    const history = s.collector.getQualityTierHistory();
    expect(history.map((e) => e.t)).toEqual([20, 30, 40]);
    s.collector.resetWindows();
    expect(s.collector.getQualityTierHistory()).toHaveLength(3);
  });
});

describe("readCameraSettings", () => {
  const streamWith = (settings: MediaTrackSettings) =>
    ({ getVideoTracks: () => [{ getSettings: () => settings }] }) as unknown as MediaStream;

  it("reads width, height and frame rate of the first video track", () => {
    expect(readCameraSettings(streamWith({ width: 1280, height: 720, frameRate: 30 }))).toEqual({
      width: 1280,
      height: 720,
      frameRate: 30,
    });
  });

  it("reports missing fields as null and never throws", () => {
    expect(readCameraSettings(streamWith({ width: 640 }))).toEqual({ width: 640, height: null, frameRate: null });
    expect(readCameraSettings(null)).toBeNull();
    expect(readCameraSettings({ getVideoTracks: () => [] } as unknown as MediaStream)).toBeNull();
    const throwing = {
      getVideoTracks: () => {
        throw new Error("gone");
      },
    } as unknown as MediaStream;
    expect(readCameraSettings(throwing)).toBeNull();
  });
});

describe("M4.3 measurement values (Requirement 1)", () => {
  /** Ticks every `tickMs` with a camera delivering a frame every `frameEvery` ticks. */
  function frameTicks(options: { ticks: number; tickMs: number; frameEvery: number; handEvery?: number; extra?: Partial<DiagnosticsTick> }) {
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    let frameId = 0;
    let presented = 100;
    for (let i = 0; i < options.ticks; i++) {
      if (i > 0) time += options.tickMs;
      const newFrame = i % options.frameEvery === 0;
      if (newFrame) {
        frameId += 1;
        presented += 1;
      }
      const handRuns = options.handEvery === undefined ? newFrame : i % options.handEvery === 0;
      collector.recordTick(
        {
          now: time,
          newFrame,
          frameId,
          presentedFrames: presented,
          hand: { status: handRuns ? "ran" : "not-due", durationMs: 3 },
          face: { status: "not-required", durationMs: 0 },
          ...options.extra,
        },
        640,
        480,
      );
    }
    return collector;
  }

  it("counts Camera_FPS from Video_Frames, not from ticks", () => {
    // 60 Hz ticks, a 20 FPS camera: a new frame every third tick.
    const snap = frameTicks({ ticks: 121, tickMs: 1000 / 60, frameEvery: 3 }).getSnapshot();
    expect(snap.tickRate).toBeCloseTo(60, 0);
    expect(snap.cameraFps).toBeCloseTo(20, 0);
    expect(snap.unobservedFrames).toBe(0);
  });

  it("separates useful from redundant inference by frame id", () => {
    // The hand runs on every tick, but a new frame only arrives every other tick.
    const snap = frameTicks({ ticks: 101, tickMs: 20, frameEvery: 2, handEvery: 1 }).getSnapshot();
    expect(snap.hand.trackingHz).toBe(50);
    expect(snap.hand.usefulTrackingHz).toBe(25);
    expect(snap.hand.redundantInference).toBe(25);
  });

  it("counts presented frames the loop never observed", () => {
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    // Every tick sees one new frame id, but presentedFrames advances by 2.
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      collector.recordTick(
        { now: time, newFrame: true, frameId: i + 1, presentedFrames: 2 * i, hand: { status: "not-required", durationMs: 0 }, face: { status: "not-required", durationMs: 0 } },
        640,
        480,
      );
    }
    const snap = collector.getSnapshot();
    expect(snap.cameraFps).toBe(100);
    expect(snap.unobservedFrames).toBe(50);
  });

  it("reports frame-based values as not measured unless every tick in the window is frame-known", () => {
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      // The first ticks precede the first rVFC callback (frame id 0).
      const frameId = i < 30 ? 0 : i;
      collector.recordTick(
        { now: time, newFrame: true, frameId, presentedFrames: i, hand: { status: "ran", durationMs: 1 }, face: { status: "not-required", durationMs: 0 } },
        640,
        480,
      );
    }
    let snap = collector.getSnapshot();
    expect(snap.cameraFps).toBeNull();
    expect(snap.hand.usefulTrackingHz).toBeNull();
    expect(snap.latencyUnavailable).toBeNull();
    expect(snap.hand.trackingHz).toBe(50);
    for (let i = 61; i < 120; i++) {
      time += 20;
      collector.recordTick(
        { now: time, newFrame: true, frameId: i, presentedFrames: i, hand: { status: "ran", durationMs: 1 }, face: { status: "not-required", durationMs: 0 } },
        640,
        480,
      );
    }
    snap = collector.getSnapshot();
    expect(snap.cameraFps).toBe(50);
    expect(snap.hand.usefulTrackingHz).toBe(50);
  });

  it("measures tick time, latency, latency gaps and the Frame_Time origin", () => {
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      const missing = i % 10 === 0;
      collector.recordTick(
        {
          now: time,
          newFrame: true,
          frameId: i + 1,
          presentedFrames: i,
          hand: { status: "ran", durationMs: 2 },
          face: { status: "not-required", durationMs: 0 },
          tickMs: i % 2 === 0 ? 4 : 6,
          pipelineLatencyMs: missing ? Number.NaN : 30 + (i % 3),
          latencyUnavailable: missing,
          frameTimeOrigin: "capture",
        },
        640,
        480,
      );
    }
    const snap = collector.getSnapshot();
    expect(snap.tickMeanMs).toBeCloseTo(5, 1);
    expect(snap.tickMaxMs).toBe(6);
    expect(snap.pipelineLatencyMaxMs).toBe(32);
    expect(snap.pipelineLatencyMeanMs).toBeGreaterThanOrEqual(30);
    expect(snap.latencyUnavailable).toBe(5);
    expect(snap.frameTimeOrigin).toBe("capture");
  });

  it("separates drawn frames from ticks and measures the longest render gap", () => {
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      // Draws on 3 of every 4 ticks; tick 40 starts a 4-tick gap.
      const rendered = i < 40 || i >= 44 ? i % 4 !== 3 : false;
      collector.recordTick(
        { now: time, newFrame: true, frameId: i + 1, presentedFrames: i, rendered, hand: { status: "not-required", durationMs: 0 }, face: { status: "not-required", durationMs: 0 } },
        640,
        480,
      );
    }
    const snap = collector.getSnapshot();
    expect(snap.tickRate).toBe(50);
    expect(snap.renderFps).toBeLessThan(50);
    // Last draw before the gap at tick 38, next at tick 44: 6 ticks.
    expect(snap.longestRenderGapMs).toBe(120);
  });

  it("counts VideoTexture uploads only when reported on every tick", () => {
    const withUploads = frameTicks({ ticks: 61, tickMs: 20, frameEvery: 2 });
    expect(withUploads.getSnapshot().videoTextureUploads).toBeNull();
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      collector.recordTick(
        { now: time, newFrame: true, videoTextureUploads: Math.floor(i / 2), hand: { status: "not-required", durationMs: 0 }, face: { status: "not-required", durationMs: 0 } },
        640,
        480,
      );
    }
    expect(collector.getSnapshot().videoTextureUploads).toBe(25);
  });

  it("reports long tasks as null until supported, then counts them in the window", () => {
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      collector.recordTick({ now: time, newFrame: true, hand: { status: "not-required", durationMs: 0 }, face: { status: "not-required", durationMs: 0 } }, 640, 480);
    }
    collector.recordLongTask(80);
    expect(collector.getSnapshot().longTasks).toBeNull();
    collector.setLongTasksSupported(true);
    expect(collector.getSnapshot().longTasks).toBe(0);
    collector.recordLongTask(80);
    collector.recordLongTask(120);
    expect(collector.getSnapshot().longTasks).toBe(2);
  });

  it("forgets frame baselines on a window reset, so a restarted clock is not counted as a jump", () => {
    let time = 0;
    const collector = createDiagnosticsCollector({ now: () => time });
    const tick = (frameId: number, presentedFrames: number) =>
      collector.recordTick(
        { now: time, newFrame: true, frameId, presentedFrames, hand: { status: "ran", durationMs: 1 }, face: { status: "not-required", durationMs: 0 } },
        640,
        480,
      );
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      tick(i + 1, i);
    }
    collector.resetWindows();
    time += 10_000;
    // After resume the clock restarts at frame id 1 while presentedFrames kept counting.
    for (let i = 0; i < 61; i++) {
      if (i > 0) time += 20;
      tick(i + 1, 500 + i);
    }
    const snap = collector.getSnapshot();
    expect(snap.cameraFps).toBe(50);
    expect(snap.hand.redundantInference).toBe(0);
  });
});
