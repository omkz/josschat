/**
 * Main-thread feature detection for the worker spike (Requirement 16.1).
 * Every capability is probed, never assumed; anything missing is reported as
 * "unsupported" and the dependent checks are not attempted.
 */
import type { WorkerKind } from "./protocol";

export interface MainThreadFeatures {
  readonly worker: boolean;
  /** Detected through the `type` option getter; only meaningful when `worker` is true. */
  readonly moduleWorker: boolean;
  readonly createImageBitmap: boolean;
  readonly offscreenCanvas: boolean;
  readonly transferControlToOffscreen: boolean;
  readonly webgl2: boolean;
}

/** Globals the probe reads. Injected in tests, `globalThis` in the browser. */
export interface FeatureProbeEnv {
  readonly Worker?: unknown;
  readonly createImageBitmap?: unknown;
  readonly OffscreenCanvas?: unknown;
  readonly HTMLCanvasElement?: unknown;
  readonly document?: { createElement(tag: "canvas"): { getContext(id: "webgl2"): unknown } };
  readonly URL?: { createObjectURL(blob: Blob): string; revokeObjectURL(url: string): void };
  readonly Blob?: unknown;
}

type WorkerConstructor = new (url: string, options: WorkerOptions) => { terminate(): void };

/**
 * Standard module-worker detection: browsers without module workers never
 * read the `type` option. The probe worker runs an empty script and is
 * terminated immediately.
 */
function detectModuleWorker(env: FeatureProbeEnv): boolean {
  if (typeof env.Worker !== "function" || typeof env.Blob !== "function" || !env.URL) return false;
  const BlobCtor = env.Blob as typeof Blob;
  const url = env.URL.createObjectURL(new BlobCtor([""], { type: "text/javascript" }));
  let typeRead = false;
  try {
    const options = {
      get type(): WorkerType {
        typeRead = true;
        return "module";
      },
    } as WorkerOptions;
    new (env.Worker as WorkerConstructor)(url, options).terminate();
  } catch {
    // A throwing constructor means module workers cannot be used here.
    typeRead = false;
  } finally {
    env.URL.revokeObjectURL(url);
  }
  return typeRead;
}

function detectWebgl2(env: FeatureProbeEnv): boolean {
  if (!env.document) return false;
  try {
    const context = env.document.createElement("canvas").getContext("webgl2") as WebGL2RenderingContext | null;
    if (!context) return false;
    context.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export function detectMainThreadFeatures(env: FeatureProbeEnv = globalThis as unknown as FeatureProbeEnv): MainThreadFeatures {
  const worker = typeof env.Worker === "function";
  const canvasProto = (env.HTMLCanvasElement as { prototype?: Record<string, unknown> } | undefined)?.prototype;
  return {
    worker,
    moduleWorker: worker && detectModuleWorker(env),
    createImageBitmap: typeof env.createImageBitmap === "function",
    offscreenCanvas: typeof env.OffscreenCanvas === "function",
    transferControlToOffscreen: typeof canvasProto?.["transferControlToOffscreen"] === "function",
    webgl2: detectWebgl2(env),
  };
}

/**
 * Why a worker of the given kind cannot be evaluated, or `null` if the
 * main-thread prerequisites are present. Frames are sent as transferred
 * ImageBitmaps, so `createImageBitmap` is required.
 */
export function workerUnsupportedReason(features: MainThreadFeatures, kind: WorkerKind): string | null {
  if (!features.worker) return "Web Workers are not available";
  if (kind === "module" && !features.moduleWorker) return "module workers are not available";
  if (!features.createImageBitmap) return "createImageBitmap is not available";
  return null;
}
