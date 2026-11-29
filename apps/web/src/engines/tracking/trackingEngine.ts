import type { FaceLandmarkerOptions, HandLandmarkerOptions } from "@mediapipe/tasks-vision";
import { createRequestTokenSource, withRequestToken } from "../shared/request-token";
import { MODEL_ASSETS, SMOOTHING, TRACKING } from "./constants";
import {
  createHandIdentityState,
  resolveHandIdentities,
  type HandIdentityState,
  type RawHandsInput,
  type TrackedHandId,
} from "./handIdentity";
import { CHANNELS, createFaceFilter, HandFilterRegistry, type LandmarkLike } from "./landmarkFilter";
import {
  createMediaPipeVision,
  type FaceLandmarkerTask,
  type HandLandmarkerTask,
  type MediaPipeVision,
  type WasmFileset,
} from "./mediapipeVision";
import type { HandednessLabel, LatestFace, LatestHands } from "./types";

export type {
  FaceLandmarks,
  HandednessLabel,
  LatestFace,
  LatestHands,
  NormalizedPoint,
  TrackedHandId,
  TrackedHandObservation,
} from "./types";

/**
 * Outcome of one `processFrame` call. Only `"ran"` means `detectForVideo` was
 * called and the latest result for that model was replaced.
 * - `"not-loaded"`: no task instance is registered for the model.
 * - `"paused"`: the engine is paused.
 * - `"disposed"`: the engine is disposed.
 * - `"busy"`: inference for the model is already in progress; the frame is dropped, not queued (Requirement 4.6).
 * - `"stale-timestamp"`: `timestampMs` is not finite or not greater than the last one passed to this task instance.
 */
export type ProcessFrameStatus = "ran" | "not-loaded" | "paused" | "disposed" | "busy" | "stale-timestamp";

export type TrackingModel = "face" | "hand";

/**
 * Delegate a loaded model was created with. `"unknown"` means the model is not
 * loaded. `"gpu"` means creation with the GPU delegate succeeded; MediaPipe
 * exposes no API to confirm what it does internally after that.
 */
export type Delegate = "gpu" | "cpu" | "unknown";

type RequestedDelegate = "GPU" | "CPU";

export interface ModelLoadFailure {
  readonly model: TrackingModel;
  /** Error from the last attempt (CPU retry, or WASM fileset load). */
  readonly cause: unknown;
}

/**
 * Thrown by `setActiveModels` when a current (non-stale) load fails on both
 * the GPU and the CPU delegate. Names every failed model so the Playground can
 * show a model-load error and a retry control (Requirement 4.9). Models that
 * loaded in the same call stay registered.
 */
export class ModelLoadError extends Error {
  readonly failures: readonly ModelLoadFailure[];

  constructor(failures: readonly ModelLoadFailure[]) {
    super(`Failed to load tracking model(s): ${failures.map((f) => f.model).join(", ")}`);
    this.name = "ModelLoadError";
    this.failures = failures;
  }

  get models(): TrackingModel[] {
    return this.failures.map((f) => f.model);
  }
}

export interface ModelAssetPaths {
  readonly wasmBasePath: string;
  readonly handModelPath: string;
  readonly faceModelPath: string;
}

export interface TrackingEngineOptions {
  /** MediaPipe access. Defaults to the real `@mediapipe/tasks-vision`. */
  readonly vision?: MediaPipeVision;
  /** Same-origin asset paths. Defaults to `MODEL_ASSETS`. */
  readonly assets?: ModelAssetPaths;
}

export interface TrackingEngine {
  /**
   * Loads the models the Active_Effect needs and releases the rest
   * (Requirements 4.2, 4.3). Each call supersedes earlier calls: a task
   * instance from a superseded call is closed when it resolves and never
   * registered (4.13), and a superseded rejection resolves silently (4.14).
   * Already loaded models that are still required are kept, not reloaded.
   * Rejects with `ModelLoadError` only for failures of the current call.
   * Call again with the same models to retry.
   */
  setActiveModels(models: readonly TrackingModel[]): Promise<void>;
  getDelegate(model: TrackingModel): Delegate;
  /** Models with a registered task instance, in `"face"`, `"hand"` order. */
  getLoadedModels(): TrackingModel[];
  /**
   * Makes every in-flight load stale without releasing loaded models, for a
   * camera stop while models are loading (Requirement 4.13). Releasing the
   * loaded models is a separate `setActiveModels([])` call; the Playground
   * makes it on camera stop (Requirement 15.3).
   */
  cancelPendingLoads(): void;
  /**
   * Runs the synchronous `detectForVideo` of one model on the main thread
   * (Requirement 4.4), then resolves hand identities, smooths, and publishes
   * into reused objects (Requirement 4.7). Cadence, per-tick budget and the
   * monotonic timestamp bump belong to the orchestrator; this method does not
   * decide whether a model is due. As a defensive guard it skips (does not
   * throw on) a timestamp that is not strictly greater than the last one this
   * task instance received, because MediaPipe rejects non-increasing
   * timestamps. Errors thrown by `detectForVideo` propagate to the caller;
   * the previous published result is kept.
   */
  processFrame(model: TrackingModel, videoFrame: HTMLVideoElement, timestampMs: number): ProcessFrameStatus;
  /**
   * Latest smoothed hands and when they were produced. Does not run inference.
   * The returned object and everything in it are reused; valid until the next
   * hand `processFrame`, `pause`, hand model release or `dispose`.
   */
  getLatestHands(): LatestHands;
  /** Latest smoothed face and when it was produced. Reused like `getLatestHands`. */
  getLatestFace(): LatestFace;
  /**
   * Returns the hand ids that stopped being tracked since the previous call,
   * ascending per event, each reported once. Sources: loss-grace expiry in a
   * hand run, `pause`, and hand model release. Returns a shared empty array
   * when there are none.
   *
   * Not a `handLost` dispatch source: the orchestrator dispatches `handLost`
   * only from the Gesture_Engine's `hand-lost` events (see gestureEngine.ts,
   * "Single `handLost` source"). The orchestrator drains this queue every
   * tick only to keep it bounded; it is available for diagnostics.
   */
  drainExpiredHandIds(): readonly TrackedHandId[];
  /**
   * Stops inference and keeps task instances loaded. Discards hand identities,
   * smoothing history and published results, since nothing is observed while
   * paused; currently tracked hand ids are reported by `drainExpiredHandIds`.
   */
  pause(): void;
  /**
   * Allows inference again. Cadence timers live in the orchestrator, which
   * marks models due on resume; the next `processFrame` starts from fresh
   * smoothing and identity state.
   */
  resume(): void;
  /**
   * Closes every loaded task instance, makes in-flight loads stale, clears
   * identity, smoothing and published state, and turns `processFrame` into a
   * no-op. The engine owns no frame callbacks; the orchestrator owns the loop.
   */
  dispose(): void;
}

interface TaskByModel {
  hand: HandLandmarkerTask;
  face: FaceLandmarkerTask;
}

interface LoadedModel<T> {
  readonly task: T;
  readonly delegate: "gpu" | "cpu";
}

type Registry = { [M in TrackingModel]: LoadedModel<TaskByModel[M]> | null };

const MODELS: readonly TrackingModel[] = ["face", "hand"];

function closeQuietly(task: { close(): void }): void {
  try {
    task.close();
  } catch {
    // A failing close must not block releasing other resources.
  }
}

// Mutable internal shapes behind the readonly published types.
interface MutablePoint {
  x: number;
  y: number;
  z: number;
}

interface HandSlot {
  handId: TrackedHandId;
  readonly landmarks: MutablePoint[];
  readonly smoothed: MutablePoint[];
  readonly handedness: { categoryName: HandednessLabel; score: number };
  lastSeenAt: number;
}

interface MutableFace {
  readonly points: MutablePoint[];
  timestamp: number;
}

const EMPTY_HAND_IDS: readonly TrackedHandId[] = Object.freeze([]);

function createPoints(count: number): MutablePoint[] {
  return Array.from({ length: count }, () => ({ x: 0, y: 0, z: 0 }));
}

function createHandSlot(): HandSlot {
  return {
    handId: 0,
    landmarks: createPoints(SMOOTHING.HAND_POINT_COUNT),
    smoothed: createPoints(SMOOTHING.HAND_POINT_COUNT),
    handedness: { categoryName: "Left", score: 0 },
    lastSeenAt: 0,
  };
}

/** Copies an interleaved x,y,z filter buffer into reused point objects. */
function copyFromBuffer(buffer: Float32Array, into: MutablePoint[]): void {
  for (let i = 0; i < into.length; i++) {
    const p = into[i]!;
    const o = i * CHANNELS;
    p.x = buffer[o]!;
    p.y = buffer[o + 1]!;
    p.z = buffer[o + 2]!;
  }
}

/** Copies raw MediaPipe landmarks into reused point objects; `z` defaults to 0. */
function copyFromLandmarks(points: ArrayLike<LandmarkLike>, into: MutablePoint[]): void {
  for (let i = 0; i < into.length; i++) {
    const src = points[i]!;
    const p = into[i]!;
    p.x = src.x;
    p.y = src.y;
    p.z = src.z ?? 0;
  }
}

function toHandednessLabel(name: string | undefined): HandednessLabel | null {
  return name === "Left" || name === "Right" ? name : null;
}

export function createTrackingEngine(options: TrackingEngineOptions = {}): TrackingEngine {
  const vision = options.vision ?? createMediaPipeVision();
  const assets: ModelAssetPaths = options.assets ?? {
    wasmBasePath: MODEL_ASSETS.WASM_BASE_PATH,
    handModelPath: MODEL_ASSETS.HAND_LANDMARKER_PATH,
    faceModelPath: MODEL_ASSETS.FACE_LANDMARKER_PATH,
  };
  const tokens = createRequestTokenSource();
  const registry: Registry = { face: null, hand: null };
  let filesetPromise: Promise<WasmFileset> | null = null;
  let disposed = false;
  let paused = false;

  // Per-model inference state. All loop data lives here, outside Svelte (Requirement 4.12).
  const inFlight: Record<TrackingModel, boolean> = { face: false, hand: false };
  /** Last timestamp passed to the current task instance of each model. */
  const lastTimestamp: Record<TrackingModel, number> = {
    face: Number.NEGATIVE_INFINITY,
    hand: Number.NEGATIVE_INFINITY,
  };

  // Hand state. Slots and arrays are allocated once and reused (Requirement 4.7).
  let identity: HandIdentityState = createHandIdentityState();
  const handFilters = new HandFilterRegistry();
  const handSlots: HandSlot[] = [];
  for (let i = 0; i < TRACKING.NUM_HANDS; i++) handSlots.push(createHandSlot());
  const publishedHands: HandSlot[] = [];
  const latestHands: { hands: LatestHands["hands"]; producedAt: number } = {
    hands: publishedHands,
    producedAt: Number.NEGATIVE_INFINITY,
  };
  let pendingExpired: TrackedHandId[] = [];

  // Face state.
  const faceFilter = createFaceFilter();
  const faceSlot: MutableFace = { points: createPoints(SMOOTHING.FACE_POINT_COUNT), timestamp: 0 };
  const latestFace: { face: LatestFace["face"]; producedAt: number } = {
    face: null,
    producedAt: Number.NEGATIVE_INFINITY,
  };

  function queueExpired(ids: readonly TrackedHandId[]): void {
    for (const id of ids) pendingExpired.push(id);
  }

  /**
   * Forgets every tracked hand. Ids are never reused, so `nextId` is kept.
   * `report` queues the dropped ids for `drainExpiredHandIds`.
   */
  function resetHandTracking(report: boolean): void {
    if (report) for (const hand of identity.hands) pendingExpired.push(hand.id);
    identity = { nextId: identity.nextId, hands: [] };
    handFilters.clear();
    publishedHands.length = 0;
    latestHands.producedAt = Number.NEGATIVE_INFINITY;
  }

  function resetFaceTracking(): void {
    faceFilter.reset();
    latestFace.face = null;
    latestFace.producedAt = Number.NEGATIVE_INFINITY;
  }

  /** Sorts published hands by ascending id; n <= NUM_HANDS, so insertion sort without allocation. */
  function sortPublishedHands(): void {
    for (let i = 1; i < publishedHands.length; i++) {
      const item = publishedHands[i]!;
      let j = i - 1;
      while (j >= 0 && publishedHands[j]!.handId > item.handId) {
        publishedHands[j + 1] = publishedHands[j]!;
        j--;
      }
      publishedHands[j + 1] = item;
    }
  }

  function publishHands(input: RawHandsInput, timestampMs: number): void {
    const result = resolveHandIdentities(identity, input, timestampMs);
    identity = result.state;
    handFilters.sync(result);
    queueExpired(result.expiredIds);

    publishedHands.length = 0;
    for (let i = 0; i < result.assignedIds.length; i++) {
      const id = result.assignedIds[i];
      if (id === null || id === undefined) continue;
      const raw = input.landmarks[i];
      const top = input.handedness[i]?.[0];
      const label = toHandednessLabel(top?.categoryName);
      const filter = handFilters.get(id);
      if (!raw || !label || !filter) continue;
      const smoothed = filter.apply(raw, timestampMs);
      // Malformed sample (wrong point count, non-finite value): not published.
      if (!smoothed) continue;

      let slot = handSlots[publishedHands.length];
      if (!slot) {
        // Only if MediaPipe returns more hands than configured; grows once.
        slot = createHandSlot();
        handSlots.push(slot);
      }
      slot.handId = id;
      copyFromLandmarks(raw, slot.landmarks);
      copyFromBuffer(smoothed, slot.smoothed);
      slot.handedness.categoryName = label;
      slot.handedness.score = top && Number.isFinite(top.score) ? top.score : 0;
      slot.lastSeenAt = timestampMs;
      publishedHands.push(slot);
    }
    sortPublishedHands();
    latestHands.producedAt = timestampMs;
  }

  function publishFace(faces: ReadonlyArray<ArrayLike<LandmarkLike>>, timestampMs: number): void {
    const raw = faces[0];
    const smoothed = raw ? faceFilter.apply(raw, timestampMs) : null;
    if (smoothed) {
      copyFromBuffer(smoothed, faceSlot.points);
      faceSlot.timestamp = timestampMs;
      latestFace.face = faceSlot;
    } else {
      latestFace.face = null;
    }
    latestFace.producedAt = timestampMs;
  }

  /** Clears per-instance inference state when a model's task instance goes away. */
  function resetModelState(model: TrackingModel): void {
    lastTimestamp[model] = Number.NEGATIVE_INFINITY;
    if (model === "hand") resetHandTracking(true);
    else resetFaceTracking();
  }

  const handOptions = (delegate: RequestedDelegate): HandLandmarkerOptions => ({
    baseOptions: { modelAssetPath: assets.handModelPath, delegate },
    runningMode: "VIDEO",
    numHands: TRACKING.NUM_HANDS,
    minHandDetectionConfidence: TRACKING.MIN_HAND_DETECTION_CONFIDENCE,
    minHandPresenceConfidence: TRACKING.MIN_HAND_PRESENCE_CONFIDENCE,
    minTrackingConfidence: TRACKING.MIN_TRACKING_CONFIDENCE,
  });

  const faceOptions = (delegate: RequestedDelegate): FaceLandmarkerOptions => ({
    baseOptions: { modelAssetPath: assets.faceModelPath, delegate },
    runningMode: "VIDEO",
    numFaces: TRACKING.NUM_FACES,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });

  /** WASM fileset shared by both models. A failed load is not cached. */
  function loadFileset(): Promise<WasmFileset> {
    if (!filesetPromise) {
      filesetPromise = vision.loadFileset(assets.wasmBasePath).catch((error: unknown) => {
        filesetPromise = null;
        throw error;
      });
    }
    return filesetPromise;
  }

  /** GPU delegate first, then exactly one CPU retry (Requirement 4.10). */
  async function createWithFallback<T>(
    token: number,
    create: (fileset: WasmFileset, delegate: RequestedDelegate) => Promise<T>,
  ): Promise<LoadedModel<T>> {
    const fileset = await loadFileset();
    // A WASM load that resolves for a superseded request creates no task
    // instance (Requirement 4.13); the stale rejection is discarded by
    // `withRequestToken` (4.14).
    if (!tokens.isCurrent(token)) throw new Error("stale tracking model request");
    try {
      return { task: await create(fileset, "GPU"), delegate: "gpu" };
    } catch (gpuError: unknown) {
      // A superseded request does not start a CPU attempt.
      if (!tokens.isCurrent(token)) throw gpuError;
    }
    return { task: await create(fileset, "CPU"), delegate: "cpu" };
  }

  async function loadModel<M extends TrackingModel>(
    model: M,
    create: (fileset: WasmFileset, delegate: RequestedDelegate) => Promise<TaskByModel[M]>,
  ): Promise<void> {
    const token = tokens.current();
    const result = await withRequestToken(
      tokens,
      () => createWithFallback(token, create),
      (stale) => closeQuietly(stale.task),
    );
    if (result.status === "stale") return;
    if (registry[model]) {
      // Defensive: never replace or leak an already registered instance.
      closeQuietly(result.value.task);
      return;
    }
    // TS cannot relate a generic key to a concrete mapped type; M ties the value to its slot.
    registry[model] = result.value as Registry[M];
  }

  function release(model: TrackingModel): void {
    const loaded = registry[model];
    if (!loaded) return;
    registry[model] = null;
    closeQuietly(loaded.task);
    resetModelState(model);
  }

  return {
    async setActiveModels(models) {
      if (disposed) return;
      const required = new Set(models);
      const token = tokens.invalidate();
      for (const model of MODELS) {
        if (!required.has(model)) release(model);
      }

      const missing = MODELS.filter((model) => required.has(model) && !registry[model]);
      const results = await Promise.allSettled(
        missing.map((model) =>
          model === "hand"
            ? loadModel("hand", (fileset, delegate) => vision.createHandLandmarker(fileset, handOptions(delegate)))
            : loadModel("face", (fileset, delegate) => vision.createFaceLandmarker(fileset, faceOptions(delegate))),
        ),
      );

      // A newer call, dispose or camera stop superseded this one: no error.
      if (!tokens.isCurrent(token)) return;

      const failures: ModelLoadFailure[] = [];
      results.forEach((outcome, index) => {
        const model = missing[index];
        if (outcome.status === "rejected" && model) failures.push({ model, cause: outcome.reason });
      });
      if (failures.length > 0) throw new ModelLoadError(failures);
    },

    getDelegate(model) {
      return registry[model]?.delegate ?? "unknown";
    },

    getLoadedModels() {
      return MODELS.filter((model) => registry[model] !== null);
    },

    cancelPendingLoads() {
      tokens.invalidate();
    },

    processFrame(model, videoFrame, timestampMs) {
      if (disposed) return "disposed";
      if (paused) return "paused";
      const loaded = registry[model];
      if (!loaded) return "not-loaded";
      // Drop, never queue, a frame arriving while this model is busy (Requirement 4.6).
      if (inFlight[model]) return "busy";
      if (!Number.isFinite(timestampMs) || timestampMs <= lastTimestamp[model]) return "stale-timestamp";

      inFlight[model] = true;
      lastTimestamp[model] = timestampMs;
      try {
        // detectForVideo is synchronous; it blocks until results are available.
        if (model === "hand") {
          const task = loaded.task as HandLandmarkerTask;
          const result = task.detectForVideo(videoFrame, timestampMs);
          // Skip publishing if a release, pause or dispose happened during the call.
          if (registry.hand?.task === task && !paused && !disposed) publishHands(result, timestampMs);
        } else {
          const task = loaded.task as FaceLandmarkerTask;
          const result = task.detectForVideo(videoFrame, timestampMs);
          if (registry.face?.task === task && !paused && !disposed) publishFace(result.faceLandmarks, timestampMs);
        }
      } finally {
        inFlight[model] = false;
      }
      return "ran";
    },

    getLatestHands() {
      return latestHands;
    },

    getLatestFace() {
      return latestFace;
    },

    drainExpiredHandIds() {
      if (pendingExpired.length === 0) return EMPTY_HAND_IDS;
      const drained = pendingExpired;
      pendingExpired = [];
      return drained;
    },

    pause() {
      if (disposed || paused) return;
      paused = true;
      resetHandTracking(true);
      resetFaceTracking();
    },

    resume() {
      if (disposed) return;
      paused = false;
    },

    dispose() {
      disposed = true;
      tokens.invalidate();
      for (const model of MODELS) release(model);
      resetHandTracking(false);
      resetFaceTracking();
      pendingExpired = [];
    },
  };
}
