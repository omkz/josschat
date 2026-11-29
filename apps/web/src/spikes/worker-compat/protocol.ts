/**
 * Message protocol between the worker-compatibility spike harness and its
 * worker (Requirement 16). Spike-only code: production modules must not
 * import anything under `src/spikes/` (guarded by `noProductionImports.test.ts`).
 *
 * The worker file imports only types from here, so it stays free of runtime
 * imports and can run as a classic worker too.
 */

export const SPIKE_PROTOCOL_VERSION = 1;

/** How the worker script itself is started. */
export type WorkerKind = "module" | "classic";

/**
 * Which MediaPipe WASM loader script is used. `classic` is
 * `vision_wasm_internal.js` (a plain script, loaded with `importScripts` or a
 * `<script>` tag); `module` is `vision_wasm_module_internal.js` (an ES module,
 * loaded with `import()`).
 */
export type WasmLoaderKind = "classic" | "module";

/** MediaPipe delegate requested explicitly, with no automatic fallback. */
export type SpikeDelegate = "GPU" | "CPU";

/** Capabilities probed inside the worker scope. */
export interface WorkerFeatures {
  readonly importScripts: boolean;
  readonly offscreenCanvas: boolean;
  readonly webgl2InWorker: boolean;
  readonly createImageBitmap: boolean;
}

export interface InitRequest {
  readonly type: "init";
  readonly protocol: typeof SPIKE_PROTOCOL_VERSION;
  readonly workerKind: WorkerKind;
  /** Absolute URL of the tasks-vision library: ESM bundle for module workers, IIFE bundle for classic. */
  readonly visionLibraryUrl: string;
  readonly wasmLoaderUrl: string;
  readonly wasmBinaryUrl: string;
  readonly handModelUrl: string;
  readonly delegate: SpikeDelegate;
  readonly numHands: number;
  readonly minHandDetectionConfidence: number;
  readonly minHandPresenceConfidence: number;
  readonly minTrackingConfidence: number;
}

export interface FrameRequest {
  readonly type: "frame";
  readonly id: number;
  /** Relative, strictly increasing timestamp for VIDEO running mode. */
  readonly timestampMs: number;
  /** Transferred to the worker; the worker closes it. */
  readonly frame: ImageBitmap;
}

export interface DisposeRequest {
  readonly type: "dispose";
}

export type WorkerRequest = InitRequest | FrameRequest | DisposeRequest;

/** Stage at which a worker-side failure happened. */
export type ErrorStage = "protocol" | "library" | "landmarker" | "inference";

export type WorkerResponse =
  | { readonly type: "features"; readonly features: WorkerFeatures }
  | { readonly type: "unsupported"; readonly reason: string }
  | { readonly type: "ready"; readonly libraryLoadMs: number; readonly landmarkerCreateMs: number }
  | { readonly type: "result"; readonly id: number; readonly inferenceMs: number; readonly handCount: number }
  | { readonly type: "error"; readonly stage: ErrorStage; readonly id: number | null; readonly message: string }
  | { readonly type: "disposed" };

/** Upper bound for error text carried over the protocol. */
export const MAX_MESSAGE_LENGTH = 500;

const ERROR_STAGES: readonly ErrorStage[] = ["protocol", "library", "landmarker", "inference"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isBoundedString(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_MESSAGE_LENGTH;
}

function parseFeatures(value: unknown): WorkerFeatures | null {
  if (!isRecord(value)) return null;
  const keys = ["importScripts", "offscreenCanvas", "webgl2InWorker", "createImageBitmap"] as const;
  for (const key of keys) {
    if (typeof value[key] !== "boolean") return null;
  }
  return {
    importScripts: value["importScripts"] as boolean,
    offscreenCanvas: value["offscreenCanvas"] as boolean,
    webgl2InWorker: value["webgl2InWorker"] as boolean,
    createImageBitmap: value["createImageBitmap"] as boolean,
  };
}

/**
 * Validates a message received from the worker. Returns `null` for anything
 * that does not match the protocol exactly, so the harness never records a
 * value it cannot trust.
 */
export function parseWorkerResponse(data: unknown): WorkerResponse | null {
  if (!isRecord(data)) return null;
  switch (data["type"]) {
    case "features": {
      const features = parseFeatures(data["features"]);
      return features ? { type: "features", features } : null;
    }
    case "unsupported":
      return isBoundedString(data["reason"]) ? { type: "unsupported", reason: data["reason"] } : null;
    case "ready":
      return isFiniteNonNegative(data["libraryLoadMs"]) && isFiniteNonNegative(data["landmarkerCreateMs"])
        ? { type: "ready", libraryLoadMs: data["libraryLoadMs"], landmarkerCreateMs: data["landmarkerCreateMs"] }
        : null;
    case "result":
      return isId(data["id"]) &&
        isFiniteNonNegative(data["inferenceMs"]) &&
        isId(data["handCount"])
        ? { type: "result", id: data["id"], inferenceMs: data["inferenceMs"], handCount: data["handCount"] }
        : null;
    case "error": {
      const stage = data["stage"];
      const id = data["id"];
      if (!ERROR_STAGES.includes(stage as ErrorStage)) return null;
      if (id !== null && !isId(id)) return null;
      if (!isBoundedString(data["message"])) return null;
      return { type: "error", stage: stage as ErrorStage, id, message: data["message"] };
    }
    case "disposed":
      return { type: "disposed" };
    default:
      return null;
  }
}
