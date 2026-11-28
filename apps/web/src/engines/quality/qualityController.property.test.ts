/**
 * Feature: m1-local-ar-playground, Property 3: Quality_Controller changes at
 * most one stage per cooldown period.
 *
 * **Validates: Requirements 13.2, 13.3, 13.4**
 *
 * Traces of FPS samples with non-decreasing timestamps (varied step sizes,
 * long gaps, oscillation around both thresholds) are fed one at a time through
 * `stepQuality`, optionally interleaved with window resets and manual/auto
 * switches. An independent observer tracks the below/above runs and the last
 * tier change, and checks every step against them.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  HIGHEST_TIER_INDEX,
  LOWEST_TIER_INDEX,
  QUALITY,
  STAGE_COOLDOWN_MS,
  createQualityState,
  resetQualityWindows,
  setQualityAuto,
  setQualityManual,
  stepQuality,
  type QualityState,
} from "./qualityController";

type Band = "low" | "high" | "mid" | "nearDegrade" | "nearRecover";

type Op =
  | { readonly kind: "segment"; readonly band: Band; readonly count: number; readonly dt: number; readonly fpsSeed: readonly number[] }
  | { readonly kind: "gap"; readonly ms: number }
  | { readonly kind: "reset" }
  | { readonly kind: "manual"; readonly tierIndex: number }
  | { readonly kind: "auto" };

const D = QUALITY.DEGRADE_FPS_THRESHOLD;
const R = QUALITY.RECOVER_FPS_THRESHOLD;

/** Map a unit seed in [0, 1) to an FPS value inside the band. */
function fpsFor(band: Band, seed: number): number {
  switch (band) {
    case "low":
      return seed * (D - 0.01);
    case "high":
      return R + 0.01 + seed * 60;
    case "mid":
      return D + seed * (R - D);
    case "nearDegrade":
      return D - 1 + seed * 2; // oscillates across the degrade threshold
    case "nearRecover":
      return R - 1 + seed * 2; // oscillates across the recover threshold
  }
}

const bandArb = fc.constantFrom<Band>("low", "low", "high", "high", "mid", "nearDegrade", "nearRecover");

const segmentArb: fc.Arbitrary<Op> = fc
  .record({
    band: bandArb,
    count: fc.integer({ min: 1, max: 60 }),
    dt: fc.oneof(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 50, max: 700 }), fc.integer({ min: 700, max: 4500 })),
    fpsSeed: fc.array(fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }), { minLength: 1, maxLength: 8 }),
  })
  .map((r) => ({ kind: "segment" as const, ...r }));

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 12, arbitrary: segmentArb },
  { weight: 1, arbitrary: fc.integer({ min: 1, max: 12000 }).map((ms) => ({ kind: "gap" as const, ms })) },
  { weight: 1, arbitrary: fc.constant<Op>({ kind: "reset" }) },
  {
    weight: 1,
    arbitrary: fc
      .integer({ min: HIGHEST_TIER_INDEX, max: LOWEST_TIER_INDEX })
      .map((tierIndex) => ({ kind: "manual" as const, tierIndex })),
  },
  { weight: 1, arbitrary: fc.constant<Op>({ kind: "auto" }) },
);

const traceArb = fc.record({
  start: fc.integer({ min: 0, max: 1_000_000 }),
  ops: fc.array(opArb, { minLength: 1, maxLength: 30 }),
});

interface Observer {
  /** First timestamp of the current below-threshold run since the last window restart. */
  belowStart: number | null;
  aboveStart: number | null;
  /** Timestamp of the last tier change of any kind. */
  lastChangeAt: number | null;
}

const coverage = { degrades: 0, recovers: 0, manualSteps: 0 };

function runTrace(start: number, ops: readonly Op[]): void {
  let state: QualityState = createQualityState();
  let now = start;
  const obs: Observer = { belowStart: null, aboveStart: null, lastChangeAt: null };
  const restartWindows = (): void => {
    obs.belowStart = null;
    obs.aboveStart = null;
  };

  for (const op of ops) {
    switch (op.kind) {
      case "gap":
        now += op.ms; // no sample during the gap (e.g. paused tab)
        break;
      case "reset":
        state = resetQualityWindows(state);
        restartWindows();
        break;
      case "manual": {
        const before = state.tierIndex;
        state = setQualityManual(state, op.tierIndex, now);
        expect(state.tierIndex).toBe(op.tierIndex);
        if (state.tierIndex !== before) obs.lastChangeAt = now;
        restartWindows();
        break;
      }
      case "auto": {
        const before = state.tierIndex;
        state = setQualityAuto(state);
        expect(state.tierIndex).toBe(before);
        restartWindows();
        break;
      }
      case "segment":
        for (let i = 0; i < op.count; i++) {
          now += op.dt;
          const fps = fpsFor(op.band, op.fpsSeed[i % op.fpsSeed.length] ?? 0);
          const isBelow = fps < D;
          const isAbove = fps > R;
          obs.belowStart = isBelow ? (obs.belowStart ?? now) : null;
          obs.aboveStart = isAbove ? (obs.aboveStart ?? now) : null;

          const prev = state;
          state = stepQuality(prev, { fps, now });

          // Tier index always within the table.
          expect(state.tierIndex).toBeGreaterThanOrEqual(HIGHEST_TIER_INDEX);
          expect(state.tierIndex).toBeLessThanOrEqual(LOWEST_TIER_INDEX);
          expect(state.mode).toBe(prev.mode);

          const delta = state.tierIndex - prev.tierIndex;
          if (prev.mode === "manual") {
            coverage.manualSteps++;
            expect(delta).toBe(0); // Requirement 13.7: manual mode holds the tier
          }
          if (delta === 0) continue;

          // Never skip a tier (Property 3).
          expect(Math.abs(delta)).toBe(1);
          // At most one stage change per cooldown period (Requirement 13.4).
          if (obs.lastChangeAt !== null) {
            expect(now - obs.lastChangeAt).toBeGreaterThanOrEqual(STAGE_COOLDOWN_MS);
          }
          if (delta > 0) {
            // Degrade needs a full below-threshold window (Requirement 13.2).
            expect(isBelow).toBe(true);
            expect(obs.belowStart).not.toBeNull();
            expect(now - (obs.belowStart ?? now)).toBeGreaterThanOrEqual(QUALITY.DEGRADE_WINDOW_MS);
            coverage.degrades++;
          } else {
            // Recover needs a full above-threshold window (Requirement 13.3).
            expect(isAbove).toBe(true);
            expect(obs.aboveStart).not.toBeNull();
            expect(now - (obs.aboveStart ?? now)).toBeGreaterThanOrEqual(QUALITY.RECOVER_WINDOW_MS);
            coverage.recovers++;
          }
          obs.lastChangeAt = now;
          restartWindows(); // a new change needs a fresh full window
        }
        break;
    }
  }
}

describe("Property 3: Quality_Controller changes at most one stage per cooldown period", () => {
  it("recovery window is longer than the degrade window (Requirement 13.3)", () => {
    expect(QUALITY.RECOVER_WINDOW_MS).toBeGreaterThan(QUALITY.DEGRADE_WINDOW_MS);
  });

  it("holds for arbitrary monotonic FPS traces with resets and manual switches", () => {
    fc.assert(
      fc.property(traceArb, ({ start, ops }) => {
        runTrace(start, ops);
      }),
      { numRuns: 300 },
    );
    // Coverage guard: the generator must actually exercise both directions
    // and manual mode, otherwise the property above is vacuous.
    expect(coverage.degrades).toBeGreaterThan(0);
    expect(coverage.recovers).toBeGreaterThan(0);
    expect(coverage.manualSteps).toBeGreaterThan(0);
  }, 30_000);
});
