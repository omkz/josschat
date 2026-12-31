# Implementation Plan: M4.3 Desktop AR Performance

## Overview

Work happens on `staging`. Paths are under `apps/web/src`. Each task runs its own and the touched modules' tests (`pnpm --filter @josschat/web exec vitest run <files>`). Full suites run in 6.1. Tasks marked `*` run only if their catalog trigger fired; otherwise the report records why.

## Tasks

- [x] 1. Measurement fixes (no behavior change)
  - [x] 1.1 Video_Frame_Clock
    - Add `engines/scheduler/videoFrameClock.ts` per the design: fixed origin, `NaN` frame time when missing, reused `latest()`, `supported` flag.
    - Tests with a fake rVFC: jumps, missing `captureTime`, element swap, stop/restart, unsupported.
    - _Requirements: 1.1, 3.5_
  - [x] 1.2 Loop wiring and counters
    - Orchestrator:
      - start/stop the clock with the loop and the Paused_State;
      - pass `frameId` through the scheduler (no gate yet);
      - measure `tickMs` and latency on raw time;
      - keep `updateFps` on Ticks.
    - Render_Engine: `rendered` return value, `getResourceCounts()`, VideoTexture upload counter.
    - Extend the existing orchestrator, scheduler and render tests; existing outcomes unchanged.
    - _Requirements: 1.2, 7.4, 7.6_
  - [x] 1.3 Collector, export, panel, long tasks
    - Add the design's new values to `diagnosticsCollector.ts`, allocation-free.
    - Export v2 with `frameTimeOrigin`; format the new values with "not measured" for `null`.
    - `PerformanceObserver("longtask")` in `browserSession.ts`, disconnected on teardown.
    - Update existing diagnostics tests only where camera FPS semantics change.
    - _Requirements: 1.1, 1.2, 1.4_

- [x] 2. Benchmark tooling (dev-only)
  - [x] 2.1 Frame tap
    - Add `setFrameTap` to the Orchestrator.
    - Tests: the object is reused, a throwing tap is removed without a loop error, and nothing extra runs without a tap.
    - _Requirements: 2.1, 6.1_
  - [x] 2.2 Benchmark_Runner
    - Add `dev/benchmark/` with:
      - the full sample series and percentiles;
      - validity checks;
      - stability aggregates;
      - per-minute slices;
      - result v1 with the commit `define`.
    - DEV-guarded loading in `browserSession.ts`; RTC provider in `lobbySession.ts`.
    - Unit tests: series growth, percentiles and the 20-sample floor, validity, jitter and lag on known synthetic streams.
    - _Requirements: 2.1, 2.2, 2.4, 6.1, 7.5_
  - [x] 2.3 Boundary and synthetic specs
    - Source test for `src/dev/` imports.
    - `e2e/perf/` with a `test:perf` script:
      - camera FPS within ±1 at 15, 20 and 30 FPS (fake device `fps=`, or a canvas camera fixture);
      - no `__josschatBench` in `dist/`;
      - heap and GL counts after 5 start/stop and effect cycles.
    - Log the rVFC and rAF order once on Chrome Linux.
    - _Requirements: 1.3, 7.4, 8.1_

- [ ] 3. Baseline (manual, Reference_Device)
  - Record:
    - one valid Device_Run per scenario;
    - one `"still"` and one `"motion"` run;
    - the gesture protocols.
  - Start the report (sections 1–4) and record for O1–O8 whether each trigger fired. Repeat runs per the variation rules.
  - _Requirements: 1.5, 2.3, 2.5, 4.1, 5.1, 5.2_

- [ ] 4. Frame scheduling
  - [x] 4.1 O1 frame-identity gate, with the `currentTime` fallback. _Requirements: 3.1, 3.4, 3.5_
  - [x] 4.2 O2 `nextDueAt` cadence
    - Slack 0.25 (PROVISIONAL), reset when behind, cleared by `reset` and `resetModelInstance`.
    - Safe cadence time: finite `frameTimeMs` on effect time; a frame without one is estimated as the last valid `frameTimeMs` plus elapsed Tick time (never another origin). Tick time before any cadence time is known and without frame identity. Clamped to never decrease, estimated frames counted.
    - _Requirements: 3.2–3.5_
  - [x] 4.3 Scheduler property tests
    - Add `frameScheduler.property.test.ts` covering:
      - one run per `frameId`;
      - rate ≤ Camera_FPS, and ≥ 90% of target at jittered 60 and 120 Hz;
      - no catch-up after a stall or reset;
      - missing or decreasing frame times never cause early runs;
      - monotonic timestamps and the starvation bound.
    - _Requirements: 3.1–3.5_
  - [ ] 4.4 Device comparison
    - Three runs each of the Baseline and the candidate, for hand and face-and-hand.
    - Judge on `usefulTrackingHz`, `tickRate`, tier history and accidental activations.
    - _Requirements: 2.5, 3.2, 5.4, 7.3_

- [ ] 5. Conditional optimizations
  - [ ]* 5.1 O3 default delegate. _Requirements: 4.2_
  - [ ]* 5.2 O4 One Euro `dt` from the cadence time, with `landmarkFilter` tests. _Requirements: 6.2–6.4_
  - [ ]* 5.3 O5 One Euro tuning with before/after Stability_Trigger runs and the gesture protocol. _Requirements: 5.4, 6.2, 6.3_
  - [ ]* 5.4 O6 worker spike on the Reference_Device and `docs/spikes/worker-compat.md`. A production worker needs a design addendum. _Requirements: 4.3, 4.4_
  - [ ]* 5.5 O7 draw skipping with the `animating` flag and the capture-rate keepalive; rule tests and a Match device check. _Requirements: 7.1, 7.3, 7.6_
  - [ ]* 5.6 O8 profiled allocation removal, then re-profile. _Requirements: 7.2_

- [ ] 6. Release_Validation
  - [ ] 6.1 `test`, `typecheck`, `build`, `test:e2e` and `test:perf`, plus the API and shared suites if shared code changed. _Requirements: 7.7, 8.1_
  - [ ] 6.2 Final Device_Runs, the Sustained_Run with the thermal log, the gesture protocols and the visual check. Complete the report and `docs/m4-3-manual-verification.md`. _Requirements: 2.5, 7.5, 7.8, 8.3, 8.4_
