/**
 * Dev-only entry of the worker-compatibility spike (Requirement 16).
 * Served by the Vite dev server at `/spikes/worker-compat.html`. It is not a
 * build input, so it never reaches the production bundle (Requirement 16.5).
 *
 * The harness records what the browser actually reports. It never fills in a
 * value it did not measure; missing data shows as "no samples" / "not run".
 */
import visionEsmUrl from "@mediapipe/tasks-vision?url";
import visionIifeSource from "@mediapipe/tasks-vision/vision_bundle.js?raw";
import wasmModuleLoaderUrl from "@mediapipe/tasks-vision/vision_wasm_module_internal.js?url";
import wasmModuleBinaryUrl from "@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url";
import { MODEL_ASSETS } from "../../engines/tracking/constants";
import { COMPAT_CASES, runCompatCase, type CompatResult } from "./compatChecks";
import { detectMainThreadFeatures, workerUnsupportedReason, type MainThreadFeatures } from "./featureDetection";
import { readEnvironment, runMeasurement, type AssetUrls, type MeasurementReport, type MeasurementRun, type RunConfig } from "./measurement";
import type { SpikeDelegate, WasmLoaderKind, WorkerKind } from "./protocol";
import type { SampleSummary } from "./sampleStats";

/**
 * Classic loader: the self-hosted copy production uses. Module loader: served
 * same-origin by the Vite dev server from the installed package, because
 * `public/models/` holds only the classic variant. Adopting the module
 * variant would require adding it to `pnpm setup:models`.
 */
/**
 * The Vite dev server rewrites `.js` files it serves (it injects an ES
 * `import` into the IIFE bundle), which `importScripts` cannot execute. The
 * classic worker therefore loads the untouched bundle text from a same-origin
 * blob URL, revoked on page hide.
 */
const visionIifeBlobUrl = URL.createObjectURL(new Blob([visionIifeSource], { type: "text/javascript" }));

const URLS: AssetUrls = {
  visionEsm: visionEsmUrl,
  visionIife: visionIifeBlobUrl,
  wasm: {
    classic: {
      loader: `${MODEL_ASSETS.WASM_BASE_PATH}/vision_wasm_internal.js`,
      binary: `${MODEL_ASSETS.WASM_BASE_PATH}/vision_wasm_internal.wasm`,
    },
    module: { loader: wasmModuleLoaderUrl, binary: wasmModuleBinaryUrl },
  },
  handModel: MODEL_ASSETS.HAND_LANDMARKER_PATH,
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<Pick<HTMLElement, "className" | "textContent" | "id">> = {},
  children: (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of children) node.append(child);
  return node;
}

function requireElement<T extends Element>(selector: string, type: new () => T): T {
  const node = document.querySelector(selector);
  if (!(node instanceof type)) throw new Error(`Missing ${selector}`);
  return node;
}

const fmt = (value: number | null, digits = 1): string => (value === null ? "n/a" : value.toFixed(digits));
const fmtSummary = (s: SampleSummary | null): string =>
  s === null ? "no samples" : `mean ${fmt(s.mean)} / p50 ${fmt(s.p50)} / p95 ${fmt(s.p95)} (n=${s.count})`;

function renderFeatures(target: HTMLElement, features: MainThreadFeatures): void {
  const rows = Object.entries(features).map(([name, supported]) =>
    el("tr", {}, [el("td", { textContent: name }), el("td", { textContent: supported ? "supported" : "unsupported", className: supported ? "ok" : "bad" })]),
  );
  target.replaceChildren(el("table", {}, [el("tbody", {}, rows)]));
}

function renderCompatRow(result: CompatResult): HTMLTableRowElement {
  const wf = result.workerFeatures;
  const workerFeatures = wf
    ? `importScripts ${wf.importScripts ? "yes" : "no"}, OffscreenCanvas ${wf.offscreenCanvas ? "yes" : "no"}, WebGL2 ${wf.webgl2InWorker ? "yes" : "no"}`
    : "not reported";
  return el("tr", {}, [
    el("td", { textContent: result.workerKind }),
    el("td", { textContent: result.wasmLoader }),
    el("td", { textContent: result.delegate }),
    el("td", { textContent: result.status, className: result.status === "ok" ? "ok" : "bad" }),
    el("td", { textContent: `${fmt(result.libraryLoadMs, 0)} / ${fmt(result.landmarkerCreateMs, 0)}` }),
    el("td", { textContent: workerFeatures }),
    el("td", { textContent: result.detail }),
  ]);
}

function describeConfig(config: RunConfig): string {
  return config.mode === "main-thread"
    ? `main thread, ${config.delegate}`
    : `${config.workerKind} worker, ${config.wasmLoader} WASM loader, ${config.delegate}`;
}

function renderReportSummary(report: MeasurementReport): HTMLElement {
  return el("div", { className: "report" }, [
    el("strong", { textContent: `${describeConfig(report.config)}: ${report.valid ? "valid" : `INVALID (${report.invalidReason ?? ""})`}` }),
    el("div", { textContent: `inference ms: ${fmtSummary(report.inferenceMs)}` }),
    el("div", { textContent: `round trip ms: ${fmtSummary(report.roundTripMs)}` }),
    el("div", { textContent: `main-thread blocking ms: ${fmtSummary(report.mainThreadBlockingMs)}` }),
    el("div", { textContent: `render FPS: ${fmt(report.renderFps)}, inferences/s: ${fmt(report.inferencesPerSecond)}` }),
    el("div", { textContent: report.errors.length ? `errors: ${report.errors.join("; ")}` : "errors: none" }),
  ]);
}

function main(): void {
  const featuresBox = requireElement("#features", HTMLElement);
  const envBox = requireElement("#environment", HTMLPreElement);
  const compatButton = requireElement("#run-compat", HTMLButtonElement);
  const compatBody = requireElement("#compat-body", HTMLTableSectionElement);
  const cameraButton = requireElement("#camera", HTMLButtonElement);
  const runButton = requireElement("#run", HTMLButtonElement);
  const cancelButton = requireElement("#cancel", HTMLButtonElement);
  const modeSelect = requireElement("#mode", HTMLSelectElement);
  const loaderSelect = requireElement("#loader", HTMLSelectElement);
  const delegateSelect = requireElement("#delegate", HTMLSelectElement);
  const durationSelect = requireElement("#duration", HTMLSelectElement);
  const status = requireElement("#status", HTMLElement);
  const video = requireElement("#video", HTMLVideoElement);
  const canvas = requireElement("#canvas", HTMLCanvasElement);
  const reportsBox = requireElement("#reports", HTMLElement);
  const copyButton = requireElement("#copy", HTMLButtonElement);
  const jsonBox = requireElement("#json", HTMLPreElement);

  const features = detectMainThreadFeatures();
  renderFeatures(featuresBox, features);
  envBox.textContent = JSON.stringify(readEnvironment(), null, 2);

  let stream: MediaStream | null = null;
  let run: MeasurementRun | null = null;
  let busy = false;
  let disposed = false;
  const reports: MeasurementReport[] = [];
  const compatResults: CompatResult[] = [];

  const setStatus = (text: string): void => {
    status.textContent = text;
  };
  const updateControls = (): void => {
    compatButton.disabled = busy;
    runButton.disabled = busy || stream === null;
    cancelButton.disabled = run === null;
    cameraButton.textContent = stream ? "Stop camera" : "Start camera";
    cameraButton.disabled = busy && run !== null;
    copyButton.disabled = reports.length === 0 && compatResults.length === 0;
  };
  const publishJson = (): void => {
    jsonBox.textContent = JSON.stringify(
      { harness: "worker-compat-spike", environment: readEnvironment(), mainThreadFeatures: features, compatResults, reports },
      null,
      2,
    );
  };

  const stopCamera = (): void => {
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
    video.srcObject = null;
  };

  cameraButton.addEventListener("click", () => {
    if (stream) {
      run?.cancel();
      stopCamera();
      setStatus("Camera stopped.");
      updateControls();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setStatus("Camera unsupported: navigator.mediaDevices.getUserMedia is not available (HTTPS or localhost required).");
      return;
    }
    cameraButton.disabled = true;
    navigator.mediaDevices
      .getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" }, audio: false })
      .then(async (media) => {
        if (disposed) {
          media.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = media;
        video.srcObject = media;
        await video.play();
        setStatus(`Camera active, ${video.videoWidth}x${video.videoHeight}.`);
      })
      .catch((error: unknown) => {
        stopCamera();
        setStatus(`Camera failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
      })
      .finally(updateControls);
  });

  compatButton.addEventListener("click", () => {
    busy = true;
    updateControls();
    compatBody.replaceChildren();
    compatResults.length = 0;
    void (async () => {
      for (const [index, testCase] of COMPAT_CASES.entries()) {
        if (disposed) return;
        setStatus(`Compatibility check ${index + 1}/${COMPAT_CASES.length}: ${testCase.workerKind} worker, ${testCase.wasmLoader} loader, ${testCase.delegate}...`);
        const result = await runCompatCase(testCase, features, URLS);
        compatResults.push(result);
        compatBody.append(renderCompatRow(result));
      }
      setStatus("Compatibility checks finished.");
      busy = false;
      publishJson();
      updateControls();
    })();
  });

  runButton.addEventListener("click", () => {
    if (!stream) return;
    const delegate = delegateSelect.value as SpikeDelegate;
    const mode = modeSelect.value as "main-thread" | WorkerKind;
    const config: RunConfig =
      mode === "main-thread"
        ? { mode: "main-thread", delegate }
        : { mode: "worker", workerKind: mode, wasmLoader: loaderSelect.value as WasmLoaderKind, delegate };
    if (config.mode === "worker") {
      const reason = workerUnsupportedReason(features, config.workerKind);
      if (reason) {
        setStatus(`Unsupported: ${reason}. Measurement not run.`);
        return;
      }
    }
    const durationMs = Number(durationSelect.value);
    busy = true;
    run = runMeasurement(config, URLS, video, canvas, durationMs);
    updateControls();
    setStatus(`Measuring ${describeConfig(config)} for ${durationMs / 1000} s. Keep this tab visible.`);
    void run.done.then((report) => {
      run = null;
      busy = false;
      if (disposed) return;
      reports.push(report);
      reportsBox.prepend(renderReportSummary(report));
      publishJson();
      setStatus(report.valid ? "Measurement finished." : `Measurement invalid: ${report.invalidReason ?? ""}`);
      updateControls();
    });
  });

  cancelButton.addEventListener("click", () => run?.cancel());

  copyButton.addEventListener("click", () => {
    publishJson();
    const text = jsonBox.textContent ?? "";
    if (!navigator.clipboard) {
      setStatus("Clipboard unavailable; copy the JSON below manually.");
      return;
    }
    navigator.clipboard.writeText(text).then(
      () => setStatus("Results JSON copied."),
      () => setStatus("Clipboard write failed; copy the JSON below manually."),
    );
  });

  // Releases camera tracks; a running measurement disposes its worker or landmarker on cancel.
  window.addEventListener("pagehide", () => {
    disposed = true;
    run?.cancel();
    stopCamera();
    URL.revokeObjectURL(visionIifeBlobUrl);
  });

  updateControls();
}

main();
