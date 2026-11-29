/**
 * Compatibility matrix for the worker spike (Requirement 16.1): worker kind
 * (module, classic) x WASM loader (classic, module) x delegate (GPU, CPU).
 * Each check starts a fresh worker, loads the library and the hand model,
 * runs one inference on a blank 64x64 bitmap to prove the delegate executes,
 * and disposes the worker. The blank bitmap only proves execution; its
 * inference time is not a measurement and is not reported.
 */
import type { MainThreadFeatures } from "./featureDetection";
import { workerUnsupportedReason } from "./featureDetection";
import { startInitializedWorker, type AssetUrls } from "./measurement";
import type { SpikeDelegate, WasmLoaderKind, WorkerFeatures, WorkerKind } from "./protocol";

export interface CompatCase {
  readonly workerKind: WorkerKind;
  readonly wasmLoader: WasmLoaderKind;
  readonly delegate: SpikeDelegate;
}

export type CompatStatus = "ok" | "failed" | "unsupported";

export interface CompatResult extends CompatCase {
  readonly status: CompatStatus;
  readonly detail: string;
  readonly workerFeatures: WorkerFeatures | null;
  readonly libraryLoadMs: number | null;
  readonly landmarkerCreateMs: number | null;
}

export const COMPAT_CASES: readonly CompatCase[] = (["module", "classic"] as const).flatMap((workerKind) =>
  (["classic", "module"] as const).flatMap((wasmLoader) =>
    (["GPU", "CPU"] as const).map((delegate) => ({ workerKind, wasmLoader, delegate })),
  ),
);

const SMOKE_SIZE = 64;

export async function runCompatCase(
  testCase: CompatCase,
  features: MainThreadFeatures,
  urls: AssetUrls,
): Promise<CompatResult> {
  const base = { ...testCase, workerFeatures: null, libraryLoadMs: null, landmarkerCreateMs: null };
  const reason = workerUnsupportedReason(features, testCase.workerKind);
  if (reason) return { ...base, status: "unsupported", detail: reason };

  let started: Awaited<ReturnType<typeof startInitializedWorker>> | null = null;
  try {
    started = await startInitializedWorker(urls, testCase.workerKind, testCase.wasmLoader, testCase.delegate);
    const { outcome } = started;
    const workerFeatures = outcome.features;
    if (outcome.status === "unsupported") {
      return { ...base, workerFeatures, status: "unsupported", detail: outcome.reason };
    }
    if (outcome.status === "failed") {
      return { ...base, workerFeatures, status: "failed", detail: `${outcome.stage}: ${outcome.message}` };
    }
    const loaded = {
      ...base,
      workerFeatures,
      libraryLoadMs: outcome.libraryLoadMs,
      landmarkerCreateMs: outcome.landmarkerCreateMs,
    };
    try {
      const bitmap = await createImageBitmap(new ImageData(SMOKE_SIZE, SMOKE_SIZE));
      await started.client.detect(bitmap, 1);
      return { ...loaded, status: "ok", detail: "loaded, one inference executed" };
    } catch (error) {
      return { ...loaded, status: "failed", detail: `inference: ${error instanceof Error ? error.message : String(error)}` };
    }
  } catch (error) {
    return { ...base, status: "failed", detail: error instanceof Error ? error.message : String(error) };
  } finally {
    await started?.client.dispose();
  }
}
