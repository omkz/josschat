import type { FaceLandmarkerOptions, HandLandmarkerOptions } from "@mediapipe/tasks-vision";
import { describe, expect, it } from "vitest";
import type { MediaPipeVision, WasmFileset } from "./mediapipeVision";
import { createTrackingEngine, ModelLoadError, type TrackingModel } from "./trackingEngine";

// Everything below is a MOCK of `@mediapipe/tasks-vision`. These tests check
// the Tracking_Engine's loading logic, not real MediaPipe behavior.

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** MOCK task instance, assignable to both HandLandmarkerTask and FaceLandmarkerTask. */
interface MockTask {
  readonly model: TrackingModel;
  readonly delegate: string | undefined;
  closed: number;
  /** Timestamps passed to detectForVideo. */
  readonly detectCalls: number[];
  /** MOCK result producer; loading tests leave it unset. */
  onDetect: ((timestampMs: number) => unknown) | null;
  detectForVideo(video: HTMLVideoElement, timestampMs: number): never;
  close(): void;
}

function mockTask(model: TrackingModel, delegate: string | undefined): MockTask {
  return {
    model,
    delegate,
    closed: 0,
    detectCalls: [],
    onDetect: null,
    detectForVideo(_video, timestampMs) {
      this.detectCalls.push(timestampMs);
      if (!this.onDetect) throw new Error("mock detectForVideo not configured");
      return this.onDetect(timestampMs) as never;
    },
    close() {
      this.closed += 1;
    },
  };
}

interface CreateCall {
  model: TrackingModel;
  options: HandLandmarkerOptions | FaceLandmarkerOptions;
  result: Deferred<MockTask>;
}

/** MOCK MediaPipe: every create call stays pending until the test settles it. */
function mockVision() {
  const creates: CreateCall[] = [];
  const settled = new WeakSet<CreateCall>();
  const filesetCalls: string[] = [];
  let filesetResult: () => Promise<WasmFileset> = () =>
    Promise.resolve({ wasmLoaderPath: "/models/wasm/x.js", wasmBinaryPath: "/models/wasm/x.wasm" });
  const record = (model: TrackingModel, options: CreateCall["options"]) => {
    const result = deferred<MockTask>();
    creates.push({ model, options, result });
    return result.promise;
  };
  const vision: MediaPipeVision = {
    loadFileset(path) {
      filesetCalls.push(path);
      return filesetResult();
    },
    createHandLandmarker: (_fileset, options) => record("hand", options),
    createFaceLandmarker: (_fileset, options) => record("face", options),
  };
  return {
    vision,
    creates,
    filesetCalls,
    setFileset(fn: () => Promise<WasmFileset>) {
      filesetResult = fn;
    },
    /** Resolves the oldest pending create for `model` with a mock task. */
    succeed(model: TrackingModel): MockTask {
      const call = pending(model);
      const task = mockTask(model, call.options.baseOptions?.delegate);
      call.result.resolve(task);
      return task;
    },
    fail(model: TrackingModel, error: unknown = new Error(`${model} failed`)): void {
      pending(model).result.reject(error);
    },
  };

  function pending(model: TrackingModel): CreateCall {
    const call = creates.find((c) => c.model === model && !settled.has(c));
    if (!call) throw new Error(`no pending ${model} create`);
    settled.add(call);
    return call;
  }
}

describe("TrackingEngine model loading", () => {
  it("loads only the requested models from same-origin /models/ paths with the GPU delegate", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const loading = engine.setActiveModels(["hand"]);
    await flush();
    expect(mock.filesetCalls).toEqual(["/models/wasm"]);
    expect(mock.creates.map((c) => c.model)).toEqual(["hand"]);
    const options = mock.creates[0]?.options as HandLandmarkerOptions;
    expect(options.baseOptions).toEqual({ modelAssetPath: "/models/hand_landmarker.task", delegate: "GPU" });
    expect(options.runningMode).toBe("VIDEO");
    expect(options.numHands).toBe(2);

    mock.succeed("hand");
    await loading;
    expect(engine.getLoadedModels()).toEqual(["hand"]);
    expect(engine.getDelegate("hand")).toBe("gpu");
    expect(engine.getDelegate("face")).toBe("unknown");
  });

  it("retries once with the CPU delegate when GPU creation fails", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const loading = engine.setActiveModels(["face"]);
    await flush();
    mock.fail("face");
    await flush();
    expect(mock.creates.map((c) => c.options.baseOptions?.delegate)).toEqual(["GPU", "CPU"]);
    mock.succeed("face");
    await loading;
    expect(engine.getDelegate("face")).toBe("cpu");
  });

  it("rejects with a ModelLoadError naming the model when GPU and CPU both fail, and a retry can succeed", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const loading = engine.setActiveModels(["hand"]);
    await flush();
    mock.fail("hand");
    await flush();
    mock.fail("hand");
    const error = await loading.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelLoadError);
    expect((error as ModelLoadError).models).toEqual(["hand"]);
    expect(mock.creates).toHaveLength(2); // exactly one CPU retry
    expect(engine.getLoadedModels()).toEqual([]);

    const retry = engine.setActiveModels(["hand"]);
    await flush();
    mock.succeed("hand");
    await retry;
    expect(engine.getLoadedModels()).toEqual(["hand"]);
  });

  it("does not cache a failed WASM fileset load", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    mock.setFileset(() => Promise.reject(new Error("wasm 404")));

    await expect(engine.setActiveModels(["hand"])).rejects.toBeInstanceOf(ModelLoadError);
    mock.setFileset(() => Promise.resolve({ wasmLoaderPath: "a", wasmBinaryPath: "b" }));
    const retry = engine.setActiveModels(["hand"]);
    await flush();
    mock.succeed("hand");
    await retry;
    expect(mock.filesetCalls).toHaveLength(2);
    expect(engine.getLoadedModels()).toEqual(["hand"]);
  });

  it("keeps a still-required model and releases models the new effect does not need", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const ghost = engine.setActiveModels(["face", "hand"]);
    await flush();
    const face = mock.succeed("face");
    const hand = mock.succeed("hand");
    await ghost;

    await engine.setActiveModels(["hand"]);
    expect(face.closed).toBe(1);
    expect(hand.closed).toBe(0);
    expect(mock.creates).toHaveLength(2); // hand not reloaded
    expect(engine.getLoadedModels()).toEqual(["hand"]);
  });

  it("closes and never registers a task that resolves after an effect change", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const first = engine.setActiveModels(["face"]);
    await flush();
    const second = engine.setActiveModels(["hand"]);
    await flush();
    const staleFace = mock.succeed("face");
    await first;
    expect(staleFace.closed).toBe(1);
    expect(engine.getLoadedModels()).toEqual([]);

    mock.succeed("hand");
    await second;
    expect(engine.getLoadedModels()).toEqual(["hand"]);
  });

  it("closes a task resolving after dispose and does not load after dispose", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const loading = engine.setActiveModels(["hand"]);
    await flush();
    engine.dispose();
    const stale = mock.succeed("hand");
    await loading;
    expect(stale.closed).toBe(1);
    expect(engine.getLoadedModels()).toEqual([]);

    await engine.setActiveModels(["hand"]);
    expect(mock.creates).toHaveLength(1);
  });

  it("discards a stale GPU rejection without a CPU retry or a model-load error", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const loading = engine.setActiveModels(["hand"]);
    await flush();
    engine.cancelPendingLoads(); // e.g. camera stopped
    mock.fail("hand");
    await expect(loading).resolves.toBeUndefined();
    expect(mock.creates).toHaveLength(1);
    expect(engine.getLoadedModels()).toEqual([]);
  });

  it("does not report a superseded failure even when one model of the call already failed", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });

    const loading = engine.setActiveModels(["face", "hand"]);
    await flush();
    mock.fail("hand");
    await flush();
    mock.fail("hand"); // CPU retry fails while still current
    await flush();
    engine.cancelPendingLoads();
    const staleFace = mock.succeed("face");
    await expect(loading).resolves.toBeUndefined();
    expect(staleFace.closed).toBe(1);
  });

  it("reports the delegate per model when only one model falls back to CPU", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["face", "hand"]);
    await flush();
    mock.succeed("face");
    mock.fail("hand");
    await flush();
    mock.succeed("hand");
    await loading;
    expect(engine.getDelegate("face")).toBe("gpu");
    expect(engine.getDelegate("hand")).toBe("cpu");
  });

  it("names only the failed model and keeps the model that loaded in the same call", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["face", "hand"]);
    await flush();
    const face = mock.succeed("face");
    mock.fail("hand");
    await flush();
    const cpuError = new Error("hand cpu failed");
    mock.fail("hand", cpuError);
    const error = (await loading.catch((e: unknown) => e)) as ModelLoadError;
    expect(error).toBeInstanceOf(ModelLoadError);
    expect(error.failures).toEqual([{ model: "hand", cause: cpuError }]);
    expect(error.message).toContain("hand");
    expect(engine.getLoadedModels()).toEqual(["face"]);
    expect(face.closed).toBe(0);
    // Retry with the same models loads only the missing one and resolves without error.
    const retry = engine.setActiveModels(["face", "hand"]);
    await flush();
    expect(mock.creates.filter((c) => c.model === "face")).toHaveLength(1);
    mock.succeed("hand");
    await expect(retry).resolves.toBeUndefined();
    expect(engine.getLoadedModels()).toEqual(["face", "hand"]);
  });

  it("closes and never registers a CPU-retry task that resolves after dispose", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["hand"]);
    await flush();
    mock.fail("hand"); // GPU fails while current: CPU retry starts
    await flush();
    expect(mock.creates.map((c) => c.options.baseOptions?.delegate)).toEqual(["GPU", "CPU"]);
    engine.dispose();
    const stale = mock.succeed("hand");
    await expect(loading).resolves.toBeUndefined();
    expect(stale.closed).toBe(1);
    expect(engine.getLoadedModels()).toEqual([]);
    expect(engine.getDelegate("hand")).toBe("unknown");
  });

  it("discards a stale CPU-retry rejection without a model-load error", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["face"]);
    await flush();
    mock.fail("face");
    await flush();
    engine.cancelPendingLoads();
    mock.fail("face");
    await expect(loading).resolves.toBeUndefined();
    expect(mock.creates).toHaveLength(2);
  });

  it("creates no task when the WASM fileset resolves after dispose", async () => {
    const mock = mockVision();
    const fileset = deferred<WasmFileset>();
    mock.setFileset(() => fileset.promise);
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["hand"]);
    await flush();
    engine.dispose();
    fileset.resolve({ wasmLoaderPath: "/models/wasm/x.js", wasmBinaryPath: "/models/wasm/x.wasm" });
    await expect(loading).resolves.toBeUndefined();
    expect(mock.creates).toHaveLength(0);
    expect(engine.getLoadedModels()).toEqual([]);
  });

  it("discards a WASM fileset rejection that arrives after a camera stop", async () => {
    const mock = mockVision();
    const fileset = deferred<WasmFileset>();
    mock.setFileset(() => fileset.promise);
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["face"]);
    await flush();
    engine.cancelPendingLoads();
    fileset.reject(new Error("wasm 404"));
    await expect(loading).resolves.toBeUndefined();
    expect(mock.creates).toHaveLength(0);
  });

  it("closes a task resolving after a camera stop and keeps already loaded models warm", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    const first = engine.setActiveModels(["face"]);
    await flush();
    const face = mock.succeed("face");
    await first;
    const second = engine.setActiveModels(["face", "hand"]);
    await flush();
    engine.cancelPendingLoads();
    const staleHand = mock.succeed("hand");
    await expect(second).resolves.toBeUndefined();
    expect(staleHand.closed).toBe(1);
    expect(face.closed).toBe(0);
    expect(engine.getLoadedModels()).toEqual(["face"]);
  });

  it("dispose during a partial load closes the loaded instance now and the late one on arrival", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["face", "hand"]);
    await flush();
    const face = mock.succeed("face");
    await flush();
    expect(engine.getLoadedModels()).toEqual(["face"]);
    engine.dispose();
    expect(face.closed).toBe(1);
    const lateHand = mock.succeed("hand");
    await loading;
    expect(lateHand.closed).toBe(1);
    expect(engine.getLoadedModels()).toEqual([]);
  });

  it("dispose closes every loaded task instance", async () => {
    const mock = mockVision();
    const engine = createTrackingEngine({ vision: mock.vision });
    const loading = engine.setActiveModels(["face", "hand"]);
    await flush();
    const face = mock.succeed("face");
    const hand = mock.succeed("hand");
    await loading;

    engine.dispose();
    expect([face.closed, hand.closed]).toEqual([1, 1]);
    expect(engine.getDelegate("hand")).toBe("unknown");
  });
});

// MOCK inference fixtures: synthetic landmark sets, not real MediaPipe output.
const VIDEO = {} as HTMLVideoElement;

interface FakeHand {
  x: number;
  y: number;
  label?: string;
}

function points(count: number, x: number, y: number) {
  return Array.from({ length: count }, () => ({ x, y, z: 0 }));
}

function handResult(...hands: FakeHand[]) {
  return {
    landmarks: hands.map((h) => points(21, h.x, h.y)),
    worldLandmarks: [],
    handedness: hands.map((h) => [{ categoryName: h.label ?? "Right", displayName: "", score: 0.9, index: 0 }]),
  };
}

function faceResult(present: boolean) {
  return { faceLandmarks: present ? [points(478, 0.5, 0.4)] : [], faceBlendshapes: [], facialTransformationMatrixes: [] };
}

async function loadedEngine(models: TrackingModel[]) {
  const mock = mockVision();
  const engine = createTrackingEngine({ vision: mock.vision });
  const loading = engine.setActiveModels(models);
  await flush();
  const tasks: Partial<Record<TrackingModel, MockTask>> = {};
  for (const model of models) tasks[model] = mock.succeed(model);
  await loading;
  return { engine, tasks: tasks as Record<TrackingModel, MockTask> };
}

describe("TrackingEngine inference", () => {
  it("is a no-op for a model that is not loaded", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    expect(engine.processFrame("face", VIDEO, 1)).toBe("not-loaded");
    expect(tasks.hand.detectCalls).toEqual([]);
    expect(engine.getLatestFace()).toEqual({ face: null, producedAt: Number.NEGATIVE_INFINITY });
  });

  it("publishes identity-resolved smoothed hands into reused objects", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.7, y: 0.5, label: "Left" }, { x: 0.2, y: 0.5 });

    expect(engine.processFrame("hand", VIDEO, 100)).toBe("ran");
    const first = engine.getLatestHands();
    expect(first.producedAt).toBe(100);
    expect(first.hands.map((h) => h.handId)).toEqual([1, 2]);
    const [left] = first.hands;
    expect(left?.handedness).toEqual({ categoryName: "Left", score: 0.9 });
    expect(left?.lastSeenAt).toBe(100);
    // First filter sample equals the raw input.
    expect(left?.smoothed[0]?.x).toBeCloseTo(0.7);
    expect(left?.landmarks).toHaveLength(21);

    const slotsBefore = [...first.hands];
    tasks.hand.onDetect = () => handResult({ x: 0.21, y: 0.5 }, { x: 0.71, y: 0.5, label: "Left" });
    engine.processFrame("hand", VIDEO, 133);
    const second = engine.getLatestHands();
    expect(second).toBe(first);
    expect(second.hands.map((h) => h.handId)).toEqual([1, 2]);
    expect(slotsBefore).toContain(second.hands[0]);
    expect(slotsBefore).toContain(second.hands[1]);
    expect(second.hands[0]?.landmarks[0]?.x).toBeCloseTo(0.71);
    // Smoothed lags the raw jump.
    expect(second.hands[0]?.smoothed[0]?.x).toBeGreaterThan(0.7);
    expect(second.hands[0]?.smoothed[0]?.x).toBeLessThan(0.71);
  });

  it("drops a frame that arrives while inference for the model is in progress", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    let nested: string | null = null;
    tasks.hand.onDetect = (ts) => {
      if (ts === 10) nested = engine.processFrame("hand", VIDEO, 11);
      return handResult();
    };
    expect(engine.processFrame("hand", VIDEO, 10)).toBe("ran");
    expect(nested).toBe("busy");
    expect(tasks.hand.detectCalls).toEqual([10]);
    // Not queued: a later frame runs normally.
    expect(engine.processFrame("hand", VIDEO, 20)).toBe("ran");
    expect(tasks.hand.detectCalls).toEqual([10, 20]);
  });

  it("skips non-increasing and non-finite timestamps without calling detectForVideo", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult();
    engine.processFrame("hand", VIDEO, 50);
    expect(engine.processFrame("hand", VIDEO, 50)).toBe("stale-timestamp");
    expect(engine.processFrame("hand", VIDEO, 40)).toBe("stale-timestamp");
    expect(engine.processFrame("hand", VIDEO, Number.NaN)).toBe("stale-timestamp");
    expect(tasks.hand.detectCalls).toEqual([50]);
  });

  it("reports an expired hand id once, after the loss grace period of hand-due ticks without it", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    engine.processFrame("hand", VIDEO, 0.5);
    tasks.hand.onDetect = () => handResult();
    engine.processFrame("hand", VIDEO, 100);
    expect(engine.getLatestHands().hands).toEqual([]);
    expect(engine.getLatestHands().producedAt).toBe(100);
    engine.processFrame("hand", VIDEO, 300);
    expect(engine.drainExpiredHandIds()).toEqual([]);
    engine.processFrame("hand", VIDEO, 501); // unmatched since 100, grace 400 ms
    expect(engine.drainExpiredHandIds()).toEqual([1]);
    expect(engine.drainExpiredHandIds()).toEqual([]);
  });

  it("keeps a hand id across frames under small displacement", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    // 0.01 per 33 ms is below the 0.0015/ms displacement cap (0.0495 per 33 ms).
    for (let frame = 0; frame < 10; frame++) {
      tasks.hand.onDetect = () => handResult({ x: 0.3 + frame * 0.01, y: 0.5 });
      expect(engine.processFrame("hand", VIDEO, 1 + frame * 33)).toBe("ran");
      expect(engine.getLatestHands().hands.map((h) => h.handId)).toEqual([1]);
    }
    expect(engine.drainExpiredHandIds()).toEqual([]);
  });

  it("assigns a new id with fresh smoothing to a hand beyond the displacement cap", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.2, y: 0.5 });
    engine.processFrame("hand", VIDEO, 1);
    engine.processFrame("hand", VIDEO, 34);
    // 0.6 in 33 ms exceeds the cap: a different physical hand.
    tasks.hand.onDetect = () => handResult({ x: 0.8, y: 0.5 });
    engine.processFrame("hand", VIDEO, 67);
    const [hand] = engine.getLatestHands().hands;
    expect(hand?.handId).toBe(2);
    // A fresh filter outputs its first sample unchanged; inherited history from id 1 would lag.
    expect(hand?.smoothed[0]?.x).toBeCloseTo(0.8, 6);
    // Id 1 is still within its loss grace period.
    expect(engine.drainExpiredHandIds()).toEqual([]);
  });

  it("expires a lost id once and never reuses it when a hand reappears at the same place", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    engine.processFrame("hand", VIDEO, 1);
    tasks.hand.onDetect = () => handResult();
    engine.processFrame("hand", VIDEO, 50); // unmatched since 50
    engine.processFrame("hand", VIDEO, 450); // 400 ms: not yet longer than grace
    expect(engine.drainExpiredHandIds()).toEqual([]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    engine.processFrame("hand", VIDEO, 451); // 401 ms: id 1 expires in this run
    expect(engine.getLatestHands().hands.map((h) => h.handId)).toEqual([2]);
    expect(engine.drainExpiredHandIds()).toEqual([1]);
    engine.processFrame("hand", VIDEO, 484);
    expect(engine.drainExpiredHandIds()).toEqual([]);
  });

  it("breaks an equal-distance tie by handedness label", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5, label: "Left" });
    engine.processFrame("hand", VIDEO, 1);
    // Both observations are 0.05 away; the Left one keeps id 1 although it is index 1.
    tasks.hand.onDetect = () => handResult({ x: 0.45, y: 0.5, label: "Right" }, { x: 0.55, y: 0.5, label: "Left" });
    engine.processFrame("hand", VIDEO, 101);
    const hands = engine.getLatestHands().hands;
    expect(hands.map((h) => [h.handId, h.handedness.categoryName])).toEqual([
      [1, "Left"],
      [2, "Right"],
    ]);
    expect(hands[0]?.landmarks[0]?.x).toBeCloseTo(0.55);
  });

  it("breaks a full tie by lower observation index and lets the lower tracked id claim first", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    engine.processFrame("hand", VIDEO, 1);
    tasks.hand.onDetect = () => handResult({ x: 0.45, y: 0.5 }, { x: 0.55, y: 0.5 });
    engine.processFrame("hand", VIDEO, 101);
    expect(engine.getLatestHands().hands.map((h) => [h.handId, h.landmarks[0]?.x])).toEqual([
      [1, 0.45],
      [2, 0.55],
    ]);
    // Ids 1 (at 0.45) and 2 (at 0.55) are equidistant from one observation at 0.5: id 1 claims it.
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    engine.processFrame("hand", VIDEO, 201); // 100 ms: cap 0.15 covers the 0.05 distance
    expect(engine.getLatestHands().hands.map((h) => h.handId)).toEqual([1]);
  });

  it("produces the same id sequence when the same landmark sequence is replayed", async () => {
    const sequence: FakeHand[][] = [
      [{ x: 0.3, y: 0.5 }],
      [{ x: 0.31, y: 0.5 }, { x: 0.7, y: 0.5, label: "Left" }],
      [{ x: 0.69, y: 0.5, label: "Left" }, { x: 0.32, y: 0.5 }],
      [{ x: 0.5, y: 0.5 }, { x: 0.5, y: 0.5, label: "Left" }],
      [],
    ];
    const run = async () => {
      const { engine, tasks } = await loadedEngine(["hand"]);
      const ids: number[][] = [];
      sequence.forEach((hands, i) => {
        tasks.hand.onDetect = () => handResult(...hands);
        engine.processFrame("hand", VIDEO, 1 + i * 33);
        ids.push(engine.getLatestHands().hands.map((h) => h.handId));
      });
      return ids;
    };
    const first = await run();
    expect(first.slice(0, 3)).toEqual([[1], [1, 2], [1, 2]]);
    expect(await run()).toEqual(first);
  });

  it("keeps the previous result when detectForVideo throws, and the next frame runs", async () => {
    const { engine, tasks } = await loadedEngine(["hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    engine.processFrame("hand", VIDEO, 10);
    tasks.hand.onDetect = () => {
      throw new Error("mock inference failure");
    };
    expect(() => engine.processFrame("hand", VIDEO, 20)).toThrow("mock inference failure");
    expect(engine.getLatestHands().producedAt).toBe(10);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    expect(engine.processFrame("hand", VIDEO, 30)).toBe("ran");
  });

  it("publishes the smoothed face and null when no face is detected", async () => {
    const { engine, tasks } = await loadedEngine(["face"]);
    tasks.face.onDetect = () => faceResult(true);
    engine.processFrame("face", VIDEO, 10);
    const latest = engine.getLatestFace();
    expect(latest.producedAt).toBe(10);
    expect(latest.face?.points).toHaveLength(478);
    expect(latest.face?.points[0]?.y).toBeCloseTo(0.4);
    expect(latest.face?.timestamp).toBe(10);

    tasks.face.onDetect = () => faceResult(false);
    engine.processFrame("face", VIDEO, 20);
    expect(engine.getLatestFace()).toEqual({ face: null, producedAt: 20 });
  });

  it("pause stops inference, keeps tasks loaded, discards tracked hands; resume runs again", async () => {
    const { engine, tasks } = await loadedEngine(["face", "hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    tasks.face.onDetect = () => faceResult(true);
    engine.processFrame("hand", VIDEO, 10);
    engine.processFrame("face", VIDEO, 11);

    engine.pause();
    expect(engine.processFrame("hand", VIDEO, 20)).toBe("paused");
    expect(tasks.hand.detectCalls).toEqual([10]);
    expect([tasks.face.closed, tasks.hand.closed]).toEqual([0, 0]);
    expect(engine.getLatestHands().hands).toEqual([]);
    expect(engine.getLatestFace().face).toBeNull();
    expect(engine.drainExpiredHandIds()).toEqual([1]);

    engine.resume();
    expect(engine.processFrame("hand", VIDEO, 5000)).toBe("ran");
    // Ids are never reused after a reset.
    expect(engine.getLatestHands().hands.map((h) => h.handId)).toEqual([2]);
  });

  it("releasing the hand model clears hand state and reports tracked ids", async () => {
    const { engine, tasks } = await loadedEngine(["face", "hand"]);
    tasks.hand.onDetect = () => handResult({ x: 0.5, y: 0.5 });
    engine.processFrame("hand", VIDEO, 10);

    await engine.setActiveModels(["face"]);
    expect(tasks.hand.closed).toBe(1);
    expect(engine.getLatestHands()).toEqual({ hands: [], producedAt: Number.NEGATIVE_INFINITY });
    expect(engine.drainExpiredHandIds()).toEqual([1]);
    expect(engine.processFrame("hand", VIDEO, 20)).toBe("not-loaded");
  });

  it("dispose closes every task, clears published state and stops processing", async () => {
    const { engine, tasks } = await loadedEngine(["face", "hand"]);
    tasks.face.onDetect = () => faceResult(true);
    engine.processFrame("face", VIDEO, 10);

    engine.dispose();
    expect([tasks.face.closed, tasks.hand.closed]).toEqual([1, 1]);
    expect(engine.getLatestFace().face).toBeNull();
    expect(engine.processFrame("face", VIDEO, 20)).toBe("disposed");
    expect(tasks.face.detectCalls).toEqual([10]);
    engine.resume();
    expect(engine.processFrame("face", VIDEO, 30)).toBe("disposed");
  });
});
