# Requirements Document

## Introduction

M4.3 makes the existing AR pipeline measurably faster, steadier and lighter on desktop Chrome without changing what users see or how gestures work. It adds no effect, gesture, UI view or ML model. Mobile optimization is deferred.

**Target:** Google Chrome (stable) on Linux, desktop and laptop only. The Reference_Device is a ThinkPad T480s (Intel 8th-gen U-series CPU, UHD 620 integrated graphics).

The current pipeline, the investigation inputs and their hypotheses are described in the design.

**Decisions:**
1. Measurements extend the existing Diagnostics_Collector and its export, plus a dev-only Benchmark_Runner kept out of the production bundle. No new UI beyond new values in the Diagnostics_Panel.
2. Latency is measured in the browser only (Pipeline_Latency). Motion-to-photon latency is an optional manual check.
3. Development benchmarks measure for 30 s. The 10-minute Sustained_Run belongs to Release_Validation.
4. All work happens on `staging`. `main` is never modified.
5. Delegate comparison, worker experiments and One Euro tuning start only when a measurement shows the related bottleneck.
6. No improvement percentage is fixed before the Baseline exists. Targets derived from the Baseline are written into the performance report before optimization starts.

## Glossary

- **Orchestrator**, **Composite_Canvas**, **Outgoing_Video_Track**, **Diagnostics_Panel**, **Quality_Controller**, **Quality_Tier**, **Paused_State**, **Active_Effect**: as in the M1 spec. **Gesture_Mode**, **Fireball_Combo**, **Ghost_Toggle**: as in the M3.2 spec. **Match**: as in the M2 spec.
- **Reference_Device**: the T480s on Chrome Linux. Each run records whether it is plugged in and the display refresh rate.
- **Video_Frame**: a distinct camera frame, identified by browser frame metadata (`requestVideoFrameCallback`). **Tick**: one Orchestrator animation frame.
- **Camera_FPS**: Video_Frames per second. **Tick_Rate**: Ticks per second. **Render_FPS**: Ticks per second that actually drew the Composite_Canvas.
- **Useful_Tracking_Rate**: inference runs per second of one model on Video_Frames that model had not processed before. **Redundant_Inference**: a run on a Video_Frame the same model already processed.
- **Dropped_Frame**: a Video_Frame on which a required, due model did not run (budget skip, busy or stale timestamp).
- **Long_Task**: a main-thread task longer than 50 ms (Long Tasks API).
- **Pipeline_Latency**: the time from a Video_Frame's capture time (or presentation time if capture time is not reported) until the Composite_Canvas frame that first shows that frame's landmarks is drawn.
- **Gesture_Hold**: the intentional gesture hold times. They are product behavior, not latency.
- **Stationary_Jitter**: RMS frame-to-frame displacement of smoothed hand landmarks held still (normalized units per frame). **Motion_Lag**: the delay of smoothed behind raw landmarks during fast motion (ms).
- **Benchmark_Scenario**:
  - camera only;
  - hand tracking (Gesture_Mode idle);
  - face and hand tracking (Ghost active);
  - active effects (Fireball_Combo, Shield, Ghost transformed);
  - connected Match with an active effect.
- **Synthetic_Run**: a run in automated Chrome or with a fake camera. **Device_Run**: a run on the Reference_Device with a real camera.
- **Run_To_Run_Variation**: the range of a metric's per-run summary value across valid runs of one scenario on the same commit and device (defined in the design).
- **Baseline**: one Device_Run per Benchmark_Scenario, recorded after the Requirement 1 fixes and before any optimization.
- **Sustained_Run**: a 10-minute Device_Run of the active-effects scenario. **Release_Validation**: the final device check after all optimizations land.

## Requirements

### Requirement 1: Accurate measurements

**User Story:** As a developer, I want each number to measure what its name says, so that tuning rests on true data.

#### Acceptance Criteria
1. THE Diagnostics_Collector SHALL count Camera_FPS from Video_Frames, never from Ticks. Without frame metadata it SHALL report Camera_FPS as "not measured".
2. THE Diagnostics_Collector SHALL also report:
   - Tick_Rate and Render_FPS;
   - per model: Useful_Tracking_Rate, Redundant_Inference and inference duration;
   - Dropped_Frames, Long_Tasks and Pipeline_Latency.

   The Benchmark_Runner reports p50 and p95 over the full measurement period.
3. WHEN a Synthetic_Run feeds a camera at 15, 20 or 30 FPS, THE reported Camera_FPS SHALL be within ±1 FPS of that rate.
4. THE M1 diagnostics rules SHALL still apply: runtime values only, "not measured" instead of placeholders, at most 4 UI updates per second, and no media, frames or landmarks stored or logged.
5. THE performance report SHALL record the confirmed cause, or the disproved hypothesis, for each investigation input listed in the design.

### Requirement 2: Baselines and benchmarks

**User Story:** As a developer, I want repeatable benchmarks, so that I can compare each change with the Baseline.

#### Acceptance Criteria
1. THE Benchmark_Runner SHALL run a scenario for a 10 s warm-up and a 30 s measurement period (both configurable), and SHALL export one JSON result per run.
2. EACH result SHALL include the commit, scenario, run type (Synthetic_Run or Device_Run), browser and environment data, camera settings, delegates, Quality_Tier history and the Requirement 1 values. The Match scenario SHALL add outgoing frame rate and resolution. Device name, CPU, power state and refresh rate are entered by hand.
3. THE Baseline SHALL use the same measurement semantics as later runs. Runs SHALL be repeated as the design's Run_To_Run_Variation rules require.
4. A run SHALL be marked invalid and excluded WHEN the tab is hidden, the Paused_State is entered, the camera stops or the Quality_Tier is changed by hand.
5. THE performance report SHALL keep Synthetic_Runs and Device_Runs separate, and SHALL compare each optimized Device_Run with the Baseline of the same scenario.

### Requirement 3: Frame scheduling

**User Story:** As a Tester, I want tracking at its target rate without wasted work, so that AR responds quickly and the laptop stays cool.

#### Acceptance Criteria
1. Each required model SHALL run at most once per Video_Frame.
2. WHILE Camera_FPS is at least the tier's target and inference fits in the frame, THE Useful_Tracking_Rate SHALL reach at least 90% of the target in Synthetic_Runs at 60 Hz and 120 Hz Tick rates.
3. THE Useful_Tracking_Rate SHALL NOT exceed Camera_FPS, and no backlog of missed runs SHALL be replayed after a stall, pause or resume.
4. THE Frame_Scheduler SHALL keep strictly increasing timestamps per task instance, the starvation bound, the Paused_State reset and drop-instead-of-queue.
5. New browser APIs SHALL be feature-detected with a fallback to current behavior. Missing or invalid frame timestamps SHALL never make a model run early or replay runs.

### Requirement 4: MediaPipe inference

**User Story:** As a developer, I want to know where inference time goes, so that I change the execution architecture only when measurements justify it.

#### Acceptance Criteria
1. THE report SHALL state per scenario on the Reference_Device the inference duration per model, main-thread time per Tick and the Long_Task count.
2. WHEN inference limits Render_FPS or Useful_Tracking_Rate, THE report SHALL compare the GPU and CPU delegates for that model, and the faster reliable delegate SHALL become the default.
3. WHEN main-thread inference causes Long_Tasks or Render_FPS below the Requirement 7.1 target, the worker spike SHALL be run on the Reference_Device and its record completed. Otherwise the report SHALL state why it was not needed.
4. Inference SHALL move to a worker only WHEN a Device_Run shows that the worker removes the measured problem, with feature detection, a main-thread fallback, an error path and a termination path.
5. Only the models the Active_Effect needs SHALL load, from self-hosted files.

### Requirement 5: Gesture responsiveness

**User Story:** As a Tester, I want gestures to trigger as soon as I intend them, without accidental triggers.

#### Acceptance Criteria
1. THE report SHALL state the median and p95 Pipeline_Latency per scenario, separately from Gesture_Hold.
2. THE Pipeline_Latency target SHALL come from the Baseline. A reduction is required only where the Baseline shows a delay M4.3 can remove.
3. Gesture_Hold values, the Fireball_Combo, the Ghost_Toggle and the unhinted gestures SHALL stay unchanged unless the user approves.
4. WHEN a tracking, smoothing or scheduling change lands, accidental activations in the M1 and M3.2 manual gesture protocols SHALL NOT increase compared with the Baseline.

### Requirement 6: Tracking stability

**User Story:** As a Tester, I want hand-attached effects to stay still when my hand is still and follow fast motion.

#### Acceptance Criteria
1. THE Benchmark_Runner SHALL compute Stationary_Jitter and Motion_Lag in memory and keep only aggregate numbers. Landmarks SHALL NOT be stored, exported or logged.
2. One Euro parameters SHALL be tuned only WHEN measured jitter or lag exceeds the design's Stability_Trigger. Tuning SHALL follow the documented procedure, and the values SHALL be recorded with their before and after measurements.
3. A tuning change SHALL lower Stationary_Jitter or Motion_Lag. The other value SHALL NOT get worse than:
   - for Stationary_Jitter: the Baseline value plus its Run_To_Run_Variation (normalized units per frame);
   - for Motion_Lag: the Baseline value plus one hand tracking interval at the active tier (ms).
4. Hand identity, the loss grace, the filter reset after a gap and the existing gesture tests SHALL be kept.

### Requirement 7: Rendering, resources and adaptive quality

**User Story:** As a Tester on a modest laptop, I want AR to stay smooth without wasting CPU, GPU or memory.

#### Acceptance Criteria
1. **Target:** a median Render_FPS of 30 or more per scenario at the `high` tier on the Reference_Device. WHERE it is not reached, THE report SHALL record the measured value and the highest tier that reaches it.
2. Per-frame heap allocations that a profile shows on the steady-state frame path SHALL be removed where the fix stays simple.
3. Work with no visible output MAY be skipped without changing the rendered image. Compared with the Baseline, no change SHALL lengthen the longest gap between drawn frames while Video_Frames arrive. No change SHALL lower median Render_FPS or the outgoing frame rate in a Match by more than their Run_To_Run_Variation.
4. Within a 30 s benchmark, and after repeated camera start/stop and effect changes, the JS heap after forced GC and the WebGL geometry, texture and program counts SHALL show no growth beyond normal variation.
5. AT Release_Validation, the Sustained_Run SHALL show no steady growth in those values. It SHALL record per minute Render_FPS, Useful_Tracking_Rate, inference duration and Quality_Tier changes, plus CPU temperature or frequency where available.
6. THE Quality_Controller SHALL keep its tiers, order, thresholds, manual override and its Tick_Rate input. Tier values change only with a Device_Run showing the need.
7. Every track, task instance, listener, animation frame, worker and GPU resource SHALL be released on camera stop, effect change, Match end and dispose.
8. Every effect at each Quality_Tier SHALL look the same as at the Baseline in a side-by-side check and the existing render tests.

### Requirement 8: Preservation and honesty

**User Story:** As the product owner, I want performance work to leave the product intact and its claims true.

#### Acceptance Criteria
1. Existing behavior, privacy and security guarantees SHALL be kept. Existing tests SHALL pass and change only where corrected measurement semantics require it.
2. M4.3 SHALL add no AR effect, gesture, gameplay feature, UI redesign, mobile optimization, or any runtime dependency without a measured need.
3. Every number in the report, spike record or code comments SHALL come from a labeled Synthetic_Run or Device_Run. Values without a Device_Run SHALL be marked PROVISIONAL.
4. `docs/m4-3-manual-verification.md` SHALL list the device procedure, the checks run and the checks not run.
