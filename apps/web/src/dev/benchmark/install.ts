/**
 * Installs the dev-only benchmark API as `window.__josschatBench` (M4.3 design
 * "Benchmark_Runner"). Loaded only by the development-mode guard in
 * `features/playground/browserSession.ts`, so it never reaches a production
 * build (checked by `src/dev/noProductionImports.test.ts` and the
 * `e2e/perf` build check).
 *
 * Usage, from the browser console after setting the scenario up in the UI:
 *
 *   await __josschatBench.run({ scenario: "hand", runType: "device" })
 *
 * The result JSON is downloaded (pass `download: false` to skip) and returned.
 */
import type { PlaygroundOrchestrator } from "../../features/playground/orchestrator";
import type { RenderEngine, RenderEngineStats } from "../../engines/render/renderEngine";
import type { DiagnosticsSnapshot } from "../../engines/diagnostics/diagnosticsCollector";
import { browserDownloadEnvironment, downloadTextFile } from "../../features/playground/diagnostics/downloadFile";
import { observeLongTasks, type LongTaskObserverConstructor } from "../../features/playground/longTaskObserver";
import { isMatchConnected, readOutgoingVideo, trackPeerConnections } from "./rtcStats";
import {
  BENCHMARK_SCENARIOS,
  runBenchmark,
  type BenchmarkEnvironment,
  type BenchmarkOptions,
  type BenchmarkResult,
  type EnvironmentInfo,
} from "./runner";

export const BENCH_GLOBAL = "__josschatBench";

export interface BenchmarkApi {
  readonly version: 1;
  readonly scenarios: readonly string[];
  run(options: BenchmarkOptions & { readonly download?: boolean }): Promise<BenchmarkResult>;
  /** Current Diagnostics_Collector snapshot. */
  snapshot(): DiagnosticsSnapshot;
  /** Copy of the Render_Engine resource counters. */
  resources(): RenderEngineStats;
}

interface NavigatorExtras {
  readonly userAgentData?: { readonly brands?: readonly { brand: string; version: string }[]; readonly platform?: string };
  readonly deviceMemory?: number;
}

function describeEnvironment(): EnvironmentInfo {
  const nav = globalThis.navigator as (Navigator & NavigatorExtras) | undefined;
  return {
    userAgent: nav?.userAgent ?? "",
    userAgentBrands: nav?.userAgentData?.brands?.map((b) => `${b.brand} ${b.version}`) ?? null,
    platform: nav?.userAgentData?.platform ?? nav?.platform ?? null,
    hardwareConcurrency: typeof nav?.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
    deviceMemoryGb: typeof nav?.deviceMemory === "number" ? nav.deviceMemory : null,
    devicePixelRatio: typeof globalThis.devicePixelRatio === "number" ? globalThis.devicePixelRatio : null,
    screen: globalThis.screen ? { width: globalThis.screen.width, height: globalThis.screen.height } : null,
  };
}

function heapUsedBytes(): number | null {
  const memory = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory;
  return typeof memory?.usedJSHeapSize === "number" ? memory.usedJSHeapSize : null;
}

function commit(): string {
  return typeof __JOSSCHAT_COMMIT__ === "string" ? __JOSSCHAT_COMMIT__ : "unknown";
}

function browserEnvironment(): BenchmarkEnvironment {
  return {
    commit: commit(),
    isHidden: () => document.hidden,
    heapUsedBytes,
    observeLongTasks(onEntry) {
      let supported = false;
      const stop = observeLongTasks(
        {
          setLongTasksSupported: (value) => {
            if (value) supported = true;
          },
          recordLongTask: onEntry,
        },
        globalThis.PerformanceObserver as unknown as LongTaskObserverConstructor | undefined,
      );
      return supported ? stop : null;
    },
    rtc: { connected: isMatchConnected, outgoingVideo: readOutgoingVideo },
    describe: describeEnvironment,
    recordedAt: () => new Date().toISOString(),
    setTimeout: (callback, ms) => window.setTimeout(callback, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
  };
}

function resultFilename(result: BenchmarkResult): string {
  const stamp = result.recordedAt.replace(/[-:]/g, "").replace(/\..*$/, "");
  return `josschat-bench-${result.scenario}${result.stabilityMode ? `-${result.stabilityMode}` : ""}-${result.runType}-${stamp}.json`;
}

export function installBenchmark(engines: {
  readonly orchestrator: PlaygroundOrchestrator;
  readonly render: Pick<RenderEngine, "getStats">;
}): void {
  trackPeerConnections();
  const { orchestrator, render } = engines;
  let running = false;
  const api: BenchmarkApi = {
    version: 1,
    scenarios: BENCHMARK_SCENARIOS,
    async run(options) {
      if (running) throw new Error("a benchmark is already running");
      running = true;
      try {
        const result = await runBenchmark(orchestrator, browserEnvironment(), options);
        if (options.download !== false) {
          downloadTextFile(resultFilename(result), `${JSON.stringify(result, null, 2)}\n`, "application/json", browserDownloadEnvironment());
        }
        return result;
      } finally {
        running = false;
      }
    },
    snapshot: () => orchestrator.diagnostics.getSnapshot(),
    resources: () => ({ ...render.getStats() }),
  };
  const scope = globalThis as unknown as Record<string, unknown>;
  // The newest session wins; a disposed session removes only its own API.
  scope[BENCH_GLOBAL] = api;
  const unsubscribe = orchestrator.subscribe((snapshot) => {
    if (snapshot.phase !== "disposed") return;
    if (scope[BENCH_GLOBAL] === api) delete scope[BENCH_GLOBAL];
    unsubscribe();
  });
}
