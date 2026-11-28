import type {
  FaceLandmarkerOptions,
  FaceLandmarkerResult,
  FilesetResolver,
  HandLandmarkerOptions,
  HandLandmarkerResult,
} from "@mediapipe/tasks-vision";

/** Paths returned by `FilesetResolver.forVisionTasks`. The library does not export this type. */
export type WasmFileset = Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>;

/**
 * The subset of a MediaPipe `HandLandmarker` the Tracking_Engine uses.
 * Real `HandLandmarker` instances satisfy it; tests can pass mocks.
 */
export interface HandLandmarkerTask {
  detectForVideo(videoFrame: HTMLVideoElement, timestampMs: number): HandLandmarkerResult;
  close(): void;
}

/** The subset of a MediaPipe `FaceLandmarker` the Tracking_Engine uses. */
export interface FaceLandmarkerTask {
  detectForVideo(videoFrame: HTMLVideoElement, timestampMs: number): FaceLandmarkerResult;
  close(): void;
}

/**
 * Injectable access to `@mediapipe/tasks-vision`. The Tracking_Engine depends
 * only on this interface so unit tests can substitute mocks.
 */
export interface MediaPipeVision {
  /** Wraps `FilesetResolver.forVisionTasks(wasmBasePath)`. */
  loadFileset(wasmBasePath: string): Promise<WasmFileset>;
  /** Wraps `HandLandmarker.createFromOptions`. */
  createHandLandmarker(fileset: WasmFileset, options: HandLandmarkerOptions): Promise<HandLandmarkerTask>;
  /** Wraps `FaceLandmarker.createFromOptions`. */
  createFaceLandmarker(fileset: WasmFileset, options: FaceLandmarkerOptions): Promise<FaceLandmarkerTask>;
}

type TasksVisionModule = typeof import("@mediapipe/tasks-vision");

/**
 * Real MediaPipe access. The library is imported lazily on first use, so it
 * is code-split from the main bundle and only fetched once a model is needed.
 * The import resolves to a bundled same-origin chunk, not a CDN.
 */
export function createMediaPipeVision(): MediaPipeVision {
  let modulePromise: Promise<TasksVisionModule> | null = null;
  const load = (): Promise<TasksVisionModule> => {
    if (!modulePromise) {
      modulePromise = import("@mediapipe/tasks-vision").catch((error: unknown) => {
        // Allow a later retry to import again.
        modulePromise = null;
        throw error;
      });
    }
    return modulePromise;
  };

  return {
    async loadFileset(wasmBasePath) {
      const { FilesetResolver } = await load();
      return FilesetResolver.forVisionTasks(wasmBasePath);
    },
    async createHandLandmarker(fileset, options) {
      const { HandLandmarker } = await load();
      return HandLandmarker.createFromOptions(fileset, options);
    },
    async createFaceLandmarker(fileset, options) {
      const { FaceLandmarker } = await load();
      return FaceLandmarker.createFromOptions(fileset, options);
    },
  };
}
