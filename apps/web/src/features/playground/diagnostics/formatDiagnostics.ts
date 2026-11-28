/**
 * Pure mapping from a `DiagnosticsSnapshot` to Diagnostics_Panel rows
 * (Requirements 12.1, 12.6, 6.14, 4.10).
 *
 * Every value shown comes from the snapshot. A `null` measurement renders as
 * `NOT_MEASURED`, never as a placeholder number (Requirement 12.6). `0` is a
 * real measurement ("measured, none happened") and renders as 0.
 */
import type {
  CameraSettings,
  DiagnosticsCaptureState,
  DiagnosticsSnapshot,
  ModelDiagnostics,
} from "../../../engines/diagnostics/diagnosticsCollector";
import type { QualityMode, QualityTierName } from "../../../engines/quality/qualityController";
import type { Delegate } from "../../../engines/tracking/trackingEngine";

export const NOT_MEASURED = "not measured";

/** Capture state wording; Paused and Stopped are worded distinctly (Requirement 6.14). */
export const CAPTURE_STATE_LABELS: Readonly<Record<DiagnosticsCaptureState, string>> = Object.freeze({
  idle: "Idle: the camera loop has not started",
  active: "Active: rendering and tracking run",
  paused: "Paused: rendering and tracking are paused, the camera stays on",
  stopped: "Stopped: the camera is stopped",
  error: "Error: the camera loop stopped after an error",
});

/** Delegate in use (Requirement 4.10). The engine tries GPU first and retries once on CPU. */
export const DELEGATE_LABELS: Readonly<Record<Delegate, string>> = Object.freeze({
  gpu: "GPU",
  cpu: "CPU (GPU unavailable)",
  unknown: "model not loaded",
});

export const QUALITY_TIER_LABELS: Readonly<Record<QualityTierName, string>> = Object.freeze({
  high: "High",
  reducedCadence: "Reduced tracking cadence",
  reducedResolution: "Reduced render resolution",
  reducedEffects: "Reduced effect quality",
  low: "Low",
});

export const QUALITY_MODE_LABELS: Readonly<Record<QualityMode, string>> = Object.freeze({
  auto: "automatic",
  manual: "manual override",
});

export interface DiagnosticsRow {
  /** Stable key for keyed rendering and tests. */
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

/** Integers as-is, other values to one decimal. */
function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatSeconds(ms: number): string {
  return `${formatNumber(ms / 1000)} s`;
}

function orNotMeasured(value: number | null, unit: string): string {
  return value === null ? NOT_MEASURED : `${formatNumber(value)} ${unit}`;
}

function formatInference(model: ModelDiagnostics): string {
  if (model.inferenceMeanMs === null || model.inferenceMaxMs === null) return NOT_MEASURED;
  return `${model.inferenceMeanMs.toFixed(1)} ms mean, ${model.inferenceMaxMs.toFixed(1)} ms max`;
}

function formatCameraSettings(settings: CameraSettings | null): string {
  if (settings === null) return NOT_MEASURED;
  const size =
    settings.width !== null && settings.height !== null ? `${settings.width} × ${settings.height}` : null;
  const rate = settings.frameRate !== null ? `${formatNumber(settings.frameRate)} fps` : null;
  if (size === null && rate === null) return NOT_MEASURED;
  return [size ?? `size ${NOT_MEASURED}`, rate ?? `frame rate ${NOT_MEASURED}`].join(", ");
}

function modelRows(name: "hand" | "face", title: string, model: ModelDiagnostics): DiagnosticsRow[] {
  return [
    { key: `${name}.required`, label: `${title} model`, value: model.required ? "used by this effect" : "not used by this effect" },
    { key: `${name}.trackingHz`, label: `${title} tracking rate`, value: orNotMeasured(model.trackingHz, "Hz") },
    { key: `${name}.inference`, label: `${title} inference time`, value: formatInference(model) },
    {
      key: `${name}.delegate`,
      label: `${title} delegate`,
      value: model.delegate === null ? NOT_MEASURED : DELEGATE_LABELS[model.delegate],
    },
  ];
}

export function formatDiagnostics(snapshot: DiagnosticsSnapshot): DiagnosticsRow[] {
  const windowLabel = formatSeconds(snapshot.windowMs);
  const quality =
    snapshot.qualityTier === null
      ? NOT_MEASURED
      : snapshot.qualityMode === null
        ? QUALITY_TIER_LABELS[snapshot.qualityTier]
        : `${QUALITY_TIER_LABELS[snapshot.qualityTier]} (${QUALITY_MODE_LABELS[snapshot.qualityMode]})`;
  const resolution = snapshot.cameraResolution;
  return [
    { key: "captureState", label: "Capture", value: CAPTURE_STATE_LABELS[snapshot.captureState] },
    { key: "window", label: "Rolling window", value: windowLabel },
    { key: "renderFps", label: "Render rate", value: orNotMeasured(snapshot.renderFps, "fps") },
    { key: "cameraFps", label: "Camera frame rate", value: orNotMeasured(snapshot.cameraFps, "fps") },
    {
      key: "droppedFrames",
      label: "Dropped frames",
      value: snapshot.droppedFrames === null ? NOT_MEASURED : `${snapshot.droppedFrames} in the last ${windowLabel}`,
    },
    ...modelRows("hand", "Hand", snapshot.hand),
    ...modelRows("face", "Face", snapshot.face),
    {
      key: "cameraResolution",
      label: "Camera resolution",
      value: resolution === null ? NOT_MEASURED : `${resolution.width} × ${resolution.height}`,
    },
    { key: "cameraSettings", label: "Camera settings (browser-reported)", value: formatCameraSettings(snapshot.cameraSettings) },
    { key: "qualityTier", label: "Quality tier", value: quality },
  ];
}
