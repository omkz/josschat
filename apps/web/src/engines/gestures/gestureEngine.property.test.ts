/**
 * Feature: m1-local-ar-playground, Property 2: Gesture hysteresis emits at most
 * one start per hold period under oscillation, independent per hand.
 *
 * **Validates: Requirements 5.5, 5.2**
 *
 * (a) Single hold: arbitrary score traces that oscillate around the enter and
 *     exit thresholds, with strictly increasing timestamps and arbitrary
 *     thresholds/hold durations, are fed through `stepPoseHold`. An independent
 *     observer tracks how long the raw signal has been at/above enter and below
 *     exit, and checks every transition against those runs.
 * (b) Engine: 1-3 hands with landmark fixtures blended between pose shapes
 *     (so pose scores sweep continuously across the thresholds), fresh and
 *     stale (reused) observations, fed through `stepGestures`. Every
 *     (hand, pose) event stream obeys the same bounds, and each hand's events
 *     are unchanged when the other hands are removed or replaced.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NormalizedPoint, TrackedHandObservation } from "../tracking/types";
import {
  DEFAULT_HYSTERESIS_CONFIG,
  createGestureState,
  stepGestures,
  stepPoseHold,
  type GestureEvent,
  type GestureInput,
  type HysteresisConfig,
  type PoseHold,
} from "./gestureEngine";
import { SCORED_POSES, type ScoredPose } from "./poseClassifier";

// ---------------------------------------------------------------------------
// (a) Single-hold level
// ---------------------------------------------------------------------------

interface HoldParams {
  readonly enter: number;
  readonly exit: number;
  readonly minHoldMs: number;
  readonly exitHoldMs: number;
}

type Band = "aroundEnter" | "aroundExit" | "between" | "high" | "low" | "wide";

const holdParamsArb: fc.Arbitrary<HoldParams> = fc.oneof(
  fc.constant<HoldParams>({
    enter: DEFAULT_HYSTERESIS_CONFIG.enterThreshold.openPalm,
    exit: DEFAULT_HYSTERESIS_CONFIG.exitThreshold.openPalm,
    minHoldMs: DEFAULT_HYSTERESIS_CONFIG.minHoldMs,
    exitHoldMs: DEFAULT_HYSTERESIS_CONFIG.exitHoldMs,
  }),
  fc
    .record({
      enter: fc.double({ min: 0.3, max: 0.95, noNaN: true }),
      gap: fc.double({ min: 0.01, max: 0.4, noNaN: true }),
      minHoldMs: fc.integer({ min: 0, max: 400 }),
      exitHoldMs: fc.integer({ min: 0, max: 400 }),
    })
    .map(({ enter, gap, minHoldMs, exitHoldMs }) => ({ enter, exit: Math.max(0, enter - gap), minHoldMs, exitHoldMs })),
);

/** Map a unit seed to a score inside the band (bands straddle the thresholds). */
function scoreFor(band: Band, seed: number, p: HoldParams): number {
  switch (band) {
    case "aroundEnter":
      return p.enter - 0.05 + seed * 0.1;
    case "aroundExit":
      return p.exit - 0.05 + seed * 0.1;
    case "between":
      return p.exit + seed * (p.enter - p.exit);
    case "high":
      return p.enter + seed * (1 - p.enter);
    case "low":
      return seed * p.exit;
    case "wide":
      return seed;
  }
}

interface Segment {
  readonly band: Band;
  readonly samples: ReadonlyArray<{ readonly dt: number; readonly seed: number }>;
}

const segmentArb: fc.Arbitrary<Segment> = fc.record({
  band: fc.constantFrom<Band>("aroundEnter", "aroundExit", "between", "high", "high", "low", "low", "wide"),
  samples: fc.array(
    fc.record({
      dt: fc.oneof(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 400 })),
      seed: fc.double({ min: 0, max: 1, noNaN: true }),
    }),
    { minLength: 1, maxLength: 25 },
  ),
});

describe("Property 2a: stepPoseHold hysteresis under oscillation", () => {
  it("alternates start/end, starts only after a full enter hold, ends only after a full exit hold", () => {
    let totalStarts = 0;
    let totalEnds = 0;
    fc.assert(
      fc.property(
        holdParamsArb,
        fc.integer({ min: 0, max: 10_000 }),
        fc.array(segmentArb, { minLength: 1, maxLength: 12 }),
        (p, t0, segments) => {
          let hold: PoseHold = { active: false, pendingSince: null };
          let t = t0;
          // Observer state, derived from the raw signal only.
          let active = false;
          let aboveEnterSince: number | null = null;
          let belowExitSince: number | null = null;
          let lastStart: number | null = null;
          let lastEnd: number | null = null;

          for (const seg of segments) {
            for (const { dt, seed } of seg.samples) {
              t += dt;
              const score = scoreFor(seg.band, seed, p);
              aboveEnterSince = score >= p.enter ? (aboveEnterSince ?? t) : null;
              belowExitSince = score < p.exit ? (belowExitSince ?? t) : null;

              const r = stepPoseHold(hold, score, t, p.enter, p.exit, p.minHoldMs, p.exitHoldMs);
              hold = r.hold;

              const shouldStart = !active && aboveEnterSince !== null && t - aboveEnterSince >= p.minHoldMs;
              const shouldEnd = active && belowExitSince !== null && t - belowExitSince >= p.exitHoldMs;
              const expected = shouldStart ? "start" : shouldEnd ? "end" : null;
              expect(r.transition).toBe(expected);

              if (r.transition === "start") {
                totalStarts++;
                // At most one start per hold period: an end separates consecutive starts,
                // and they are at least one exit hold plus one enter hold apart.
                if (lastStart !== null) {
                  expect(lastEnd).not.toBeNull();
                  expect(lastEnd!).toBeGreaterThan(lastStart);
                  expect(t - lastStart).toBeGreaterThanOrEqual(p.minHoldMs + p.exitHoldMs);
                }
                lastStart = t;
                active = true;
              } else if (r.transition === "end") {
                totalEnds++;
                expect(lastStart).not.toBeNull();
                lastEnd = t;
                active = false;
              }
              expect(hold.active).toBe(active);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
    // Coverage guard: the generator actually exercises both transitions.
    expect(totalStarts).toBeGreaterThan(0);
    expect(totalEnds).toBeGreaterThan(0);
  });

  it("never starts while the score only oscillates strictly between exit and enter", () => {
    fc.assert(
      fc.property(
        holdParamsArb,
        fc.array(fc.record({ dt: fc.integer({ min: 1, max: 200 }), seed: fc.double({ min: 0, max: 1, noNaN: true }) }), {
          minLength: 1,
          maxLength: 100,
        }),
        (p, samples) => {
          let hold: PoseHold = { active: false, pendingSince: null };
          let t = 0;
          for (const { dt, seed } of samples) {
            t += dt;
            // Strictly inside [exit, enter): never meets the enter threshold.
            const score = p.exit + seed * (p.enter - p.exit) * 0.999;
            const r = stepPoseHold(hold, score, t, p.enter, p.exit, p.minHoldMs, p.exitHoldMs);
            hold = r.hold;
            expect(r.transition).toBeNull();
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// (b) Engine level, 1-3 hands
// ---------------------------------------------------------------------------

/** Synthetic hand in palm units (wrist at origin, fingers along +y), same geometry as the unit tests. */
interface Shape {
  readonly fingers: readonly [boolean, boolean, boolean, boolean];
  readonly thumbOut: boolean;
}
const MCP: ReadonlyArray<readonly [number, number]> = [
  [-0.3, 0.95],
  [0, 1],
  [0.25, 0.95],
  [0.48, 0.85],
];
function handPoints(shape: Shape): NormalizedPoint[] {
  const local: Array<[number, number]> = Array.from({ length: 21 }, () => [0, 0] as [number, number]);
  local[1] = [-0.2, 0.2];
  local[2] = [-0.4, 0.4];
  local[3] = shape.thumbOut ? [-0.55, 0.6] : [-0.15, 0.5];
  local[4] = shape.thumbOut ? [-0.7, 0.8] : [0.1, 0.55];
  MCP.forEach(([mx, my], f) => {
    const base = 5 + f * 4;
    local[base] = [mx, my];
    if (shape.fingers[f]) {
      local[base + 1] = [mx, my + 0.45];
      local[base + 2] = [mx, my + 0.73];
      local[base + 3] = [mx, my + 0.98];
    } else {
      local[base + 1] = [mx, my + 0.35];
      local[base + 2] = [mx, my + 0.1];
      local[base + 3] = [mx * 0.8, 0.6];
    }
  });
  const scale = 0.2;
  return local.map(([x, y]) => ({ x: 0.5 + x * scale, y: 0.7 - y * scale, z: 0 }));
}
const SHAPES: readonly NormalizedPoint[][] = [
  handPoints({ fingers: [true, true, true, true], thumbOut: true }), // open palm
  handPoints({ fingers: [false, false, false, false], thumbOut: false }), // fist
  handPoints({ fingers: [true, true, true, true], thumbOut: false }), // shield pose
  handPoints({ fingers: [true, true, false, false], thumbOut: false }), // victory
  handPoints({ fingers: [true, false, false, false], thumbOut: true }), // pointing (none)
];
function blend(a: readonly NormalizedPoint[], b: readonly NormalizedPoint[], w: number): NormalizedPoint[] {
  return a.map((p, i) => {
    const q = b[i]!;
    return { x: p.x + (q.x - p.x) * w, y: p.y + (q.y - p.y) * w, z: 0 };
  });
}

/** One hand's sample in one frame: absent, a stale reuse of its previous observation, or a fresh blend. */
type HandSample =
  | { readonly kind: "absent" }
  | { readonly kind: "stale" }
  | { readonly kind: "fresh"; readonly from: number; readonly to: number; readonly w: number };

const handSampleArb: fc.Arbitrary<HandSample> = fc.oneof(
  { weight: 1, arbitrary: fc.constant<HandSample>({ kind: "absent" }) },
  { weight: 1, arbitrary: fc.constant<HandSample>({ kind: "stale" }) },
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("fresh" as const),
      from: fc.integer({ min: 0, max: SHAPES.length - 1 }),
      to: fc.integer({ min: 0, max: SHAPES.length - 1 }),
      w: fc.oneof(fc.constantFrom(0, 1), fc.double({ min: 0, max: 1, noNaN: true })),
    }),
  },
);

const HAND_IDS = [1, 2, 3] as const;
type HandTrace = ReadonlyArray<HandSample>;

interface Scenario {
  readonly dts: readonly number[];
  readonly traces: readonly HandTrace[]; // one per hand id in HAND_IDS order (2-3 hands)
}

const scenarioArb: fc.Arbitrary<Scenario> = fc
  .record({ frames: fc.integer({ min: 1, max: 60 }), hands: fc.integer({ min: 2, max: 3 }) })
  .chain(({ frames, hands }) =>
    fc.record({
      dts: fc.array(fc.oneof(fc.integer({ min: 1, max: 40 }), fc.integer({ min: 1, max: 300 })), {
        minLength: frames,
        maxLength: frames,
      }),
      traces: fc.array(fc.array(handSampleArb, { minLength: frames, maxLength: frames }), {
        minLength: hands,
        maxLength: hands,
      }),
    }),
  );

/**
 * Runs `stepGestures` over the scenario, including only the hands whose index
 * is in `include`. Fresh observations carry `lastSeenAt === now`; stale ones
 * repeat the hand's previous observation object.
 */
function runScenario(s: Scenario, include: readonly number[], config: HysteresisConfig): GestureEvent[] {
  let state = createGestureState();
  const prevObs = new Map<number, TrackedHandObservation>();
  const events: GestureEvent[] = [];
  let now = 0;
  s.dts.forEach((dt, f) => {
    now += dt;
    const hands: TrackedHandObservation[] = [];
    for (const h of include) {
      const sample = s.traces[h]![f]!;
      const handId = HAND_IDS[h]!;
      if (sample.kind === "absent") continue;
      let obs = prevObs.get(handId);
      if (sample.kind === "fresh" || obs === undefined) {
        const fresh = sample.kind === "fresh" ? sample : { from: 0, to: 0, w: 0 };
        const points = blend(SHAPES[fresh.from]!, SHAPES[fresh.to]!, fresh.w);
        obs = {
          handId,
          landmarks: points,
          smoothed: points,
          handedness: { categoryName: "Right", score: 0.9 },
          lastSeenAt: now,
        };
        prevObs.set(handId, obs);
      }
      hands.push(obs);
    }
    const input: GestureInput = { hands, face: null, activeEffect: "spell", fireballState: "idle", fireballLock: null };
    const r = stepGestures(state, input, now, config);
    state = r.state;
    events.push(...r.events);
  });
  return events;
}

const configArb: fc.Arbitrary<HysteresisConfig> = fc.oneof(
  fc.constant(DEFAULT_HYSTERESIS_CONFIG),
  fc
    .record({
      enter: fc.double({ min: 0.55, max: 0.9, noNaN: true }),
      gap: fc.double({ min: 0.05, max: 0.4, noNaN: true }),
      minHoldMs: fc.integer({ min: 0, max: 300 }),
      exitHoldMs: fc.integer({ min: 0, max: 300 }),
    })
    .map(({ enter, gap, minHoldMs, exitHoldMs }) => {
      const per = (v: number): Record<ScoredPose, number> => ({ openPalm: v, fist: v, victory: v, shieldPose: v });
      return { enterThreshold: per(enter), exitThreshold: per(enter - gap), minHoldMs, exitHoldMs };
    }),
);

describe("Property 2b: stepGestures hysteresis is bounded and independent per hand", () => {
  it("bounds each (hand, pose) stream and keeps hands independent of each other", () => {
    let totalStarts = 0;
    let totalEnds = 0;
    fc.assert(
      fc.property(scenarioArb, configArb, (s, config) => {
        const all = s.traces.map((_, i) => i);
        const full = runScenario(s, all, config);

        for (const pose of SCORED_POSES) {
          for (const h of all) {
            const handId = HAND_IDS[h]!;
            let active = false;
            let lastStart: number | null = null;
            for (const e of full) {
              if (e.type === "hand-lost" || e.handId !== handId || e.pose !== pose) continue;
              if (e.type === "gesture-start") {
                totalStarts++;
                expect(active).toBe(false);
                if (lastStart !== null) {
                  expect(e.now - lastStart).toBeGreaterThanOrEqual(config.minHoldMs + config.exitHoldMs);
                }
                lastStart = e.now;
                active = true;
              } else {
                totalEnds++;
                expect(active).toBe(true);
                active = false;
              }
            }
          }
        }

        for (const h of all) {
          const handId = HAND_IDS[h]!;
          const own = full.filter((e) => e.handId === handId);
          // Removing every other hand leaves this hand's events unchanged.
          expect(runScenario(s, [h], config).filter((e) => e.handId === handId)).toEqual(own);
          // Replacing every other hand's trace (here: reversed frames) leaves them unchanged too.
          const altered: Scenario = {
            dts: s.dts,
            traces: s.traces.map((tr, i) => (i === h ? tr : [...tr].reverse())),
          };
          const alteredEvents = runScenario(altered, all, config).filter((e) => e.handId === handId);
          expect(alteredEvents).toEqual(own);
        }
      }),
      { numRuns: 200 },
    );
    // Coverage guard: the generator actually exercises both transitions.
    expect(totalStarts).toBeGreaterThan(0);
    expect(totalEnds).toBeGreaterThan(0);
  });
});
