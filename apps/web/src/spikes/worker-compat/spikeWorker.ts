/**
 * Worker side of the worker-compatibility spike (Requirement 16).
 *
 * The same file is started both as a module worker and as a classic worker,
 * so it must not contain runtime `import` or `export` statements: only type
 * imports, which are erased. The tasks-vision library is loaded at runtime
 * from the URL in the init message: `import()` of the ESM bundle in a module
 * worker, `importScripts()` of the IIFE bundle (global `Vision`) in a classic
 * worker.
 *
 * The worker never sends landmarks back, only timing and the hand count.
 *
 * Types are referenced with `import("...")` type expressions instead of
 * `import type` statements: a top-level import would make this file a module
 * and the dev transform would emit `export {}`, a syntax error in a classic
 * worker. Everything lives in one block so nothing leaks into global scope.
 */
{
  type VisionLibrary = typeof import("@mediapipe/tasks-vision");
  type HandLandmarker = import("@mediapipe/tasks-vision").HandLandmarker;
  type ErrorStage = import("./protocol").ErrorStage;
  type InitRequest = import("./protocol").InitRequest;
  type WorkerFeatures = import("./protocol").WorkerFeatures;
  type WorkerRequest = import("./protocol").WorkerRequest;
  type WorkerResponse = import("./protocol").WorkerResponse;

  /** The parts of `DedicatedWorkerGlobalScope` this file uses (the app compiles against the DOM lib). */
  interface SpikeWorkerScope {
    postMessage(message: WorkerResponse): void;
    addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
    removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
    close(): void;
    importScripts?: (...urls: string[]) => void;
    Vision?: VisionLibrary;
  }

  const scope = self as unknown as SpikeWorkerScope;
  // Kept equal to protocol.ts MAX_MESSAGE_LENGTH; runtime imports are not possible here.
  const maxMessageLength = 500;
  let landmarker: HandLandmarker | null = null;
  let initStarted = false;
  let disposed = false;

  const describe = (error: unknown): string => {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return text.slice(0, maxMessageLength);
  };

  const fail = (stage: ErrorStage, id: number | null, error: unknown): void => {
    scope.postMessage({ type: "error", stage, id, message: describe(error) });
  };

  const probeFeatures = (): WorkerFeatures => {
    const hasOffscreen = typeof OffscreenCanvas === "function";
    let webgl2 = false;
    if (hasOffscreen) {
      try {
        const context = new OffscreenCanvas(1, 1).getContext("webgl2");
        webgl2 = context !== null;
        context?.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        webgl2 = false;
      }
    }
    // Module workers define importScripts but throw a TypeError when it is
    // called; a call with no URLs is a no-op in classic workers.
    let importScriptsUsable = false;
    if (typeof scope.importScripts === "function") {
      try {
        scope.importScripts();
        importScriptsUsable = true;
      } catch {
        importScriptsUsable = false;
      }
    }
    return {
      importScripts: importScriptsUsable,
      offscreenCanvas: hasOffscreen,
      webgl2InWorker: webgl2,
      createImageBitmap: typeof createImageBitmap === "function",
    };
  };

  const loadLibrary = async (request: InitRequest): Promise<VisionLibrary> => {
    if (request.workerKind === "module") {
      return (await import(/* @vite-ignore */ request.visionLibraryUrl)) as VisionLibrary;
    }
    if (typeof scope.importScripts !== "function") throw new Error("importScripts is not available");
    scope.importScripts(request.visionLibraryUrl);
    if (!scope.Vision) throw new Error("IIFE bundle did not define the global Vision");
    return scope.Vision;
  };

  const init = async (request: InitRequest): Promise<void> => {
    const features = probeFeatures();
    scope.postMessage({ type: "features", features });
    if (request.delegate === "GPU" && !features.webgl2InWorker) {
      scope.postMessage({ type: "unsupported", reason: "WebGL2 on OffscreenCanvas is not available in this worker" });
      return;
    }

    const libraryStart = performance.now();
    let vision: VisionLibrary;
    try {
      vision = await loadLibrary(request);
    } catch (error) {
      fail("library", null, error);
      return;
    }
    const libraryLoadMs = performance.now() - libraryStart;

    const createStart = performance.now();
    let created: HandLandmarker;
    try {
      created = await vision.HandLandmarker.createFromOptions(
        { wasmLoaderPath: request.wasmLoaderUrl, wasmBinaryPath: request.wasmBinaryUrl },
        {
          baseOptions: { modelAssetPath: request.handModelUrl, delegate: request.delegate },
          runningMode: "VIDEO",
          numHands: request.numHands,
          minHandDetectionConfidence: request.minHandDetectionConfidence,
          minHandPresenceConfidence: request.minHandPresenceConfidence,
          minTrackingConfidence: request.minTrackingConfidence,
        },
      );
    } catch (error) {
      fail("landmarker", null, error);
      return;
    }
    if (disposed) {
      // Creation finished after dispose: release immediately, never register.
      created.close();
      return;
    }
    landmarker = created;
    scope.postMessage({ type: "ready", libraryLoadMs, landmarkerCreateMs: performance.now() - createStart });
  };

  const detect = (id: number, timestampMs: number, frame: ImageBitmap): void => {
    try {
      if (!landmarker) throw new Error("landmarker is not ready");
      const start = performance.now();
      const result = landmarker.detectForVideo(frame, timestampMs);
      const inferenceMs = performance.now() - start;
      scope.postMessage({ type: "result", id, inferenceMs, handCount: result.landmarks.length });
    } catch (error) {
      fail("inference", id, error);
    } finally {
      frame.close();
    }
  };

  const dispose = (): void => {
    disposed = true;
    try {
      landmarker?.close();
    } catch {
      // Closing is best effort; the worker is terminated next either way.
    }
    landmarker = null;
    scope.removeEventListener("message", onMessage);
    scope.postMessage({ type: "disposed" });
    scope.close();
  };

  function onMessage(event: MessageEvent<unknown>): void {
    const request = event.data as WorkerRequest | null;
    if (typeof request !== "object" || request === null || disposed) return;
    switch (request.type) {
      case "init":
        if (initStarted) {
          fail("protocol", null, "init received twice");
          return;
        }
        initStarted = true;
        void init(request);
        return;
      case "frame":
        if (!Number.isInteger(request.id) || !(request.frame instanceof ImageBitmap)) {
          fail("protocol", null, "malformed frame message");
          return;
        }
        detect(request.id, request.timestampMs, request.frame);
        return;
      case "dispose":
        dispose();
        return;
      default:
        fail("protocol", null, "unknown message type");
    }
  }

  scope.addEventListener("message", onMessage);
}
