/**
 * Diagnostics JSON export (Requirement 12.5; design "Diagnostics export shape").
 *
 * Pure: the caller passes the snapshot, the Quality_Tier history, the user
 * agent and the export time. Every field is copied through an explicit allow
 * list, so nothing else the snapshot may carry reaches the file.
 *
 * Honesty (Requirements 12.6, 18.10): a value that was not measured stays
 * `null`; it is never coerced to 0. A non-finite number is exported as `null`
 * as well, since JSON cannot represent it.
 *
 * Privacy (Requirement 12.7): the export holds numbers, enum names,
 * timestamps and the user agent only. No media, frames, landmarks, device ids
 * or device labels.
 */
import type {
  CameraResolution,
  CameraSettings,
  DiagnosticsCaptureState,
  DiagnosticsSnapshot,
  ModelDiagnostics,
  QualityTierHistoryEntry,
} from "../../../engines/diagnostics/diagnosticsCollector";
import type { QualityMode, QualityTierName } from "../../../engines/quality/qualityController";
import type { Delegate } from "../../../engines/tracking/trackingEngine";

/** Bumped on any breaking change to `DiagnosticsExport`. */
export const DIAGNOSTICS_EXPORT_SCHEMA_VERSION = 1;

export interface DiagnosticsExportModel {
  readonly required: boolean;
  readonly trackingHz: number | null;
  readonly inferenceMeanMs: number | null;
  readonly inferenceMaxMs: number | null;
  readonly delegate: Delegate | null;
}

export interface DiagnosticsExportMeasurement {
  /** Effect time (ms, excludes the Paused_State) at which the window ended. */
  readonly t: number;
  readonly captureState: DiagnosticsCaptureState;
  readonly renderFps: number | null;
  readonly cameraFps: number | null;
  readonly droppedFrames: number | null;
  readonly hand: DiagnosticsExportModel;
  readonly face: DiagnosticsExportModel;
  readonly cameraResolution: CameraResolution | null;
  readonly cameraSettings: CameraSettings | null;
  readonly qualityTier: QualityTierName | null;
  readonly qualityMode: QualityMode | null;
}

export interface DiagnosticsExport {
  readonly schemaVersion: typeof DIAGNOSTICS_EXPORT_SCHEMA_VERSION;
  /** ISO 8601 wall-clock time of the export. */
  readonly exportedAt: string;
  readonly userAgent: string;
  /** Rolling window length every windowed value covers. */
  readonly windowMs: number;
  /** Most recent rolling window, oldest first. Currently one entry: the window ending at export time. */
  readonly measurements: readonly DiagnosticsExportMeasurement[];
  /** Oldest first; `t` is effect time, comparable with `measurements[].t`. */
  readonly qualityTierHistory: readonly QualityTierHistoryEntry[];
}

export interface DiagnosticsExportContext {
  readonly userAgent: string;
  /** Wall-clock export time. */
  readonly now: Date;
}

function num(value: number | null): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function exportModel(model: ModelDiagnostics): DiagnosticsExportModel {
  return {
    required: model.required,
    trackingHz: num(model.trackingHz),
    inferenceMeanMs: num(model.inferenceMeanMs),
    inferenceMaxMs: num(model.inferenceMaxMs),
    delegate: model.delegate,
  };
}

function exportResolution(resolution: CameraResolution | null): CameraResolution | null {
  return resolution === null ? null : { width: resolution.width, height: resolution.height };
}

function exportSettings(settings: CameraSettings | null): CameraSettings | null {
  return settings === null
    ? null
    : { width: num(settings.width), height: num(settings.height), frameRate: num(settings.frameRate) };
}

export function buildDiagnosticsExport(
  snapshot: DiagnosticsSnapshot,
  history: readonly QualityTierHistoryEntry[],
  context: DiagnosticsExportContext,
): DiagnosticsExport {
  return {
    schemaVersion: DIAGNOSTICS_EXPORT_SCHEMA_VERSION,
    exportedAt: context.now.toISOString(),
    userAgent: context.userAgent,
    windowMs: snapshot.windowMs,
    measurements: [
      {
        t: snapshot.t,
        captureState: snapshot.captureState,
        renderFps: num(snapshot.renderFps),
        cameraFps: num(snapshot.cameraFps),
        droppedFrames: num(snapshot.droppedFrames),
        hand: exportModel(snapshot.hand),
        face: exportModel(snapshot.face),
        cameraResolution: exportResolution(snapshot.cameraResolution),
        cameraSettings: exportSettings(snapshot.cameraSettings),
        qualityTier: snapshot.qualityTier,
        qualityMode: snapshot.qualityMode,
      },
    ],
    qualityTierHistory: history.map((entry) => ({ t: entry.t, tier: entry.tier, mode: entry.mode })),
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** `josschat-diagnostics-YYYYMMDD-HHMMSS.json`, in UTC to match `exportedAt`. */
export function diagnosticsExportFilename(now: Date): string {
  const date = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}`;
  const time = `${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}`;
  return `josschat-diagnostics-${date}-${time}.json`;
}

export function serializeDiagnosticsExport(data: DiagnosticsExport): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}
