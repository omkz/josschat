import { describe, expect, it, vi } from "vitest";
import { detectMainThreadFeatures, workerUnsupportedReason, type MainThreadFeatures } from "./featureDetection";
import { MAX_MESSAGE_LENGTH, parseWorkerResponse } from "./protocol";
import { createSampleCollector, nearestRankPercentile } from "./sampleStats";
import { startSpikeWorkerClient, type WorkerLike } from "./workerClient";

describe("sampleStats", () => {
  it("summarizes an empty collector to null instead of a placeholder", () => {
    expect(createSampleCollector(4).summarize()).toBeNull();
  });

  it("computes mean and nearest-rank percentiles", () => {
    const c = createSampleCollector(100);
    for (let i = 1; i <= 20; i++) c.add(i);
    expect(c.summarize()).toEqual({ count: 20, mean: 10.5, p50: 10, p95: 19, min: 1, max: 20 });
  });

  it("keeps only the newest samples once full and ignores non-finite values", () => {
    const c = createSampleCollector(3);
    [1, 2, Number.NaN, 3, Number.POSITIVE_INFINITY, 4].forEach((v) => c.add(v));
    expect(c.summarize()).toMatchObject({ count: 3, min: 2, max: 4 });
  });

  it("rejects percentiles of an empty array", () => {
    expect(() => nearestRankPercentile([], 0.5)).toThrow(RangeError);
  });
});

describe("parseWorkerResponse", () => {
  it("accepts well-formed messages", () => {
    expect(parseWorkerResponse({ type: "result", id: 3, inferenceMs: 4.2, handCount: 1 })).toEqual({
      type: "result",
      id: 3,
      inferenceMs: 4.2,
      handCount: 1,
    });
    expect(parseWorkerResponse({ type: "error", stage: "library", id: null, message: "x" })).toMatchObject({ stage: "library" });
  });

  it("rejects malformed, negative, non-finite or oversized values", () => {
    expect(parseWorkerResponse(null)).toBeNull();
    expect(parseWorkerResponse({ type: "result", id: 1, inferenceMs: -1, handCount: 0 })).toBeNull();
    expect(parseWorkerResponse({ type: "ready", libraryLoadMs: Number.NaN, landmarkerCreateMs: 1 })).toBeNull();
    expect(parseWorkerResponse({ type: "error", stage: "nope", id: null, message: "x" })).toBeNull();
    expect(
      parseWorkerResponse({ type: "error", stage: "library", id: null, message: "x".repeat(MAX_MESSAGE_LENGTH + 1) }),
    ).toBeNull();
    expect(parseWorkerResponse({ type: "features", features: { importScripts: true } })).toBeNull();
    expect(parseWorkerResponse({ type: "landmarks", points: [] })).toBeNull();
  });
});

describe("feature detection", () => {
  it("reports everything unsupported in an empty environment", () => {
    expect(detectMainThreadFeatures({})).toEqual({
      worker: false,
      moduleWorker: false,
      createImageBitmap: false,
      offscreenCanvas: false,
      transferControlToOffscreen: false,
      webgl2: false,
    });
  });

  it("detects module workers only when the constructor reads the type option", () => {
    const url = { createObjectURL: () => "blob:x", revokeObjectURL: vi.fn() };
    class ReadsType {
      constructor(_url: string, options: WorkerOptions) {
        void options.type;
      }
      terminate(): void {}
    }
    class IgnoresType {
      terminate(): void {}
    }
    expect(detectMainThreadFeatures({ Worker: ReadsType, Blob, URL: url }).moduleWorker).toBe(true);
    expect(detectMainThreadFeatures({ Worker: IgnoresType, Blob, URL: url }).moduleWorker).toBe(false);
    expect(url.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it("names the missing prerequisite for a worker kind", () => {
    const all: MainThreadFeatures = {
      worker: true,
      moduleWorker: true,
      createImageBitmap: true,
      offscreenCanvas: true,
      transferControlToOffscreen: true,
      webgl2: true,
    };
    expect(workerUnsupportedReason(all, "module")).toBeNull();
    expect(workerUnsupportedReason({ ...all, moduleWorker: false }, "module")).toMatch(/module workers/);
    expect(workerUnsupportedReason({ ...all, moduleWorker: false }, "classic")).toBeNull();
    expect(workerUnsupportedReason({ ...all, worker: false }, "classic")).toMatch(/Web Workers/);
    expect(workerUnsupportedReason({ ...all, createImageBitmap: false }, "classic")).toMatch(/createImageBitmap/);
  });
});

/** MOCK worker: an EventTarget that records posted messages. Not a real Worker. */
class MockWorker extends EventTarget implements WorkerLike {
  posted: unknown[] = [];
  terminated = false;
  listenerCount = 0;
  postMessage(message: unknown): void {
    this.posted.push(message);
    if ((message as { type?: string }).type === "dispose") {
      queueMicrotask(() => this.reply({ type: "disposed" }));
    }
  }
  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    this.listenerCount++;
    super.addEventListener(type, listener);
  }
  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    this.listenerCount--;
    super.removeEventListener(type, listener);
  }
  terminate(): void {
    this.terminated = true;
  }
  reply(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const INIT = {
  visionLibraryUrl: "http://localhost/v.mjs",
  wasmLoaderUrl: "http://localhost/l.js",
  wasmBinaryUrl: "http://localhost/l.wasm",
  handModelUrl: "http://localhost/h.task",
  delegate: "GPU" as const,
  numHands: 2,
  minHandDetectionConfidence: 0.5,
  minHandPresenceConfidence: 0.5,
  minTrackingConfidence: 0.5,
};
const TIMEOUTS = { initMs: 50, frameMs: 50, disposeMs: 50 };

describe("spike worker client (mock worker)", () => {
  it("resolves init with the reported features and load times", async () => {
    const worker = new MockWorker();
    const client = startSpikeWorkerClient("module", () => worker, TIMEOUTS);
    const pending = client.init(INIT);
    expect(worker.posted[0]).toMatchObject({ type: "init", protocol: 1, workerKind: "module" });
    const features = { importScripts: false, offscreenCanvas: true, webgl2InWorker: true, createImageBitmap: true };
    worker.reply({ type: "features", features });
    worker.reply({ type: "ready", libraryLoadMs: 12, landmarkerCreateMs: 34 });
    await expect(pending).resolves.toEqual({ status: "ready", features, libraryLoadMs: 12, landmarkerCreateMs: 34 });
    await client.dispose();
  });

  it("reports unsupported, worker error events and timeouts as explicit outcomes", async () => {
    const unsupported = new MockWorker();
    const a = startSpikeWorkerClient("classic", () => unsupported, TIMEOUTS);
    const pa = a.init(INIT);
    unsupported.reply({ type: "unsupported", reason: "no WebGL2" });
    await expect(pa).resolves.toMatchObject({ status: "unsupported", reason: "no WebGL2" });

    const erroring = new MockWorker();
    const b = startSpikeWorkerClient("classic", () => erroring, TIMEOUTS);
    const pb = b.init(INIT);
    erroring.dispatchEvent(new Event("error"));
    await expect(pb).resolves.toMatchObject({ status: "failed", stage: "worker" });

    const silent = new MockWorker();
    const c = startSpikeWorkerClient("module", () => silent, TIMEOUTS);
    await expect(c.init(INIT)).resolves.toMatchObject({ status: "failed", stage: "timeout" });

    await Promise.all([a.dispose(), b.dispose(), c.dispose()]);
  });

  it("dispose rejects pending frames, removes every listener and terminates", async () => {
    const worker = new MockWorker();
    const client = startSpikeWorkerClient("module", () => worker, TIMEOUTS);
    expect(worker.listenerCount).toBe(3);
    const frame = { close: vi.fn() } as unknown as ImageBitmap;
    const pending = client.detect(frame, 1);
    await client.dispose();
    await expect(pending).rejects.toThrow(/disposed/);
    expect(worker.posted.at(-1)).toEqual({ type: "dispose" });
    expect(worker.listenerCount).toBe(0);
    expect(worker.terminated).toBe(true);
    await expect(client.detect(frame, 2)).rejects.toThrow(/disposed/);
    expect(frame.close).toHaveBeenCalledTimes(1);
  });
});
