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

  it("measures render FPS, camera FPS and per-model rate and inference time", () => {
    const s = setup();
    // 20 ms ticks; a new camera frame every other tick; the hand runs on new frames only.
    s.run(101, 20, (i) =>
      i % 2 === 0 ? { newFrame: true, hand: "ran", handMs: i % 4 === 0 ? 4 : 8 } : { newFrame: false, hand: "no-frame" },
    );
    const snap = s.collector.getSnapshot();
    expect(snap.renderFps).toBe(50);
    expect(snap.cameraFps).toBe(25);
    expect(snap.droppedFrames).toBe(0);
    expect(snap.hand.required).toBe(true);
    expect(snap.hand.trackingHz).toBe(25);
    // Hand runs at i = 52, 54, ..., 100: 13 of them (multiples of 4) take 4 ms, 12 take 8 ms.
    expect(snap.hand.inferenceMeanMs).toBeCloseTo((13 * 4 + 12 * 8) / 25, 9);
    expect(snap.hand.inferenceMaxMs).toBe(8);
    expect(snap.face).toEqual({ required: false, trackingHz: null, inferenceMeanMs: null, inferenceMaxMs: null, delegate: null });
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
