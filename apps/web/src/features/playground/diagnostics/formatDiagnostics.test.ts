import { describe, expect, it } from "vitest";
import {
  createDiagnosticsCollector,
  type DiagnosticsSnapshot,
} from "../../../engines/diagnostics/diagnosticsCollector";
import { CAPTURE_STATE_LABELS, formatDiagnostics, NOT_MEASURED } from "./formatDiagnostics";

function valueOf(snapshot: DiagnosticsSnapshot, key: string): string {
  const row = formatDiagnostics(snapshot).find((r) => r.key === key);
  if (!row) throw new Error(`missing row ${key}`);
  return row.value;
}

const MEASURED: DiagnosticsSnapshot = {
  t: 5000,
  windowMs: 1000,
  captureState: "active",
  tickRate: 60,
  renderFps: 58,
  cameraFps: 30,
  droppedFrames: 0,
  unobservedFrames: 0,
  tickMeanMs: 8.25,
  tickMaxMs: 14,
  pipelineLatencyMeanMs: 41,
  pipelineLatencyMaxMs: 55.5,
  latencyUnavailable: 2,
  frameTimeOrigin: "presentation",
  longestRenderGapMs: 34,
  longTasks: 0,
  videoTextureUploads: 30,
  hand: {
    required: true,
    trackingHz: 15,
    usefulTrackingHz: 15,
    redundantInference: 0,
    inferenceMeanMs: 6.25,
    inferenceMaxMs: 11,
    delegate: "gpu",
  },
  face: {
    required: false,
    trackingHz: null,
    usefulTrackingHz: null,
    redundantInference: null,
    inferenceMeanMs: null,
    inferenceMaxMs: null,
    delegate: "cpu",
  },
  cameraResolution: { width: 640, height: 480 },
  cameraSettings: { width: 640, height: 480, frameRate: 30 },
  qualityTier: "reducedCadence",
  qualityMode: "auto",
};

describe("formatDiagnostics", () => {
  it('shows every value of a fresh collector as "not measured" and no digits', () => {
    const snapshot = createDiagnosticsCollector({ now: () => 0 }).getSnapshot();
    const rows = formatDiagnostics(snapshot);
    const measuredKeys = rows.filter((r) => !["captureState", "window", "hand.required", "face.required"].includes(r.key));
    expect(measuredKeys.length).toBeGreaterThan(0);
    for (const row of measuredKeys) {
      expect(row.value, row.key).toBe(NOT_MEASURED);
      expect(row.value).not.toMatch(/\d/);
    }
  });

  it("formats measured values with units and keeps 0 as a real measurement", () => {
    expect(valueOf(MEASURED, "renderFps")).toBe("58 fps");
    expect(valueOf(MEASURED, "cameraFps")).toBe("30 fps");
    expect(valueOf(MEASURED, "droppedFrames")).toBe("0 in the last 1 s");
    expect(valueOf(MEASURED, "hand.trackingHz")).toBe("15 Hz");
    expect(valueOf(MEASURED, "hand.inference")).toBe("6.3 ms mean, 11.0 ms max");
    expect(valueOf(MEASURED, "cameraResolution")).toBe("640 × 480");
    expect(valueOf(MEASURED, "cameraSettings")).toBe("640 × 480, 30 fps");
    expect(valueOf(MEASURED, "qualityTier")).toBe("Reduced tracking cadence (automatic)");
  });

  it("formats the M4.3 values and names the latency origin", () => {
    expect(valueOf(MEASURED, "tickRate")).toBe("60 fps");
    expect(valueOf(MEASURED, "unobservedFrames")).toBe("0 in the last 1 s");
    expect(valueOf(MEASURED, "tickTime")).toBe("8.3 ms mean, 14.0 ms max");
    expect(valueOf(MEASURED, "pipelineLatency")).toBe("41.0 ms mean, 55.5 ms max, from presentation time (understates latency)");
    expect(valueOf(MEASURED, "latencyUnavailable")).toBe("2 in the last 1 s");
    expect(valueOf(MEASURED, "longestRenderGap")).toBe("34 ms");
    expect(valueOf(MEASURED, "longTasks")).toBe("0 in the last 1 s");
    expect(valueOf(MEASURED, "videoTextureUploads")).toBe("30 in the last 1 s");
    expect(valueOf(MEASURED, "hand.usefulTrackingHz")).toBe("15 Hz");
    expect(valueOf(MEASURED, "hand.redundantInference")).toBe("0");
    expect(valueOf(MEASURED, "face.usefulTrackingHz")).toBe(NOT_MEASURED);
  });

  it("labels the delegate in use and an unused model's missing measurements", () => {
    expect(valueOf(MEASURED, "hand.delegate")).toBe("GPU");
    expect(valueOf(MEASURED, "face.delegate")).toBe("CPU (GPU unavailable)");
    expect(valueOf(MEASURED, "face.required")).toBe("not used by this effect");
    expect(valueOf(MEASURED, "face.trackingHz")).toBe(NOT_MEASURED);
    expect(valueOf(MEASURED, "face.inference")).toBe(NOT_MEASURED);
  });

  it("words Paused and Stopped distinctly (Requirement 6.14)", () => {
    const paused = valueOf({ ...MEASURED, captureState: "paused" }, "captureState");
    const stopped = valueOf({ ...MEASURED, captureState: "stopped" }, "captureState");
    expect(paused).toBe(CAPTURE_STATE_LABELS.paused);
    expect(paused).toMatch(/rendering and tracking are paused/);
    expect(paused).toMatch(/camera stays on/);
    expect(stopped).toMatch(/camera is stopped/);
    expect(paused).not.toBe(stopped);
  });

  it("marks partially reported camera settings field by field", () => {
    const snapshot = { ...MEASURED, cameraSettings: { width: null, height: null, frameRate: 24 } };
    expect(valueOf(snapshot, "cameraSettings")).toBe(`size ${NOT_MEASURED}, 24 fps`);
  });
});
