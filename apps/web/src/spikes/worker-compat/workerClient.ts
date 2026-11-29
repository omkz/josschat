/**
 * Main-thread client for the spike worker (Requirement 16, disposal and
 * error paths per Requirement 15.6). One client owns one worker. Every
 * pending request has a timeout; `dispose()` always ends in `terminate()`
 * and removes every listener.
 */
import {
  parseWorkerResponse,
  SPIKE_PROTOCOL_VERSION,
  type InitRequest,
  type WorkerFeatures,
  type WorkerKind,
  type WorkerResponse,
} from "./protocol";

/** The subset of `Worker` the client uses; tests pass a mock. */
export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
  removeEventListener(type: "message" | "error" | "messageerror", listener: (event: Event) => void): void;
  terminate(): void;
}

export type CreateWorker = (kind: WorkerKind) => WorkerLike;

/**
 * Real worker construction. The literal `new Worker(new URL(...), { type })`
 * form is what Vite detects to serve the worker file; keep both calls literal.
 */
export const createSpikeWorker: CreateWorker = (kind) =>
  kind === "module"
    ? new Worker(new URL("./spikeWorker.ts", import.meta.url), { type: "module" })
    : new Worker(new URL("./spikeWorker.ts", import.meta.url), { type: "classic" });

export type InitOutcome =
  | {
      readonly status: "ready";
      readonly features: WorkerFeatures | null;
      readonly libraryLoadMs: number;
      readonly landmarkerCreateMs: number;
    }
  | { readonly status: "unsupported"; readonly features: WorkerFeatures | null; readonly reason: string }
  | { readonly status: "failed"; readonly features: WorkerFeatures | null; readonly stage: string; readonly message: string };

export interface FrameOutcome {
  readonly inferenceMs: number;
  readonly handCount: number;
}

export interface SpikeTimeouts {
  /** Library load plus landmarker creation (model download included). */
  readonly initMs: number;
  readonly frameMs: number;
  /** Wait for the worker's dispose acknowledgement before terminating anyway. */
  readonly disposeMs: number;
}

export const DEFAULT_TIMEOUTS: SpikeTimeouts = { initMs: 60_000, frameMs: 5_000, disposeMs: 2_000 };

export interface SpikeWorkerClient {
  /** Resolves once; never rejects. */
  init(request: Omit<InitRequest, "type" | "protocol" | "workerKind">): Promise<InitOutcome>;
  /** Transfers `frame` to the worker. Rejects on worker error, timeout or after dispose. */
  detect(frame: ImageBitmap, timestampMs: number): Promise<FrameOutcome>;
  dispose(): Promise<void>;
  readonly disposed: boolean;
}

interface PendingFrame {
  resolve(outcome: FrameOutcome): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export function startSpikeWorkerClient(
  kind: WorkerKind,
  createWorker: CreateWorker = createSpikeWorker,
  timeouts: SpikeTimeouts = DEFAULT_TIMEOUTS,
): SpikeWorkerClient {
  const worker = createWorker(kind);
  let disposed = false;
  let features: WorkerFeatures | null = null;
  let nextFrameId = 0;
  const pendingFrames = new Map<number, PendingFrame>();
  let settleInit: ((outcome: InitOutcome) => void) | null = null;
  let initTimer: ReturnType<typeof setTimeout> | null = null;
  let disposeAck: (() => void) | null = null;

  const finishInit = (outcome: InitOutcome): void => {
    if (initTimer !== null) clearTimeout(initTimer);
    initTimer = null;
    const settle = settleInit;
    settleInit = null;
    settle?.(outcome);
  };

  const failAll = (stage: string, message: string): void => {
    finishInit({ status: "failed", features, stage, message });
    for (const [id, pending] of pendingFrames) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${stage}: ${message}`));
      pendingFrames.delete(id);
    }
  };

  const handleResponse = (response: WorkerResponse): void => {
    switch (response.type) {
      case "features":
        features = response.features;
        return;
      case "unsupported":
        finishInit({ status: "unsupported", features, reason: response.reason });
        return;
      case "ready":
        finishInit({
          status: "ready",
          features,
          libraryLoadMs: response.libraryLoadMs,
          landmarkerCreateMs: response.landmarkerCreateMs,
        });
        return;
      case "result": {
        const pending = pendingFrames.get(response.id);
        if (!pending) return; // Stale or unknown id: ignored.
        clearTimeout(pending.timer);
        pendingFrames.delete(response.id);
        pending.resolve({ inferenceMs: response.inferenceMs, handCount: response.handCount });
        return;
      }
      case "error": {
        if (response.id !== null) {
          const pending = pendingFrames.get(response.id);
          if (pending) {
            clearTimeout(pending.timer);
            pendingFrames.delete(response.id);
            pending.reject(new Error(`${response.stage}: ${response.message}`));
          }
          return;
        }
        failAll(response.stage, response.message);
        return;
      }
      case "disposed":
        disposeAck?.();
        return;
    }
  };

  const onMessage = (event: Event): void => {
    const response = parseWorkerResponse((event as MessageEvent<unknown>).data);
    if (!response) {
      failAll("protocol", "invalid message from worker");
      return;
    }
    handleResponse(response);
  };

  const onError = (event: Event): void => {
    // Script load or uncaught worker error. `ErrorEvent.message` is often empty for load failures.
    const message = (event as ErrorEvent).message || "worker error event (script failed to load or threw)";
    failAll("worker", message.slice(0, 500));
  };

  const onMessageError = (): void => {
    failAll("protocol", "message could not be deserialized");
  };

  worker.addEventListener("message", onMessage);
  worker.addEventListener("error", onError);
  worker.addEventListener("messageerror", onMessageError);

  return {
    get disposed() {
      return disposed;
    },

    init(request) {
      if (disposed) return Promise.resolve({ status: "failed", features, stage: "client", message: "disposed" });
      if (settleInit) return Promise.resolve({ status: "failed", features, stage: "client", message: "init already pending" });
      return new Promise<InitOutcome>((resolve) => {
        settleInit = resolve;
        initTimer = setTimeout(() => {
          failAll("timeout", `no ready message within ${timeouts.initMs} ms`);
        }, timeouts.initMs);
        const message: InitRequest = { ...request, type: "init", protocol: SPIKE_PROTOCOL_VERSION, workerKind: kind };
        worker.postMessage(message);
      });
    },

    detect(frame, timestampMs) {
      if (disposed) {
        frame.close();
        return Promise.reject(new Error("client: disposed"));
      }
      const id = nextFrameId++;
      return new Promise<FrameOutcome>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingFrames.delete(id);
          reject(new Error(`timeout: no result within ${timeouts.frameMs} ms`));
        }, timeouts.frameMs);
        pendingFrames.set(id, { resolve, reject, timer });
        worker.postMessage({ type: "frame", id, timestampMs, frame }, [frame]);
      });
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      failAll("client", "disposed");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeouts.disposeMs);
        disposeAck = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          worker.postMessage({ type: "dispose" });
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
      disposeAck = null;
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      worker.removeEventListener("messageerror", onMessageError);
      worker.terminate();
    },
  };
}
