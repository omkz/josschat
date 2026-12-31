/**
 * Property tests for the M4.3 scheduler changes (O1 frame identity, O2
 * cadence; Requirements 3.1–3.5). Simulated clocks only: these are
 * SYNTHETIC checks of the scheduling rules, not device measurements.
 *
 * Each case simulates `durationMs` of animation ticks at a jittered tick
 * rate, a camera at a jittered frame rate, and a per-tick inference cost. A
 * tick sees the newest camera frame captured before it. Frame times can be
 * missing or out of order to check the fallback and clamping rules.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ProcessFrameStatus, TrackingModel } from "../tracking/trackingEngine";
import { FRAME_SCHEDULER, HAVE_CURRENT_DATA, createFrameScheduler, type ModelCadence } from "./frameScheduler";

interface Scenario {
  readonly tickHz: 60 | 120;
  readonly tickJitterMs: number;
  readonly cameraFps: 15 | 20 | 30 | 60;
  readonly cameraJitterMs: number;
  readonly handHz: number;
  readonly faceHz: number;
  readonly models: readonly TrackingModel[];
  readonly costMs: Readonly<Record<TrackingModel, number>>;
  /** Probability that a tick gets no finite frame time. */
  readonly missingTime: number;
  /** Probability that a tick gets a frame time far in the past. */
  readonly backwardTime: number;
  /** A stall: no ticks from `stallAt` for `stallMs`. */
  readonly stallAt: number;
  readonly stallMs: number;
  readonly seed: number;
}

interface Run {
  readonly model: TrackingModel;
  readonly frameId: number;
  readonly tickAt: number;
  readonly frameTime: number;
  readonly timestamp: number;
  readonly forced: boolean;
}

const DURATION_MS = 4000;

/** Small deterministic PRNG, so a failing case replays from its seed. */
function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function simulate(sc: Scenario) {
  const random = prng(sc.seed);
  let time = 0;
  const scheduler = createFrameScheduler({ now: () => time });
  const cadence: ModelCadence = { handHz: sc.handHz, faceHz: sc.faceHz };
  const source = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
  const cameraInterval = 1000 / sc.cameraFps;
  const tickInterval = 1000 / sc.tickHz;
  const runs: Run[] = [];
  const statuses: Record<TrackingModel, string[]> = { hand: [], face: [] };
  let frameTime = Number.NaN;
  let tickIndex = 0;
  let observedFrames = 0;
  let lastObserved = 0;
  let current: { frameId: number; frameTime: number } = { frameId: 0, frameTime: 0 };
  const run = (model: TrackingModel, timestamp: number): ProcessFrameStatus => {
    runs.push({ model, frameId: current.frameId, tickAt: tickAt, frameTime: current.frameTime, timestamp, forced: false });
    time += sc.costMs[model];
    return "ran";
  };
  let tickAt = 0;
  for (let nominal = 0; nominal < DURATION_MS; nominal += tickInterval) {
    if (nominal >= sc.stallAt && nominal < sc.stallAt + sc.stallMs) continue;
    tickAt = Math.max(time, nominal + (random() * 2 - 1) * sc.tickJitterMs);
    time = tickAt;
    // Newest frame captured at least 1 ms before the tick.
    const frameIndex = Math.floor((tickAt - 1) / cameraInterval);
    if (frameIndex < 0) continue;
    const captured = frameIndex * cameraInterval + random() * sc.cameraJitterMs;
    const frameId = frameIndex + 1;
    if (frameId !== lastObserved) {
      observedFrames += 1;
      lastObserved = frameId;
    }
    const roll = random();
    frameTime = roll < sc.missingTime ? Number.NaN : roll < sc.missingTime + sc.backwardTime ? captured - 500 : captured;
    current = { frameId, frameTime };
    source.currentTime = tickAt / 1000;
    const before = runs.length;
    const r = scheduler.tick({
      source,
      models: sc.models,
      cadence,
      run,
      frameId,
      frameTime: { frameTimeMs: frameTime },
    });
    for (let i = before; i < runs.length; i++) {
      const model = runs[i]!.model;
      runs[i] = { ...runs[i]!, forced: r[model].forced };
    }
    statuses.hand.push(r.hand.status);
    statuses.face.push(r.face.status);
    tickIndex += 1;
  }
  return { runs, statuses, observedFrames, ticks: tickIndex, scheduler };
}

const scenarioArb = (overrides: Partial<{ [K in keyof Scenario]: fc.Arbitrary<Scenario[K]> }> = {}): fc.Arbitrary<Scenario> =>
  fc.record<Scenario>({
    tickHz: fc.constantFrom<60 | 120>(60, 120),
    tickJitterMs: fc.double({ min: 0, max: 3, noNaN: true }),
    cameraFps: fc.constantFrom<15 | 20 | 30 | 60>(15, 20, 30, 60),
    cameraJitterMs: fc.double({ min: 0, max: 2, noNaN: true }),
    handHz: fc.constantFrom(30, 20, 15),
    faceHz: fc.constantFrom(15, 10, 8),
    models: fc.constantFrom<readonly TrackingModel[]>(["hand"], ["face", "hand"]),
    costMs: fc.record({ hand: fc.double({ min: 0, max: 4, noNaN: true }), face: fc.double({ min: 0, max: 4, noNaN: true }) }),
    missingTime: fc.constant(0),
    backwardTime: fc.constant(0),
    stallAt: fc.constant(Number.POSITIVE_INFINITY),
    stallMs: fc.constant(0),
    seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
    ...overrides,
  });

function runsOf(runs: readonly Run[], model: TrackingModel): Run[] {
  return runs.filter((r) => r.model === model);
}

// Simulated runs are CPU-bound; under full-suite load they can exceed vitest's 5 s default.
describe("frame scheduler properties (M4.3 O1, O2)", { timeout: 30_000 }, () => {
  it("runs each model at most once per Video_Frame, so its rate never exceeds Camera_FPS", () => {
    fc.assert(
      fc.property(scenarioArb({ missingTime: fc.double({ min: 0, max: 0.5, noNaN: true }), backwardTime: fc.double({ min: 0, max: 0.2, noNaN: true }) }), (sc) => {
        const { runs, observedFrames } = simulate(sc);
        for (const model of sc.models) {
          const ids = runsOf(runs, model).map((r) => r.frameId);
          expect(new Set(ids).size).toBe(ids.length);
          expect(ids.length).toBeLessThanOrEqual(observedFrames);
        }
      }),
      { numRuns: 150 },
    );
  });

  it("reaches at least 90% of the target when the camera allows it, and never exceeds the target", () => {
    fc.assert(
      fc.property(scenarioArb({ models: fc.constant(["hand"] as const) }), (sc) => {
        const { runs } = simulate(sc);
        const hand = runsOf(runs, "hand").length;
        const expected = (sc.handHz * DURATION_MS) / 1000;
        expect(hand).toBeLessThanOrEqual(expected + 1);
        if (sc.cameraFps >= sc.handHz) expect(hand).toBeGreaterThanOrEqual(Math.floor(0.9 * expected));
      }),
      { numRuns: 200 },
    );
  });

  it("never runs more often than the target with missing or backward frame times", () => {
    fc.assert(
      fc.property(
        scenarioArb({ missingTime: fc.double({ min: 0, max: 1, noNaN: true }), backwardTime: fc.double({ min: 0, max: 0.5, noNaN: true }) }),
        (sc) => {
          const { runs } = simulate(sc);
          for (const model of sc.models) {
            const hz = model === "hand" ? sc.handHz : sc.faceHz;
            expect(runsOf(runs, model).length).toBeLessThanOrEqual((hz * DURATION_MS) / 1000 + 1);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("does not catch up after a stall: the second run after it waits most of an interval", () => {
    fc.assert(
      fc.property(
        scenarioArb({
          models: fc.constant(["hand"] as const),
          cameraFps: fc.constant(60 as const),
          stallAt: fc.integer({ min: 500, max: 2500 }),
          stallMs: fc.integer({ min: 300, max: 1000 }),
        }),
        (sc) => {
          const { runs } = simulate(sc);
          // Ticks resume after the stall; tick jitter can move the first one slightly before its nominal end.
          const after = runsOf(runs, "hand").filter((r) => r.tickAt >= sc.stallAt + sc.stallMs / 2);
          expect(after.length).toBeGreaterThanOrEqual(2);
          const interval = 1000 / sc.handHz;
          const gap = after[1]!.frameTime - after[0]!.frameTime;
          expect(gap).toBeGreaterThanOrEqual(interval * (1 - FRAME_SCHEDULER.CADENCE_SLACK_RATIO) - 0.001);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("keeps strictly increasing timestamps per model and the starvation bound", () => {
    fc.assert(
      fc.property(
        scenarioArb({
          models: fc.constant(["face", "hand"] as const),
          costMs: fc.record({ hand: fc.double({ min: 0, max: 40, noNaN: true }), face: fc.double({ min: 0, max: 40, noNaN: true }) }),
          missingTime: fc.double({ min: 0, max: 0.5, noNaN: true }),
        }),
        (sc) => {
          const { runs, statuses } = simulate(sc);
          for (const model of ["hand", "face"] as const) {
            const ts = runsOf(runs, model).map((r) => r.timestamp);
            for (let i = 1; i < ts.length; i++) expect(ts[i]!).toBeGreaterThan(ts[i - 1]!);
            let streak = 0;
            for (const s of statuses[model]) {
              streak = s === "budget-skipped" ? streak + 1 : s === "ran" ? 0 : streak;
              expect(streak).toBeLessThanOrEqual(FRAME_SCHEDULER.MAX_CONSECUTIVE_MODEL_SKIPS);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
