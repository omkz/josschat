/**
 * Measurement runs for the worker spike (Requirement 16.2). A run drives a
 * requestAnimationFrame loop that draws the camera frame to a 2D canvas (the
 * render FPS proxy) and runs hand inference with at most one frame in flight,
 * either on the main thread or in a spike worker. Every number in a report
 * comes from `performance.now()` deltas taken during the run.
 */
import { MODEL_ASSETS, TRACKING } from "../../engines/tracking/constants";
import { createMediaPipeVision, type HandLandmarkerTask } from "../../engines/tracking/mediapipeVision";
import type { SpikeDelegate, WasmLoaderKind, WorkerKind } from "./protocol";
import { createSampleCollector, type SampleSummary } from "./sampleStats";
import { startSpikeWorkerClient, type InitOutcome, type SpikeWorkerClient } from "./workerClient";

/** Same-origin URLs for every loader variant, resolved by the harness. */
export interface AssetUrls {
  readonly visionEsm: string;
  readonly visionIife: string;
  readonly wasm: Readonly<Record<WasmLoaderKind, { readonly loader: string; readonly binary: string }>>;
  readonly handModel: string;
}

export type RunConfig =
  | { readonly mode: "main-thread"; readonly delegate: SpikeDelegate }
  | {
      readonly mode: "worker";
      readonly workerKind: WorkerKind;
      readonly wasmLoader: WasmLoaderKind;
      readonly delegate: SpikeDelegate;
    };

export interface EnvironmentInfo {
  readonly userAgent: string;
  readonly userAgentBrands: readonly string[] | null;
  readonly platform: string | null;
  readonly mobile: boolean | null;
  readonly hardwareConcurrency: number | null;
  readonly devicePixelRatio: number;
}

export interface MeasurementReport {
  readonly harness: "worker-compat-spike";
  readonly harnessVersion: 1;
  readonly recordedAt: string;
  readonly environment: EnvironmentInfo;
  readonly config: RunConfig;
  /** `false` when the run must not be used (tab hidden, error, cancelled, no samples). */
  readonly valid: boolean;
  readonly invalidReason: string | null;
  readonly requestedDurationMs: number;
  readonly measuredDurationMs: number | null;
  readonly videoSize: { readonly width: number; readonly height: number } | null;
  readonly load: { readonly libraryLoadMs: number | null; readonly landmarkerCreateMs: number } | null;
  /** Time inside `detectForVideo` (main thread, or inside the worker). */
  readonly inferenceMs: SampleSummary | null;
  /** Worker only: ImageBitmap creation + transfer + inference + reply. */
  readonly roundTripMs: SampleSummary | null;
  /** Main-thread blocking per inference call (main: inference; worker: createImageBitmap + postMessage). */
  readonly mainThreadBlockingMs: SampleSummary | null;
  /** Intervals between requestAnimationFrame callbacks. */
  readonly frameIntervalMs: SampleSummary | null;
  readonly renderFps: number | null;
  readonly inferencesPerSecond: number | null;
  readonly errors: readonly string[];
}

export function readEnvironment(): EnvironmentInfo {
  const uaData = (navigator as Navigator & {
    userAgentData?: { brands?: { brand: string; version: string }[]; platform?: string; mobile?: boolean };
  }).userAgentData;
  return {
    userAgent: navigator.userAgent,
    userAgentBrands: uaData?.brands ? uaData.brands.map((b) => `${b.brand} ${b.version}`) : null,
    platform: uaData?.platform ?? null,
    mobile: uaData?.mobile ?? null,
    hardwareConcurrency: Number.isFinite(navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : null,
    devicePixelRatio: window.devicePixelRatio,
  };
}

export function initRequestFor(
  urls: AssetUrls,
  workerKind: WorkerKind,
  wasmLoader: WasmLoaderKind,
  delegate: SpikeDelegate,
) {
  const absolute = (path: string): string => new URL(path, window.location.href).href;
  return {
    visionLibraryUrl: absolute(workerKind === "module" ? urls.visionEsm : urls.visionIife),
    wasmLoaderUrl: absolute(urls.wasm[wasmLoader].loader),
    wasmBinaryUrl: absolute(urls.wasm[wasmLoader].binary),
    handModelUrl: absolute(urls.handModel),
    delegate,
    numHands: TRACKING.NUM_HANDS,
    minHandDetectionConfidence: TRACKING.MIN_HAND_DETECTION_CONFIDENCE,
    minHandPresenceConfidence: TRACKING.MIN_HAND_PRESENCE_CONFIDENCE,
    minTrackingConfidence: TRACKING.MIN_TRACKING_CONFIDENCE,
  };
}

/** Starts a worker and initializes it; the caller owns `client` and must dispose it. */
export async function startInitializedWorker(
  urls: AssetUrls,
  workerKind: WorkerKind,
  wasmLoader: WasmLoaderKind,
  delegate: SpikeDelegate,
): Promise<{ client: SpikeWorkerClient; outcome: InitOutcome }> {
  const client = startSpikeWorkerClient(workerKind);
  const outcome = await client.init(initRequestFor(urls, workerKind, wasmLoader, delegate));
  return { client, outcome };
}

type Inference =
  | { readonly kind: "main"; readonly task: HandLandmarkerTask }
  | { readonly kind: "worker"; readonly client: SpikeWorkerClient };

export interface MeasurementRun {
  readonly done: Promise<MeasurementReport>;
  cancel(): void;
}

/**
 * Runs one measurement. `video` must already play the camera stream; `canvas`
 * receives the drawn frames. All resources created here (landmarker, worker,
 * animation frame, visibility listener) are released before `done` resolves.
 */
export function runMeasurement(
  config: RunConfig,
  urls: AssetUrls,
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  durationMs: number,
): MeasurementRun {
  let cancelled = false;
  let wake: (() => void) | null = null;
  const cancel = (): void => {
    cancelled = true;
    wake?.();
  };

  const done = (async (): Promise<MeasurementReport> => {
    const errors: string[] = [];
    let invalidReason: string | null = null;
    let load: MeasurementReport["load"] = null;
    let inference: Inference | null = null;

    const inferenceMs = createSampleCollector();
    const roundTripMs = createSampleCollector();
    const blockingMs = createSampleCollector();
    const frameIntervalMs = createSampleCollector();
    let processed = 0;
    let measuredDurationMs: number | null = null;
    let rafId: number | null = null;

    const onVisibility = (): void => {
      if (document.hidden && invalidReason === null) {
        invalidReason = "tab was hidden during the run (background throttling)";
        cancel();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    try {
      // Load phase.
      if (config.mode === "main-thread") {
        const vision = createMediaPipeVision();
        const createStart = performance.now();
        const fileset = await vision.loadFileset(MODEL_ASSETS.WASM_BASE_PATH);
        const task = await vision.createHandLandmarker(fileset, {
          baseOptions: { modelAssetPath: urls.handModel, delegate: config.delegate },
          runningMode: "VIDEO",
          numHands: TRACKING.NUM_HANDS,
          minHandDetectionConfidence: TRACKING.MIN_HAND_DETECTION_CONFIDENCE,
          minHandPresenceConfidence: TRACKING.MIN_HAND_PRESENCE_CONFIDENCE,
          minTrackingConfidence: TRACKING.MIN_TRACKING_CONFIDENCE,
        });
        inference = { kind: "main", task };
        load = { libraryLoadMs: null, landmarkerCreateMs: performance.now() - createStart };
      } else {
        const { client, outcome } = await startInitializedWorker(urls, config.workerKind, config.wasmLoader, config.delegate);
        inference = { kind: "worker", client };
        if (outcome.status !== "ready") {
          throw new Error(
            outcome.status === "unsupported" ? `unsupported: ${outcome.reason}` : `${outcome.stage}: ${outcome.message}`,
          );
        }
        load = { libraryLoadMs: outcome.libraryLoadMs, landmarkerCreateMs: outcome.landmarkerCreateMs };
      }
      if (cancelled) throw new Error(invalidReason ?? "cancelled");

      // Measure phase.
      const context = canvas.getContext("2d");
      if (!context) throw new Error("2D canvas context unavailable");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;

      const active = inference;
      await new Promise<void>((resolve) => {
        let start: number | null = null;
        let previous: number | null = null;
        let lastTimestamp = 0;
        let inFlight = false;
        let finished = false;
        const finish = (): void => {
          if (finished) return;
          finished = true;
          if (rafId !== null) cancelAnimationFrame(rafId);
          rafId = null;
          if (start !== null) measuredDurationMs = performance.now() - start;
          resolve();
        };
        wake = finish;
        if (cancelled) {
          finish();
          return;
        }

        const nextTimestamp = (now: number): number => {
          lastTimestamp = Math.max(lastTimestamp + 1, Math.round(now));
          return lastTimestamp;
        };

        const tick = (now: number): void => {
          if (finished) return;
          if (start === null) start = now;
          if (previous !== null) frameIntervalMs.add(now - previous);
          previous = now;
          context.drawImage(video, 0, 0, canvas.width, canvas.height);

          if (!inFlight && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
            if (active.kind === "main") {
              try {
                const t0 = performance.now();
                active.task.detectForVideo(video, nextTimestamp(now));
                const elapsed = performance.now() - t0;
                inferenceMs.add(elapsed);
                blockingMs.add(elapsed);
                processed++;
              } catch (error) {
                errors.push(`inference: ${String(error)}`);
                finish();
                return;
              }
            } else {
              inFlight = true;
              const t0 = performance.now();
              const timestamp = nextTimestamp(now);
              createImageBitmap(video)
                .then((bitmap) => {
                  const sent = active.client.detect(bitmap, timestamp);
                  blockingMs.add(performance.now() - t0);
                  return sent;
                })
                .then((result) => {
                  if (finished) return; // Arrived after the measured window.
                  inferenceMs.add(result.inferenceMs);
                  roundTripMs.add(performance.now() - t0);
                  processed++;
                  inFlight = false;
                })
                .catch((error: unknown) => {
                  if (!finished) errors.push(`worker frame: ${String(error)}`);
                  finish();
                });
            }
          }

          if (now - start >= durationMs) {
            finish();
            return;
          }
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      });
    } catch (error) {
      errors.push(String(error instanceof Error ? error.message : error));
    } finally {
      wake = null;
      if (rafId !== null) cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibility);
      const toRelease: Inference | null = inference;
      if (toRelease?.kind === "main") toRelease.task.close();
      if (toRelease?.kind === "worker") await toRelease.client.dispose();
    }

    const frameStats = frameIntervalMs.summarize();
    if (invalidReason === null) {
      if (errors.length > 0) invalidReason = "run ended with an error";
      else if (cancelled) invalidReason = "cancelled";
      else if (processed === 0 || frameStats === null) invalidReason = "no samples recorded";
    }
    const seconds = measuredDurationMs !== null && measuredDurationMs > 0 ? measuredDurationMs / 1000 : null;

    return {
      harness: "worker-compat-spike",
      harnessVersion: 1,
      recordedAt: new Date().toISOString(),
      environment: readEnvironment(),
      config,
      valid: invalidReason === null,
      invalidReason,
      requestedDurationMs: durationMs,
      measuredDurationMs,
      videoSize: video.videoWidth > 0 ? { width: video.videoWidth, height: video.videoHeight } : null,
      load,
      inferenceMs: inferenceMs.summarize(),
      roundTripMs: roundTripMs.summarize(),
      mainThreadBlockingMs: blockingMs.summarize(),
      frameIntervalMs: frameStats,
      renderFps: frameStats && frameStats.mean > 0 ? 1000 / frameStats.mean : null,
      inferencesPerSecond: seconds !== null ? processed / seconds : null,
      errors,
    };
  })();

  return { done, cancel };
}
