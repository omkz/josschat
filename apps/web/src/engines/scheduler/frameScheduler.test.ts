import { describe, expect, it } from "vitest";
import type { ProcessFrameStatus, TrackingModel } from "../tracking/trackingEngine";
import { RENDER_TIMING } from "../render/renderTiming";
import {
  FRAME_SCHEDULER,
  HAVE_CURRENT_DATA,
  createFrameScheduler,
  createVideoFrameDetector,
  type ModelCadence,
} from "./frameScheduler";

// Test clock and frame source: plain values, no browser APIs.
function setup(options: { inferenceMs?: Partial<Record<TrackingModel, number>> } = {}) {
  let time = 1000;
  const clock = { now: () => time, advance: (ms: number) => (time += ms) };
  const source = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
  const calls: Array<{ model: TrackingModel; ts: number }> = [];
  const run = (model: TrackingModel, ts: number): ProcessFrameStatus => {
    calls.push({ model, ts });
    clock.advance(options.inferenceMs?.[model] ?? 0);
    return "ran";
  };
  const scheduler = createFrameScheduler({ now: clock.now });
  const cadence: ModelCadence = { faceHz: 15, handHz: 30 };
  const nextFrame = (ms: number) => {
    clock.advance(ms);
    source.currentTime += ms / 1000;
  };
  return { clock, source, calls, run, scheduler, cadence, nextFrame };
}

describe("createVideoFrameDetector", () => {
  it("reports a frame once per currentTime and never before HAVE_CURRENT_DATA", () => {
    const detect = createVideoFrameDetector();
    const video = { currentTime: 0, readyState: 1 };
    expect(detect(video)).toBe(false);
    video.readyState = HAVE_CURRENT_DATA;
    expect(detect(video)).toBe(true);
    expect(detect(video)).toBe(false);
    video.currentTime = 0.033;
    expect(detect(video)).toBe(true);
    detect.forget();
    expect(detect(video)).toBe(true);
  });
});

describe("createFrameScheduler", () => {
  it("runs hand before face and only the required models", () => {
    const { scheduler, source, run, cadence, calls } = setup();
    const r = scheduler.tick({ source, models: ["hand"], cadence, run });
    expect(r.newFrame).toBe(true);
    expect(r.hand.status).toBe("ran");
    expect(r.face.status).toBe("not-required");

    const s = setup();
    s.scheduler.tick({ source: s.source, models: ["face", "hand"], cadence: s.cadence, run: s.run });
    expect(s.calls.map((c) => c.model)).toEqual(["hand", "face"]);
    expect(calls.map((c) => c.model)).toEqual(["hand"]);
  });

  it("skips tracking without a new camera frame", () => {
    const { scheduler, source, run, cadence, calls, clock } = setup();
    scheduler.tick({ source, models: ["hand"], cadence, run });
    clock.advance(50);
    const r = scheduler.tick({ source, models: ["hand"], cadence, run });
    expect(r.newFrame).toBe(false);
    expect(r.hand.status).toBe("no-frame");
    expect(calls).toHaveLength(1);
  });

  it("applies per-model cadence", () => {
    const { scheduler, source, run, cadence, nextFrame } = setup();
    scheduler.tick({ source, models: ["face", "hand"], cadence, run });
    nextFrame(34); // >= 1000/30 for hand, < 1000/15 for face
    const r = scheduler.tick({ source, models: ["face", "hand"], cadence, run });
    expect(r.hand.status).toBe("ran");
    expect(r.face.status).toBe("not-due");
  });

  it("budget-skips face without advancing lastRunAt, then forces it at the skip cap", () => {
    const s = setup({ inferenceMs: { hand: FRAME_SCHEDULER.FRAME_INFERENCE_BUDGET_MS + 5 } });
    const models: TrackingModel[] = ["face", "hand"];
    const statuses: string[] = [];
    for (let i = 0; i <= FRAME_SCHEDULER.MAX_CONSECUTIVE_MODEL_SKIPS; i++) {
      const r = s.scheduler.tick({ source: s.source, models, cadence: s.cadence, run: s.run });
      statuses.push(r.face.status);
      if (r.face.status === "budget-skipped") expect(s.scheduler.getModelState("face").lastRunAt).toBeNull();
      s.nextFrame(70);
    }
    expect(statuses).toEqual([
      ...Array<string>(FRAME_SCHEDULER.MAX_CONSECUTIVE_MODEL_SKIPS).fill("budget-skipped"),
      "ran",
    ]);
    expect(s.scheduler.getModelState("face").consecutiveSkips).toBe(0);
  });

  it("never issues equal or decreasing timestamps, even with a frozen clock", () => {
    const { scheduler, source, run, calls } = setup();
    const cadence = { faceHz: 1e6, handHz: 1e6 };
    for (let i = 0; i < 3; i++) {
      source.currentTime += 1;
      scheduler.tick({ source, models: ["face", "hand"], cadence, run });
    }
    const all = calls.map((c) => c.ts);
    expect(new Set(all).size).toBe(all.length);
    for (const model of ["face", "hand"] as const) {
      const ts = calls.filter((c) => c.model === model).map((c) => c.ts);
      for (let i = 1; i < ts.length; i++) expect(ts[i]!).toBeGreaterThan(ts[i - 1]!);
    }
  });

  it("clamps the render delta and resets the baseline", () => {
    const { scheduler, source, run, cadence, clock } = setup();
    expect(scheduler.tick({ source, models: [], cadence, run }).deltaMs).toBe(0);
    clock.advance(5000);
    expect(scheduler.tick({ source, models: [], cadence, run }).deltaMs).toBe(RENDER_TIMING.MAX_DELTA_MS);
    scheduler.reset();
    clock.advance(5000);
    expect(scheduler.tick({ source, models: [], cadence, run }).deltaMs).toBe(0);
  });

  it("reset makes every model due on the next frame and keeps instance timestamps", () => {
    const { scheduler, source, run, cadence, calls } = setup();
    scheduler.tick({ source, models: ["face", "hand"], cadence, run });
    const lastHandTs = scheduler.getModelState("hand").lastTimestamp!;
    scheduler.reset();
    const r = scheduler.tick({ source, models: ["face", "hand"], cadence, run });
    expect(r.hand.status).toBe("ran");
    expect(r.face.status).toBe("ran");
    expect(calls[2]!.ts).toBeGreaterThan(lastHandTs);

    scheduler.resetModelInstance("hand");
    expect(scheduler.getModelState("hand")).toEqual({ lastRunAt: null, consecutiveSkips: 0, lastTimestamp: null });
  });

  it("keeps a model due when the runner does not run it, and propagates runner errors", () => {
    const { scheduler, source, cadence } = setup();
    const busy = scheduler.tick({ source, models: ["hand"], cadence, run: () => "busy" });
    expect(busy.hand.status).toBe("busy");
    expect(scheduler.getModelState("hand").lastRunAt).toBeNull();

    source.currentTime += 1;
    const boom = new Error("detectForVideo failed");
    expect(() =>
      scheduler.tick({
        source,
        models: ["hand"],
        cadence,
        run: () => {
          throw boom;
        },
      }),
    ).toThrow(boom);
    expect(scheduler.getModelState("hand").lastRunAt).toBeNull();
  });
});

// --- Task 8.2: starvation bound, lastRunAt and timestamp guarantees ---------

const BUDGET = FRAME_SCHEDULER.FRAME_INFERENCE_BUDGET_MS;
const MAX_SKIPS = FRAME_SCHEDULER.MAX_CONSECUTIVE_MODEL_SKIPS;
const OVER_BUDGET = BUDGET + 5;
const BOTH: TrackingModel[] = ["face", "hand"];

interface Call {
  tick: number;
  model: TrackingModel;
  ts: number;
}

/**
 * Harness with a settable clock, per-model inference cost and runner status.
 * Every `step` delivers a new camera frame and ticks once.
 */
function harness() {
  let time = 1000;
  let tickIndex = 0;
  const source = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
  const cost: Record<TrackingModel, number> = { hand: 0, face: 0 };
  const status: Record<TrackingModel, ProcessFrameStatus> = { hand: "ran", face: "ran" };
  const calls: Call[] = [];
  const run = (model: TrackingModel, ts: number): ProcessFrameStatus => {
    calls.push({ tick: tickIndex, model, ts });
    time += cost[model];
    return status[model];
  };
  const scheduler = createFrameScheduler({ now: () => time });
  let cadence: ModelCadence = { faceHz: 15, handHz: 30 };
  /** Moves the clock by `ms` (may be 0 or negative) and delivers a new camera frame. */
  const step = (ms: number, models: readonly TrackingModel[] = BOTH) => {
    time += ms;
    source.currentTime += 1;
    tickIndex += 1;
    const r = scheduler.tick({ source, models, cadence, run });
    // Copy: the result object is reused between ticks.
    return { now: r.now, hand: { ...r.hand }, face: { ...r.face } };
  };
  return {
    scheduler,
    cost,
    status,
    calls,
    step,
    setCadence: (c: ModelCadence) => (cadence = c),
    setTime: (t: number) => (time = t),
  };
}

/** Longest run of consecutive `budget-skipped` outcomes for one model. */
function longestSkipRun(statuses: readonly string[]): number {
  let longest = 0;
  let current = 0;
  for (const s of statuses) {
    current = s === "budget-skipped" ? current + 1 : 0;
    longest = Math.max(longest, current);
  }
  return longest;
}

describe("frame scheduler starvation bound (Requirement 4.5)", () => {
  // 70 ms per frame is above both intervals (1000/15 and 1000/30), so both models are due every tick.
  const FRAME_MS = 70;

  it("forces face at least once every MAX_CONSECUTIVE_MODEL_SKIPS + 1 due ticks when hand always exhausts the budget", () => {
    const h = harness();
    h.cost.hand = OVER_BUDGET;
    const face: string[] = [];
    const hand: string[] = [];
    for (let i = 0; i < 60; i++) {
      const r = h.step(FRAME_MS);
      face.push(r.face.status);
      hand.push(r.hand.status);
      expect(h.scheduler.getModelState("face").consecutiveSkips).toBeLessThanOrEqual(MAX_SKIPS);
    }
    expect(longestSkipRun(face)).toBe(MAX_SKIPS);
    // Every window of MAX_SKIPS + 1 due ticks contains a face run.
    for (let i = 0; i + MAX_SKIPS < face.length; i++) {
      expect(face.slice(i, i + MAX_SKIPS + 1)).toContain("ran");
    }
    // Face is cheap, so the forced face run never pushes hand over the budget.
    expect(hand.every((s) => s === "ran")).toBe(true);
  });

  it("forced face runs first and is flagged as forced", () => {
    const h = harness();
    h.cost.hand = OVER_BUDGET;
    for (let i = 0; i < MAX_SKIPS; i++) h.step(FRAME_MS);
    const before = h.calls.length;
    const r = h.step(FRAME_MS);
    expect(r.face).toMatchObject({ status: "ran", forced: true });
    expect(r.hand).toMatchObject({ status: "ran", forced: false });
    expect(h.calls.slice(before).map((c) => c.model)).toEqual(["face", "hand"]);
  });

  it("applies the same bound to hand when a forced face run exhausts the budget", () => {
    const h = harness();
    h.cost.hand = OVER_BUDGET;
    h.cost.face = OVER_BUDGET;
    const face: string[] = [];
    const hand: string[] = [];
    for (let i = 0; i < 60; i++) {
      const r = h.step(FRAME_MS);
      face.push(r.face.status);
      hand.push(r.hand.status);
      expect(h.calls.filter((c) => c.tick === i + 1)).toHaveLength(1);
    }
    // The forced face run pre-empts hand, so hand is budget-skipped at least once.
    expect(hand).toContain("budget-skipped");
    expect(longestSkipRun(face)).toBeLessThanOrEqual(MAX_SKIPS);
    expect(longestSkipRun(hand)).toBeLessThanOrEqual(MAX_SKIPS);
  });

  it("runs both models, hand first, when both reach the cap in the same tick", () => {
    const h = harness();
    h.cost.hand = OVER_BUDGET;
    // Face reaches the cap through budget skips.
    for (let i = 0; i < MAX_SKIPS; i++) expect(h.step(FRAME_MS).face.status).toBe("budget-skipped");
    // Forced face calls that do not complete keep face at the cap and push hand to it.
    h.status.face = "not-loaded";
    h.cost.face = OVER_BUDGET;
    for (let i = 0; i < MAX_SKIPS; i++) {
      const r = h.step(FRAME_MS);
      expect(r.face).toMatchObject({ status: "not-loaded", forced: true });
      expect(r.hand.status).toBe("budget-skipped");
    }
    expect(h.scheduler.getModelState("face").consecutiveSkips).toBe(MAX_SKIPS);
    expect(h.scheduler.getModelState("hand").consecutiveSkips).toBe(MAX_SKIPS);

    h.status.face = "ran";
    const before = h.calls.length;
    const r = h.step(FRAME_MS);
    expect(r.hand).toMatchObject({ status: "ran", forced: true });
    expect(r.face).toMatchObject({ status: "ran", forced: true });
    const tickCalls = h.calls.slice(before);
    expect(tickCalls.map((c) => c.model)).toEqual(["hand", "face"]);
    expect(tickCalls[1]!.ts).toBeGreaterThan(tickCalls[0]!.ts);
    expect(h.scheduler.getModelState("hand").consecutiveSkips).toBe(0);
    expect(h.scheduler.getModelState("face").consecutiveSkips).toBe(0);
  });

  it("does not budget-check a single required model, however slow it is", () => {
    const h = harness();
    h.cost.hand = OVER_BUDGET * 10;
    for (let i = 0; i < 10; i++) expect(h.step(FRAME_MS, ["hand"]).hand.status).toBe("ran");
  });

  it("clears the skip counter when a model stops being required", () => {
    const h = harness();
    h.cost.hand = OVER_BUDGET;
    h.step(FRAME_MS);
    expect(h.scheduler.getModelState("face").consecutiveSkips).toBe(1);
    h.step(FRAME_MS, ["hand"]);
    expect(h.scheduler.getModelState("face").consecutiveSkips).toBe(0);
  });
});

describe("frame scheduler lastRunAt (Requirements 4.5, 4.6)", () => {
  it("keeps a budget-skipped model's lastRunAt and runs it on the next frame even inside its interval", () => {
    const h = harness();
    const first = h.step(0);
    expect(first.face.status).toBe("ran");
    const faceRanAt = h.scheduler.getModelState("face").lastRunAt;
    expect(faceRanAt).toBe(first.now);

    h.cost.hand = OVER_BUDGET;
    expect(h.step(70).face.status).toBe("budget-skipped");
    expect(h.scheduler.getModelState("face").lastRunAt).toBe(faceRanAt);

    // The previous tick started 25 ms of hand inference ago; 5 ms more keeps hand inside its
    // 33 ms interval, while face is still overdue from its old lastRunAt.
    const next = h.step(5);
    expect(next.hand.status).toBe("not-due");
    expect(next.face).toMatchObject({ status: "ran", forced: false });
    expect(h.scheduler.getModelState("face").lastRunAt).toBe(next.now);
    expect(h.scheduler.getModelState("face").consecutiveSkips).toBe(0);
  });

  it.each<ProcessFrameStatus>(["busy", "not-loaded", "paused", "disposed", "stale-timestamp"])(
    "does not advance lastRunAt or reset skips for runner status %s",
    (runnerStatus) => {
      const h = harness();
      h.step(0);
      const handRanAt = h.scheduler.getModelState("hand").lastRunAt;
      h.status.hand = runnerStatus;
      for (let i = 0; i < 3; i++) {
        // 1 ms apart: only still due because lastRunAt did not move.
        const r = h.step(i === 0 ? 40 : 1, ["hand"]);
        expect(r.hand.status).toBe(runnerStatus);
        expect(h.scheduler.getModelState("hand").lastRunAt).toBe(handRanAt);
      }

      // Face keeps its skip count through a non-"ran" forced call.
      const f = harness();
      f.cost.hand = OVER_BUDGET;
      for (let i = 0; i < MAX_SKIPS; i++) f.step(70);
      f.status.face = runnerStatus;
      expect(f.step(70).face.status).toBe(runnerStatus);
      expect(f.scheduler.getModelState("face").consecutiveSkips).toBe(MAX_SKIPS);
    },
  );

  it("follows cadence changes mid-run against the existing lastRunAt", () => {
    const h = harness();
    h.step(0, ["hand"]);
    h.setCadence({ faceHz: 15, handHz: 10 });
    expect(h.step(50, ["hand"]).hand.status).toBe("not-due");
    expect(h.step(50, ["hand"]).hand.status).toBe("ran");

    h.setCadence({ faceHz: 15, handHz: 0 });
    expect(h.step(1000, ["hand"]).hand.status).toBe("not-due");
    h.setCadence({ faceHz: 15, handHz: Number.NaN });
    expect(h.step(1000, ["hand"]).hand.status).toBe("not-due");

    // Raising the cadence makes an overdue model due at once.
    h.setCadence({ faceHz: 15, handHz: 60 });
    expect(h.step(20, ["hand"]).hand.status).toBe("ran");
    expect(h.step(10, ["hand"]).hand.status).toBe("not-due");
    expect(h.step(7, ["hand"]).hand.status).toBe("ran");
  });
});

describe("frame scheduler timestamps (design step 4)", () => {
  function expectStrictlyIncreasingPerModelAndUniquePerTick(calls: readonly Call[]): void {
    for (const model of BOTH) {
      const ts = calls.filter((c) => c.model === model).map((c) => c.ts);
      for (let i = 1; i < ts.length; i++) expect(ts[i]!).toBeGreaterThan(ts[i - 1]!);
    }
    const ticks = new Set(calls.map((c) => c.tick));
    for (const tick of ticks) {
      const ts = calls.filter((c) => c.tick === tick).map((c) => c.ts);
      expect(new Set(ts).size).toBe(ts.length);
    }
  }

  // A frozen or backward clock leaves models not due by cadence; `reset()` (the resume
  // path) makes them due again while keeping each instance's timestamp sequence.
  it("stays strictly increasing per instance with a frozen clock and zero-cost inference", () => {
    const h = harness();
    for (let i = 0; i < 20; i++) {
      h.scheduler.reset();
      h.step(0);
    }
    expect(h.calls).toHaveLength(40);
    expectStrictlyIncreasingPerModelAndUniquePerTick(h.calls);
  });

  it("stays strictly increasing per instance when the clock jumps backward", () => {
    const h = harness();
    for (let i = 0; i < 5; i++) h.step(70);
    h.setTime(10); // far behind every issued timestamp
    for (let i = 0; i < 5; i++) {
      if (i === 0) h.scheduler.reset();
      h.step(70);
    }
    h.setTime(-500);
    for (let i = 0; i < 5; i++) {
      h.scheduler.reset();
      h.step(-3);
    }
    expect(h.calls).toHaveLength(30);
    expectStrictlyIncreasingPerModelAndUniquePerTick(h.calls);
  });

  it("never shares a timestamp between the two calls of one tick, in either order", () => {
    const h = harness();
    // Hand costs over budget, face costs nothing: when face is forced first, hand starts
    // at the exact clock value face received and must be bumped.
    h.cost.hand = OVER_BUDGET;
    h.setCadence({ faceHz: 1e6, handHz: 1e6 });
    for (let i = 0; i < 12; i++) h.step(1);
    // Face was forced first at least once, so both call orders are covered.
    const firstPerTick = new Map<number, TrackingModel>();
    for (const c of h.calls) if (!firstPerTick.has(c.tick)) firstPerTick.set(c.tick, c.model);
    expect(new Set(firstPerTick.values())).toEqual(new Set(["hand", "face"]));
    expectStrictlyIncreasingPerModelAndUniquePerTick(h.calls);
  });

  it("keeps advancing the timestamp after a non-ran call", () => {
    const h = harness();
    h.step(0, ["hand"]);
    const issued = h.scheduler.getModelState("hand").lastTimestamp!;
    h.status.hand = "busy";
    h.setTime(issued - 100); // clock behind the issued timestamp
    h.scheduler.reset();
    expect(h.step(0, ["hand"]).hand.status).toBe("busy");
    expect(h.scheduler.getModelState("hand").lastTimestamp).toBeGreaterThan(issued);
    expectStrictlyIncreasingPerModelAndUniquePerTick(h.calls);
  });
});
