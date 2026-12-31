# Design Document

## Overview

M4.3 runs in four phases:

1. **Measurement fixes:** camera frames are identified with `requestVideoFrameCallback` (rVFC), and the Diagnostics_Collector gains the missing values. Behavior does not change.
2. **Baseline:** a dev-only Benchmark_Runner records Device_Runs, and the report sets targets from the Baseline.
3. **Gated optimizations:** each item in the [catalog](#optimization-catalog) is built only if its trigger fires.
4. **Release_Validation:** Device_Runs, the Sustained_Run and the manual checks.

The design reuses the Orchestrator loop, Frame_Scheduler, Diagnostics_Collector, export, Quality_Controller and the worker spike harness. It adds one engine module, one per-tick hook and a dev-only benchmark module, and no dependency.

### Current state and investigation inputs

- **Loop:** one `requestAnimationFrame` loop (`features/playground/orchestrator.ts`) calls the Frame_Scheduler on each Tick. The scheduler runs hand before face, with a 20 ms inference budget and a starvation bound of 2 skips. MediaPipe Tasks Vision 1.2.3 runs `detectForVideo` synchronously on the main thread, with the GPU delegate and a CPU fallback.
- **Quality:** the Quality_Controller degrades when the Tick rate stays below 22 FPS for 3 s. Hand/face cadence is 30/15 Hz at `high`, 20/10 Hz at the next three tiers and 15/8 Hz at `low`. The One Euro parameters, the hold times (180/120 ms) and the 400 ms loss grace are PROVISIONAL.
- **Output:** the Composite_Canvas is sent with `captureStream(30)`. The worker spike has not been run on a real device.
- **Video texture:** Three.js `VideoTexture` already uploads only on new rVFC frames. Phase 1 confirms this with a counter, and no change is planned.
- **Fake camera:** it shows no hand, so MediaPipe runs palm detection on every run. Synthetic inference timings do not stand in for Device_Runs.

Investigation inputs from synthetic tests, unverified. Phase 1 confirms or disproves each hypothesis:

| Observation | Hypothesis |
| --- | --- |
| A 20 FPS camera reported as about 51 FPS | A new frame is assumed whenever `video.currentTime` changes. If `currentTime` advances between camera frames, Camera_FPS follows the Tick rate and duplicate inference is possible (O1) |
| A 30 Hz hand target achieved about 20 Hz | `now - lastRunAt >= 1000/hz` uses Tick times. At 60 Hz, a Tick arriving at 33.2 ms misses the 33.3 ms interval, so runs slip to every third Tick (O2) |
| Inference blocks the main thread | Its share of each Tick is unmeasured (O3, O6) |

## Architecture

```text
camera <video> ─rVFC─► Video_Frame_Clock ─latest()─► Frame_Scheduler ─► Tracking_Engine
rAF ─► Orchestrator.tick ─► … ─► Render_Engine;  frameTap (dev only) at Tick end
```

Ownership is unchanged. The Orchestrator owns the only animation frame and starts and stops the clock with the loop. `browserSession.ts` owns the long-task observer. The Benchmark_Runner only reads.

## Components

### Video_Frame_Clock (new, `engines/scheduler/videoFrameClock.ts`)

```ts
interface VideoFrameInfo {
  frameId: number;                 // +1 per observed frame, 0 before the first
  presentedFrames: number;         // metadata.presentedFrames
  captureTimeMs: number | null;    // metadata.captureTime
  presentationTimeMs: number;      // metadata.presentationTime
  frameTimeMs: number;             // per frameTimeOrigin; NaN if missing
  frameTimeOrigin: "capture" | "presentation";
}
interface VideoFrameClock {
  readonly supported: boolean;
  start(video): void; stop(): void;
  latest(): VideoFrameInfo;        // reused object
}
```

- **Origin:** `"capture"` if the first frame after `start` has `captureTime`, otherwise `"presentation"`. It is fixed until the next `start` and never mixed. The callback's `now` argument is never used.
- **Time bases:** frame times stay on raw `performance.now()`.
  - Pipeline_Latency is raw time after `render` minus `frameTimeMs`.
  - Scheduler cadence converts with `− pausedTotalMs`, the same offset as `effectNow`.
- **Pause:** the clock stops on the Paused_State and restarts on resume, which resets `frameId` and selects the origin again. No sample spans paused time.
- **Unsupported browsers:** the `currentTime` detector stays, and the frame-based values are "not measured".
- **Phase 1 check:** log the rVFC and rAF callback order on Chrome Linux.

### Frame_Scheduler

- **Phase 1:** pass `frameId` through to `TickResult`. There is no behavior change.
- **O1, frame-identity gate:** a model is due only for a `frameId` it has not processed. Otherwise the `currentTime` fallback applies.
- **O2, cadence:** each model keeps `nextDueAt` and is due when `cadenceTime >= nextDueAt − 0.25 × interval` (the ratio is PROVISIONAL).
  - After a run, `nextDueAt += interval`. If it falls more than one interval behind, it resets to `cadenceTime + interval`, so there is no backlog.
  - `reset` and `resetModelInstance` clear it.
  - **Cadence time per frame:** the finite `frameTimeMs` on effect time. A frame without one gets the last valid `frameTimeMs` plus the Tick time elapsed since it, which stays on the same origin and keeps tracking running through an outage; presentation or raw Tick times are never substituted, because their later origin would run a model early (Requirement 3.5). Before any cadence time is known, and without frame identity, the Tick time is used. The value is clamped to never decrease, and each estimated frame is counted.
- **Unchanged:** hand before face, the budget, the starvation bound, monotonic timestamps, the pause reset and drop-instead-of-queue.

### Diagnostics_Collector, export and panel

New 1 s window values, recorded without allocation:

| Value | Definition |
| --- | --- |
| `cameraFps` | `presentedFrames` delta |
| `tickRate` | Ticks (today's `renderFps` computation) |
| `renderFps` | Ticks where `render` returned `rendered: true` |
| `usefulTrackingHz`, `redundantInference` | per model, by `frameId` |
| `unobservedFrames` | `presentedFrames` jumps − 1, separate from `droppedFrames` |
| `tickMs` mean/max | Tick start to after `render` |
| `pipelineLatencyMs` mean/max, `latencyUnavailable` | on Ticks where hand ran and rendered |
| `longestRenderGapMs` | longest gap between drawn frames while Video_Frames arrive |
| `longTasks`, `videoTextureUploads` | counts |

- **Export v2:** adds these values and `frameTimeOrigin` through the existing allow list.
- **Panel:** uses the existing formatter and throttled reader.
- **Missing APIs:** a missing API gives `null`, never 0.

### Orchestrator and Render_Engine

- **Orchestrator:**
  - It starts and stops the clock, measures `tickMs` and latency, and passes `rendered` to the collector.
  - `updateFps` keeps counting Ticks as the Quality_Controller input, so skipped draws (O7) never look like a slow device.
  - `setFrameTap(tap | null)` runs at the end of each Tick with a reused read-only object: tick result, frame info, timings, latest raw and smoothed hands and face, effect, tier and phase. A tap that throws is caught and removed, and it never reaches the loop error paths.
- **Render_Engine:**
  - `render` returns `rendered: boolean`.
  - Adds `getResourceCounts()` from `renderer.info`.
  - Adds a VideoTexture upload counter.

### Benchmark_Runner (dev-only, `src/dev/benchmark/`)

- **Loading:** `browserSession.ts` loads it behind `if (import.meta.env.DEV)`. Two tests enforce this: a source test allows only that import of `src/dev/`, and a build test checks that `dist/` has no `__josschatBench`.
- **API:** `window.__josschatBench.run({ scenario, label, stability?: "still" | "motion", warmupMs = 10_000, measureMs = 30_000 })`. The scenario is set up through the normal UI first. The result is downloaded with `downloadFile`.
- **Validity:** the runner checks that the scenario matches the app state at start. During the run, it marks the result invalid on a hidden tab, the Paused_State, a camera stop, a model error or a manual tier change.
- **Samples:** every event of the measurement period is kept: per Tick, per drawn frame, per inference, per latency and per long task.
  - Each series is a `Float64Array` sized for 240 events/s that doubles when full. Growth is counted.
  - p50, p95 and max come from the full series. A percentile from fewer than 20 samples is `null`.
  - Per-minute values are slices by time.
- **Stability:** streaming aggregates over the wrist and index tip of the first hand. The face uses the nose tip, for jitter only. There is no landmark buffer.
  - Jitter is the RMS of smoothed frame-to-frame displacement.
  - Lag is mean |raw − smoothed| divided by mean raw speed. This is exact for steady motion and an approximation otherwise.
- **Result v1:**
  - the commit (dev-only Vite `define`), scenario, label and environment;
  - delegates, camera settings and tier history;
  - every value as p50, p95 and max with sample counts;
  - stability aggregates and validity.

  The Match scenario adds outgoing FPS and resolution through a provider that `lobbySession.ts` registers in DEV. The heap is the approximate `performance.memory.usedJSHeapSize`, after GC from DevTools (device) or CDP (synthetic). The result holds no media, landmarks or device ids.
- **Synthetic specs** (`e2e/perf/`, `test:perf`, not part of `test:e2e`):
  - camera FPS accuracy, using the fake device `fps=` option or a canvas `captureStream(N)` camera if that is unstable;
  - the build boundary;
  - resource counts across start/stop cycles.

  Cadence at 60 and 120 Hz is tested in Vitest with injected clocks.

## Run-to-run variation

The variation of a metric is the range (max − min) of its per-run value across valid runs of one scenario on the same commit and device. The per-run value is the median for rates, and the p95 for durations and latency.

- **One run** is enough for the Baseline, for targets, and for count triggers (Redundant_Inference, Long_Tasks).
- **Three runs on each side** are needed to accept or reject an optimization, for any tolerance check in Requirement 6.3 or 7.3, and for a trigger within 10% of its threshold (PROVISIONAL). Baseline repeats run on the Baseline commit.
- **Repeat a run** that is invalid, whose two halves differ by more than 10% (PROVISIONAL), that saw a tier change, or that saw CPU throttling.
- **Decision rule:** a difference is real only if it exceeds the variation and all candidate runs fall on one side of the Baseline range.

## Optimization catalog

An optimization is built only if its trigger fires. It must pass the Requirement 7.3 regression check.

| ID | Change | Trigger | Accept when |
| --- | --- | --- | --- |
| O1 | Frame-identity gate | Redundant_Inference > 0 | Redundant_Inference = 0 and `usefulTrackingHz` does not drop. A raw rate drop equal to the removed duplicates is expected |
| O2 | `nextDueAt` cadence | `usefulTrackingHz` < 90% of target while Camera_FPS ≥ target | Requirement 3.2 in tests, and ≥ 90% on the device |
| O3 | Default delegate per model | Inference limits Render_FPS or `usefulTrackingHz` | Faster on 3 runs each, with no errors |
| O4 | One Euro `dt` from the cadence time | Stability_Trigger, and the std dev of (inference interval − frame interval) > 2 ms (PROVISIONAL) | Requirement 6.3 |
| O5 | One Euro tuning | Stability_Trigger on the Baseline, or after O4 | Requirement 6.3, gesture tests and protocol |
| O6 | Worker inference | Long_Tasks, or Render_FPS below target caused by inference | Spike record on the Reference_Device. A production worker needs a design addendum first |
| O7 | Skip draws with no new frame and no animating visual | Render is the largest share of `tickMs`, or a GPU limit | `tickRate`, tier history, outgoing FPS and `longestRenderGapMs` hold |
| O8 | Remove profiled per-frame allocations | Profile shows steady per-frame allocations or GC pauses | Sites gone, by reusing objects only |

- **Stability_Trigger:** jitter × canvas width > 1 px RMS per frame in a `"still"` run, or Motion_Lag above one hand tracking interval in a `"motion"` run. Both thresholds are PROVISIONAL. A manual check only confirms a trigger.
- **O7 rule:** draw on every new Video_Frame and every Tick where a visual reports `animating` (default `true`). While an Outgoing_Video_Track exists, also draw at least every `1000 / CAPTURE_FPS` ms. A skipped Tick still runs scheduling, gestures, reducers and quality.
- **O8 candidates from the code:** Gesture_Engine state spreads and the Orchestrator's `effects` copies. They are changed only if the profile ranks them.

## Report and error handling

- **Report:** `docs/m4-3-performance-report.md` has these sections:
  1. environment;
  2. investigation inputs;
  3. Baseline;
  4. targets;
  5. catalog results;
  6. Synthetic_Runs;
  7. Device_Runs;
  8. Release_Validation.

  Every number cites its result JSON.
- **Error handling:**
  - An element swap or stop cancels the rVFC callback and resets `frameId`.
  - A missing `captureTime` under the `"capture"` origin gives `NaN`, counted as `latencyUnavailable`.
  - A benchmark that is still running when the view is disposed resolves as invalid.
  - Optimizations keep the existing tracking and render error paths and the disposal rules.

## Testing

- **Unit:**
  - clock (jumps, missing `captureTime`, swap, stop, unsupported);
  - collector values and the "not measured" cases;
  - export allow list;
  - the frame tap;
  - benchmark series, percentiles, validity and stability on synthetic streams.
- **Property tests (fast-check) for O1 and O2:**
  - at most one run per `frameId`;
  - rate ≤ Camera_FPS, and ≥ 90% of target at jittered 60 and 120 Hz;
  - no catch-up after a stall or reset;
  - missing or decreasing frame times never cause an early run;
  - monotonic timestamps and the starvation bound.
- **Existing suites** must pass. Changed assertions are named in the commit message.
- **Manual checks** (`docs/m4-3-manual-verification.md`):
  - the Device_Run procedure;
  - `"still"` and `"motion"` runs;
  - the M1 and M3.2 gesture protocols;
  - side-by-side visuals per tier;
  - the Sustained_Run with a once-per-minute log of `/sys/class/thermal/thermal_zone*/temp` and CPU MHz.
