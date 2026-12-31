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

    // M4.3 O2: 30 ms after its last run the hand is inside the cadence slack and due again.
    // With fast hand inference the face fits the budget and runs unforced on the next frame,
    // still overdue from its old lastRunAt.
    h.cost.hand = 0;
    const next = h.step(5);
    expect(next.hand.status).toBe("ran");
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

describe("frame scheduler frame identity (M4.3 O1)", () => {
  it("runs a model at most once per Video_Frame, even when currentTime advances every tick", () => {
    const { scheduler, source, run, calls, clock } = setup();
    const cadence: ModelCadence = { faceHz: 120, handHz: 120 };
    for (let i = 0; i < 12; i++) {
      clock.advance(10);
      source.currentTime += 0.01;
      // A new camera frame every third tick.
      scheduler.tick({ source, models: ["hand"], cadence, run, frameId: Math.floor(i / 3) + 1 });
    }
    expect(calls).toHaveLength(4);
  });

  it("keeps a budget-skipped model due on the same frame at the next tick", () => {
    const ran: TrackingModel[] = [];
    let time = 0;
    const sched = createFrameScheduler({ now: () => time });
    const runner = (m: TrackingModel): ProcessFrameStatus => {
      ran.push(m);
      if (m === "hand") time += OVER_BUDGET;
      return "ran";
    };
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const cad: ModelCadence = { faceHz: 15, handHz: 30 };
    expect(sched.tick({ source: src, models: BOTH, cadence: cad, run: runner, frameId: 1 }).face.status).toBe("budget-skipped");
    time += 5;
    // Same frame id: the hand already processed it, the face has not.
    const next = sched.tick({ source: src, models: BOTH, cadence: cad, run: runner, frameId: 1 });
    expect(next.newFrame).toBe(false);
    expect(next.hand.status).toBe("no-frame");
    expect(next.face.status).toBe("ran");
    expect(ran).toEqual(["hand", "face"]);
  });

  it("does not count a runner status other than ran as processing the frame", () => {
    let status: ProcessFrameStatus = "not-loaded";
    const sched = createFrameScheduler({ now: () => 0 });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const run = (): ProcessFrameStatus => status;
    expect(sched.tick({ source: src, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run, frameId: 1 }).hand.status).toBe("not-loaded");
    status = "ran";
    expect(sched.tick({ source: src, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run, frameId: 1 }).hand.status).toBe("ran");
  });

  it("falls back to the currentTime detector without a frame id, and needs current data with one", () => {
    const { scheduler, source, run, calls, nextFrame } = setup();
    scheduler.tick({ source, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run, frameId: null });
    nextFrame(40);
    scheduler.tick({ source, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run });
    expect(calls).toHaveLength(2);
    const blank = { currentTime: 0, readyState: HAVE_CURRENT_DATA - 1 };
    const s = createFrameScheduler({ now: () => 0 });
    expect(s.tick({ source: blank, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run, frameId: 3 }).hand.status).toBe("no-frame");
  });

  it("reset forgets processed frame ids, so a restarted clock's frame 1 is new", () => {
    const { scheduler, source, run, calls, clock } = setup();
    scheduler.tick({ source, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run, frameId: 1 });
    scheduler.reset();
    clock.advance(5);
    scheduler.tick({ source, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run, frameId: 1 });
    expect(calls).toHaveLength(2);
  });
});

describe("frame scheduler cadence (M4.3 O2)", () => {
  /** 60 Hz ticks with a 60 FPS camera whose frames are captured `delayMs` before each tick. */
  function simulate(options: { ticks: number; handHz: number; jitterMs?: (i: number) => number; frameTime?: (i: number, tickAt: number) => number }) {
    let time = 1000;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    let runs = 0;
    for (let i = 0; i < options.ticks; i++) {
      time = 1000 + i * (1000 / 60) + (options.jitterMs?.(i) ?? 0);
      src.currentTime += 1 / 60;
      const ft = options.frameTime ? options.frameTime(i, time) : time - 5;
      const r = sched.tick({
        source: src,
        models: ["hand"],
        cadence: { faceHz: 15, handHz: options.handHz },
        run: () => "ran",
        frameId: i + 1,
        frameTime: { frameTimeMs: ft },
      });
      if (r.hand.status === "ran") runs += 1;
    }
    return { runs, sched };
  }

  it("reaches a 30 Hz target on a jittered 60 Hz tick grid (the 20 Hz drift)", () => {
    // Every other tick arrives 0.2 ms early: the M1 rule then waited for every third tick.
    const { runs } = simulate({ ticks: 600, handHz: 30, jitterMs: (i) => (i % 2 === 0 ? -0.2 : 0.3) });
    expect(runs).toBeGreaterThanOrEqual(0.9 * 300);
    expect(runs).toBeLessThanOrEqual(301);
  });

  it("keeps the 20 and 15 Hz tier targets within 10% and never above them", () => {
    for (const hz of [20, 15]) {
      const { runs } = simulate({ ticks: 600, handHz: hz, jitterMs: (i) => ((i * 7) % 5) * 0.3 - 0.6 });
      expect(runs, `${hz} Hz`).toBeGreaterThanOrEqual(0.9 * hz * 10);
      expect(runs, `${hz} Hz`).toBeLessThanOrEqual(hz * 10 + 1);
    }
  });

  it("estimates a missing Frame_Time from the last valid one plus elapsed tick time, and counts it", () => {
    let time = 20;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const tick = (frameId: number, frameTimeMs: number) =>
      sched.tick({ source: src, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run: () => "ran", frameId, frameTime: { frameTimeMs } });
    expect(tick(1, 10).cadenceSource).toBe("frame");
    time = 36.7;
    // Estimate 10 + 16.7: below the 25 ms threshold of the 30 Hz slack, so not due.
    const estimated = tick(2, Number.NaN);
    expect(estimated.cadenceSource).toBe("estimated");
    expect(estimated.hand.status).toBe("not-due");
    time = 53.3;
    // Estimate 10 + 33.3: due on the Frame_Time origin.
    expect(tick(3, Number.NaN).hand.status).toBe("ran");
    expect(sched.getCadenceFallbacks()).toBe(2);
    time = 100;
    expect(tick(4, 90).hand.status).toBe("ran");
    // Before any cadence time is known the tick time is used: the first run is due anyway.
    sched.reset();
    time = 200;
    expect(tick(1, Number.NaN)).toMatchObject({ cadenceSource: "tick", hand: { status: "ran" } });
    time = 216;
    expect(tick(2, Number.NaN).hand.status).toBe("not-due");
    expect(sched.getCadenceFallbacks()).toBe(4);
    // Without frame identity the tick time is the normal source, not a fallback.
    sched.tick({ source: { currentTime: 1, readyState: HAVE_CURRENT_DATA }, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run: () => "ran" });
    expect(sched.getCadenceFallbacks()).toBe(4);
  });

  it("never runs early on a frame time that goes backward", () => {
    let time = 0;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const statuses: string[] = [];
    const frameTimes = [0, 40, 5, 6, 7, 70];
    frameTimes.forEach((ft, i) => {
      // Ticks come after every capture, as in the browser.
      time = 100 + i * 10;
      const r = sched.tick({ source: src, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run: () => "ran", frameId: i + 1, frameTime: { frameTimeMs: ft } });
      statuses.push(r.hand.status);
    });
    // Runs at 0 and 40; 5, 6 and 7 are clamped to 40 and not due; 70 is due again.
    expect(statuses).toEqual(["ran", "ran", "not-due", "not-due", "not-due", "ran"]);
  });

  it("does not replay missed runs after a stall", () => {
    let time = 0;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const at = (ms: number, frameId: number) => {
      time = ms;
      return sched.tick({ source: src, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run: () => "ran", frameId, frameTime: { frameTimeMs: ms } }).hand.status;
    };
    expect(at(0, 1)).toBe("ran");
    // A 500 ms stall, then 60 FPS frames: one run, then the normal 30 Hz rhythm.
    expect(at(500, 2)).toBe("ran");
    expect(at(516.7, 3)).toBe("not-due");
    expect(at(533.3, 4)).toBe("ran");
  });
});


describe("frame scheduler missing Frame_Time (M4.3 Requirement 3.5 regression)", () => {
  it("keeps the 15 Hz run intervals when a 30 FPS frame lacks its capture time", () => {
    // Capture every 33.3 ms, presented 25 ms later; frame 2 has no capture time.
    // Substituting its presentation time (58.3 ms) made it due early: runs at 0, 33.3, 133.3 ms.
    let time = 0;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const runCaptures: number[] = [];
    for (let i = 0; i < 9; i++) {
      const capture = (i * 1000) / 30;
      time = capture + 25;
      src.currentTime = time / 1000;
      const r = sched.tick({
        source: src,
        models: ["hand"],
        cadence: { faceHz: 15, handHz: 15 },
        run: () => "ran",
        frameId: i + 1,
        frameTime: { frameTimeMs: i === 1 ? Number.NaN : capture },
      });
      if (r.hand.status === "ran") runCaptures.push(capture);
    }
    expect(runCaptures.map((t) => Math.round(t * 10) / 10)).toEqual([0, 66.7, 133.3, 200, 266.7]);
    const interval = 1000 / 15;
    for (let i = 1; i < runCaptures.length; i++) {
      expect(runCaptures[i]! - runCaptures[i - 1]!, `interval ${i}`).toBeCloseTo(interval, 6);
    }
  });
});


describe("frame scheduler first cadence time (M4.3 Requirement 3.5)", () => {
  it("does not anchor the cadence on an implausibly old first Frame_Time", () => {
    let time = 1000;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const tick = (frameId: number, frameTimeMs: number) =>
      sched.tick({ source: src, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run: () => "ran", frameId, frameTime: { frameTimeMs } });
    // The first frame claims a capture 500 ms ago: the tick time anchors the cadence instead.
    expect(tick(1, 500)).toMatchObject({ cadenceSource: "tick", hand: { status: "ran" } });
    time = 1016.7;
    expect(tick(2, 1011.7).hand.status).toBe("not-due");
    time = 1033.3;
    expect(tick(3, 1028.3).hand.status).toBe("ran");
  });

  it("caps a Frame_Time after the tick time at the tick time", () => {
    let time = 1000;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const tick = (frameId: number, frameTimeMs: number) =>
      sched.tick({ source: src, models: ["hand"], cadence: { faceHz: 15, handHz: 30 }, run: () => "ran", frameId, frameTime: { frameTimeMs } });
    expect(tick(1, 995).hand.status).toBe("ran");
    time = 1016.7;
    // A frame time 900 ms in the future would otherwise make the next frames due early.
    expect(tick(2, 1900).hand.status).toBe("not-due");
    time = 1033.3;
    expect(tick(3, 1028.3).hand.status).toBe("ran");
  });
});


describe("frame scheduler capture-time outage (M4.3 Requirement 3.5 regression)", () => {
  /**
   * 30 FPS camera, 15 Hz target, ticks 25 ms after each capture (plus jitter).
   * captureTime is valid for the first second, missing for the next 5 s, then
   * valid again for 1 s. Returns the capture times of the frames that ran.
   */
  function outage(jitter: (i: number) => number): number[] {
    let time = 0;
    const sched = createFrameScheduler({ now: () => time });
    const src = { currentTime: 0, readyState: HAVE_CURRENT_DATA };
    const runs: number[] = [];
    for (let i = 0; i < 30 * 7; i++) {
      const capture = (i * 1000) / 30;
      time = capture + 25 + jitter(i);
      const missing = capture >= 1000 && capture < 6000;
      const r = sched.tick({
        source: src,
        models: ["hand"],
        cadence: { faceHz: 15, handHz: 15 },
        run: () => "ran",
        frameId: i + 1,
        frameTime: { frameTimeMs: missing ? Number.NaN : capture },
      });
      if (r.hand.status === "ran") runs.push(capture);
    }
    return runs;
  }

  const interval = 1000 / 15;

  it("keeps every run interval at 66.7 ms through a 5 s outage without jitter", () => {
    const runs = outage(() => 0);
    expect(runs.filter((t) => t >= 1000 && t < 6000)).toHaveLength(75);
    for (let i = 1; i < runs.length; i++) expect(runs[i]! - runs[i - 1]!, `interval ${i}`).toBeCloseTo(interval, 6);
  });

  it("does not freeze, run early or burst through the outage with tick jitter", () => {
    // Up to ±4 ms of tick jitter, deterministic.
    const runs = outage((i) => (((i * 37) % 9) - 4));
    const inOutage = runs.filter((t) => t >= 1000 && t < 6000).length;
    expect(inOutage).toBeGreaterThanOrEqual(Math.floor(0.9 * 75));
    expect(inOutage).toBeLessThanOrEqual(76);
    for (let i = 1; i < runs.length; i++) {
      const gap = runs[i]! - runs[i - 1]!;
      // No early run or burst: never a single camera frame apart. No freeze: never three frames apart.
      expect(gap, `interval ${i}`).toBeGreaterThanOrEqual(interval - 0.001);
      expect(gap, `interval ${i}`).toBeLessThanOrEqual(interval + 1000 / 30 + 0.001);
    }
  });
});
