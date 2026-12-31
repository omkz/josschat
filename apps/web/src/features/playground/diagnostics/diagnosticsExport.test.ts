import { describe, expect, it } from "vitest";
import {
  createDiagnosticsCollector,
  type DiagnosticsSnapshot,
  type QualityTierHistoryEntry,
} from "../../../engines/diagnostics/diagnosticsCollector";
import {
  buildDiagnosticsExport,
  DIAGNOSTICS_EXPORT_SCHEMA_VERSION,
  diagnosticsExportFilename,
  serializeDiagnosticsExport,
} from "./diagnosticsExport";
import { downloadTextFile, type DownloadAnchor, type DownloadEnvironment } from "./downloadFile";

const NOW = new Date("2025-03-04T05:06:07.890Z");
const CONTEXT = { userAgent: "TestAgent/1.0", now: NOW };

const MEASURED: DiagnosticsSnapshot = {
  t: 5000,
  windowMs: 1000,
  captureState: "active",
  tickRate: 60,
  renderFps: 58,
  cameraFps: 30,
  droppedFrames: 0,
  unobservedFrames: 1,
  tickMeanMs: 8.5,
  tickMaxMs: 14,
  pipelineLatencyMeanMs: 41,
  pipelineLatencyMaxMs: 55,
  latencyUnavailable: 0,
  frameTimeOrigin: "capture",
  longestRenderGapMs: 34,
  longTasks: 0,
  videoTextureUploads: 30,
  hand: {
    required: true,
    trackingHz: 30,
    usefulTrackingHz: 29,
    redundantInference: 1,
    inferenceMeanMs: 6.5,
    inferenceMaxMs: 9,
    delegate: "gpu",
  },
  face: {
    required: false,
    trackingHz: null,
    usefulTrackingHz: null,
    redundantInference: null,
    inferenceMeanMs: null,
    inferenceMaxMs: null,
    delegate: null,
  },
  cameraResolution: { width: 1280, height: 720 },
  cameraSettings: { width: 1280, height: 720, frameRate: null },
  qualityTier: "high",
  qualityMode: "auto",
};

const HISTORY: readonly QualityTierHistoryEntry[] = [
  { t: 0, tier: "high", mode: "auto" },
  { t: 4000, tier: "reducedCadence", mode: "auto" },
];

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

describe("buildDiagnosticsExport", () => {
  it("contains the required top-level fields", () => {
    const data = buildDiagnosticsExport(MEASURED, HISTORY, CONTEXT);
    expect(sortedKeys(data)).toEqual(
      ["exportedAt", "measurements", "qualityTierHistory", "schemaVersion", "userAgent", "windowMs"].sort(),
    );
    expect(data.schemaVersion).toBe(DIAGNOSTICS_EXPORT_SCHEMA_VERSION);
    expect(data.exportedAt).toBe("2025-03-04T05:06:07.890Z");
    expect(data.userAgent).toBe("TestAgent/1.0");
    expect(data.windowMs).toBe(1000);
    expect(data.qualityTierHistory).toEqual(HISTORY);
  });

  it("copies the measurement with per-model delegates", () => {
    const [measurement] = buildDiagnosticsExport(MEASURED, HISTORY, CONTEXT).measurements;
    const { windowMs: _windowMs, ...expected } = MEASURED;
    expect(measurement).toEqual(expected);
    expect(measurement?.hand.delegate).toBe("gpu");
    expect(measurement?.face.delegate).toBeNull();
  });

  it("keeps unmeasured values null through JSON, never 0", () => {
    const collector = createDiagnosticsCollector({ now: () => 0 });
    const fresh = collector.getSnapshot();
    const parsed = JSON.parse(serializeDiagnosticsExport(buildDiagnosticsExport(fresh, [], CONTEXT)));
    const m = parsed.measurements[0];
    expect(m.renderFps).toBeNull();
    expect(m.cameraFps).toBeNull();
    expect(m.droppedFrames).toBeNull();
    expect(m.hand).toEqual({
      required: false,
      trackingHz: null,
      usefulTrackingHz: null,
      redundantInference: null,
      inferenceMeanMs: null,
      inferenceMaxMs: null,
      delegate: null,
    });
    for (const key of ["tickRate", "unobservedFrames", "tickMeanMs", "pipelineLatencyMeanMs", "latencyUnavailable", "longTasks"]) {
      expect(m[key], key).toBeNull();
    }
    expect(m.cameraResolution).toBeNull();
    expect(m.cameraSettings).toBeNull();
    expect(m.qualityTier).toBeNull();
    expect(parsed.qualityTierHistory).toEqual([]);
  });

  it("serializes to JSON matching the documented shape at every level", () => {
    const parsed = JSON.parse(serializeDiagnosticsExport(buildDiagnosticsExport(MEASURED, HISTORY, CONTEXT)));
    expect(parsed.schemaVersion).toBe(2);
    expect(typeof parsed.exportedAt).toBe("string");
    expect(new Date(parsed.exportedAt).toISOString()).toBe(parsed.exportedAt);
    expect(parsed.measurements).toHaveLength(1);
    const m = parsed.measurements[0];
    expect(sortedKeys(m)).toEqual(
      [
        "t", "captureState", "tickRate", "renderFps", "cameraFps", "droppedFrames", "unobservedFrames",
        "tickMeanMs", "tickMaxMs", "pipelineLatencyMeanMs", "pipelineLatencyMaxMs", "latencyUnavailable",
        "frameTimeOrigin", "longestRenderGapMs", "longTasks", "videoTextureUploads", "hand", "face",
        "cameraResolution", "cameraSettings", "qualityTier", "qualityMode",
      ].sort(),
    );
    const modelKeys = [
      "required", "trackingHz", "usefulTrackingHz", "redundantInference", "inferenceMeanMs", "inferenceMaxMs", "delegate",
    ].sort();
    expect(sortedKeys(m.hand)).toEqual(modelKeys);
    expect(sortedKeys(m.face)).toEqual(modelKeys);
    expect(sortedKeys(m.cameraResolution)).toEqual(["height", "width"]);
    expect(sortedKeys(m.cameraSettings)).toEqual(["frameRate", "height", "width"]);
    // Oldest first, each entry exactly { t, tier, mode }.
    expect(parsed.qualityTierHistory.map((e: { t: number }) => e.t)).toEqual([0, 4000]);
    for (const entry of parsed.qualityTierHistory) expect(sortedKeys(entry)).toEqual(["mode", "t", "tier"]);
  });

  it("exports non-finite numbers as null", () => {
    const [m] = buildDiagnosticsExport({ ...MEASURED, renderFps: Number.NaN }, [], CONTEXT).measurements;
    expect(m?.renderFps).toBeNull();
  });

  it("drops any field outside the allow list", () => {
    const polluted = {
      ...MEASURED,
      landmarks: [[0.1, 0.2]],
      frame: "data:image/png;base64,AAAA",
      hand: { ...MEASURED.hand, landmarks: [1, 2, 3] },
      cameraSettings: { width: 1280, height: 720, frameRate: 30, deviceId: "secret-id", label: "FaceTime HD" },
    } as unknown as DiagnosticsSnapshot;
    const history = [{ t: 1, tier: "low", mode: "manual", deviceId: "x" }] as unknown as QualityTierHistoryEntry[];
    const json = serializeDiagnosticsExport(buildDiagnosticsExport(polluted, history, CONTEXT));
    for (const word of ['"landmarks"', '"frame"', '"deviceId"', "secret-id", '"label"', "FaceTime", "base64"]) {
      expect(json).not.toContain(word);
    }
  });
});

describe("diagnosticsExportFilename", () => {
  it("formats the UTC time with zero padding", () => {
    expect(diagnosticsExportFilename(NOW)).toBe("josschat-diagnostics-20250304-050607.json");
  });
});

function fakeEnvironment() {
  const log: string[] = [];
  const deferred: (() => void)[] = [];
  const blobs: Blob[] = [];
  const anchor: DownloadAnchor = {
    href: "",
    download: "",
    rel: "",
    click: () => log.push(`click ${anchor.href} ${anchor.download}`),
    remove: () => log.push("remove"),
  };
  const env: DownloadEnvironment = {
    createObjectURL: (blob) => {
      blobs.push(blob);
      log.push("create");
      return "blob:fake-1";
    },
    revokeObjectURL: (url) => log.push(`revoke ${url}`),
    createAnchor: () => anchor,
    attach: () => log.push("attach"),
    defer: (callback) => deferred.push(callback),
  };
  return { env, log, deferred, blobs, anchor };
}

describe("downloadTextFile", () => {
  it("clicks a download anchor and revokes the URL afterwards", async () => {
    const fake = fakeEnvironment();
    downloadTextFile("a.json", '{"x":1}', "application/json", fake.env);
    expect(fake.log).toEqual(["create", "attach", "click blob:fake-1 a.json"]);
    expect(fake.anchor.rel).toBe("noopener");
    expect(fake.blobs[0]?.type).toBe("application/json");
    expect(await fake.blobs[0]?.text()).toBe('{"x":1}');
    expect(fake.deferred).toHaveLength(1);
    fake.deferred[0]!();
    expect(fake.log.slice(3)).toEqual(["remove", "revoke blob:fake-1"]);
  });

  it("revokes the URL and rethrows when the click fails", () => {
    const fake = fakeEnvironment();
    fake.anchor.click = () => {
      throw new Error("blocked");
    };
    expect(() => downloadTextFile("a.json", "{}", "application/json", fake.env)).toThrow("blocked");
    expect(fake.log).toEqual(["create", "attach", "remove", "revoke blob:fake-1"]);
    expect(fake.deferred).toHaveLength(0);
  });
});
