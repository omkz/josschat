import { describe, expect, it } from "vitest";
import {
  HIGHEST_TIER_INDEX,
  LOWEST_TIER_INDEX,
  QUALITY,
  QUALITY_TIERS,
  createQualityState,
  getQualityTier,
  isLowestTier,
  resetQualityWindows,
  setQualityAuto,
  setQualityManual,
  stepQuality,
  type QualityState,
} from "./qualityController";

const LOW_FPS = QUALITY.DEGRADE_FPS_THRESHOLD - 5;
const HIGH_FPS = QUALITY.RECOVER_FPS_THRESHOLD + 5;

function feed(state: QualityState, fps: number, from: number, to: number, stepMs = 100): QualityState {
  let s = state;
  for (let t = from; t <= to; t += stepMs) s = stepQuality(s, { fps, now: t });
  return s;
}

describe("QUALITY_TIERS", () => {
  it("has five stages that degrade cadence, then resolution, then effect quality", () => {
    expect(QUALITY_TIERS.map((t) => t.name)).toEqual([
      "high",
      "reducedCadence",
      "reducedResolution",
      "reducedEffects",
      "low",
    ]);
    const [high, cadence, resolution, effects] = QUALITY_TIERS;
    expect(cadence.faceHz).toBeLessThan(high.faceHz);
    expect(cadence.renderScale).toBe(high.renderScale);
    expect(resolution.renderScale).toBeLessThan(cadence.renderScale);
    expect(resolution.emberCount).toBe(cadence.emberCount);
    expect(effects.emberCount).toBeLessThan(resolution.emberCount);
    expect(QUALITY.RECOVER_WINDOW_MS).toBeGreaterThan(QUALITY.DEGRADE_WINDOW_MS);
  });
});

describe("stepQuality", () => {
  it("degrades one stage after a full below-threshold window", () => {
    let s = createQualityState();
    s = feed(s, LOW_FPS, 0, QUALITY.DEGRADE_WINDOW_MS - 100);
    expect(s.tierIndex).toBe(0);
    s = stepQuality(s, { fps: LOW_FPS, now: QUALITY.DEGRADE_WINDOW_MS });
    expect(s.tierIndex).toBe(1);
    expect(s.lastChangeAt).toBe(QUALITY.DEGRADE_WINDOW_MS);
  });

  it("restarts the window when FPS recovers between thresholds", () => {
    let s = createQualityState();
    s = feed(s, LOW_FPS, 0, 2000);
    s = stepQuality(s, { fps: QUALITY.DEGRADE_FPS_THRESHOLD + 1, now: 2100 });
    s = feed(s, LOW_FPS, 2200, 2200 + QUALITY.DEGRADE_WINDOW_MS - 100);
    expect(s.tierIndex).toBe(0);
  });

  it("does not change twice within the cooldown", () => {
    let s = createQualityState();
    const changes: number[] = [];
    for (let t = 0; t <= 10_000; t += 100) {
      const next = stepQuality(s, { fps: LOW_FPS, now: t });
      if (next.tierIndex !== s.tierIndex) changes.push(t);
      s = next;
    }
    expect(changes.length).toBeGreaterThanOrEqual(2);
    changes.slice(1).forEach((t, i) => {
      expect(t - (changes[i] ?? 0)).toBeGreaterThanOrEqual(QUALITY.STAGE_COOLDOWN_MS);
    });
  });

  it("recovers one stage after a full above-threshold recovery window", () => {
    let s: QualityState = { ...createQualityState(), tierIndex: 2, lastChangeAt: 0 };
    s = feed(s, HIGH_FPS, 10_000, 10_000 + QUALITY.RECOVER_WINDOW_MS - 100);
    expect(s.tierIndex).toBe(2);
    s = stepQuality(s, { fps: HIGH_FPS, now: 10_000 + QUALITY.RECOVER_WINDOW_MS });
    expect(s.tierIndex).toBe(1);
  });

  it("sets the struggling flag only at the lowest tier after a full low window", () => {
    let s: QualityState = { ...createQualityState(), tierIndex: LOWEST_TIER_INDEX, lastChangeAt: 0 };
    s = feed(s, LOW_FPS, 10_000, 10_000 + QUALITY.DEGRADE_WINDOW_MS);
    expect(s.tierIndex).toBe(LOWEST_TIER_INDEX);
    expect(s.struggling).toBe(true);
    s = stepQuality(s, { fps: HIGH_FPS, now: 20_000 });
    expect(s.struggling).toBe(false);
  });

  it("ignores invalid measurements", () => {
    const s = createQualityState();
    expect(stepQuality(s, { fps: Number.NaN, now: 0 })).toBe(s);
    expect(stepQuality(s, { fps: 30, now: Number.POSITIVE_INFINITY })).toBe(s);
  });
});

describe("manual override", () => {
  it("holds the manual tier until automatic mode is reselected", () => {
    let s = setQualityManual(createQualityState(), 0, 0);
    s = feed(s, LOW_FPS, 0, 30_000);
    expect(s.tierIndex).toBe(0);
    s = setQualityAuto(s);
    s = feed(s, LOW_FPS, 30_100, 30_100 + QUALITY.DEGRADE_WINDOW_MS);
    expect(s.tierIndex).toBe(1);
  });

  it("holds a manual tier against sustained high FPS and reports manual mode", () => {
    let s = setQualityManual(createQualityState(), 3, 0);
    expect(s.mode).toBe("manual");
    expect(getQualityTier(s).name).toBe("reducedEffects");
    s = feed(s, HIGH_FPS, 0, 60_000);
    expect(s.tierIndex).toBe(3);
    expect(s.mode).toBe("manual");
  });

  it("clamps the manual tier index to the table", () => {
    expect(setQualityManual(createQualityState(), 99, 0).tierIndex).toBe(LOWEST_TIER_INDEX);
    expect(setQualityManual(createQualityState(), -3, 0).tierIndex).toBe(HIGHEST_TIER_INDEX);
    expect(setQualityManual(createQualityState(), Number.NaN, 0).tierIndex).toBe(HIGHEST_TIER_INDEX);
  });

  it("resumes automatic mode from the held tier with fresh windows and the cooldown applied", () => {
    let s = setQualityManual(createQualityState(), 2, 10_000);
    s = feed(s, LOW_FPS, 10_000, 20_000);
    expect(s.belowSince).not.toBeNull();
    s = setQualityAuto(s);
    expect(s.mode).toBe("auto");
    expect(s.tierIndex).toBe(2);
    expect(s.belowSince).toBeNull();
    expect(s.aboveSince).toBeNull();
    // One step right after reselecting auto must not degrade: a full window is needed.
    s = stepQuality(s, { fps: LOW_FPS, now: 20_100 });
    expect(s.tierIndex).toBe(2);
    s = feed(s, LOW_FPS, 20_200, 20_100 + QUALITY.DEGRADE_WINDOW_MS - 100);
    expect(s.tierIndex).toBe(2);
    s = stepQuality(s, { fps: LOW_FPS, now: 20_100 + QUALITY.DEGRADE_WINDOW_MS });
    expect(s.tierIndex).toBe(3);
  });

  it("a manual tier change counts toward the cooldown for the next automatic change", () => {
    let s = setQualityManual(createQualityState(), 1, 1000);
    expect(s.lastChangeAt).toBe(1000);
    s = setQualityAuto(s);
    // A full degrade window ends before the cooldown since the manual change elapses.
    s = feed(s, LOW_FPS, 1000, 1000 + QUALITY.STAGE_COOLDOWN_MS - 100);
    expect(s.tierIndex).toBe(1);
    s = stepQuality(s, { fps: LOW_FPS, now: 1000 + QUALITY.STAGE_COOLDOWN_MS });
    expect(s.tierIndex).toBe(2);
  });
});

describe("struggling flag", () => {
  it("is set in automatic mode once the lowest tier is reached and FPS stays low a full window", () => {
    let s = createQualityState();
    let t = 0;
    while (!isLowestTier(s) && t <= 120_000) {
      s = stepQuality(s, { fps: LOW_FPS, now: t });
      expect(s.struggling).toBe(false);
      t += 100;
    }
    expect(isLowestTier(s)).toBe(true);
    const reachedAt = t - 100;
    s = feed(s, LOW_FPS, t, reachedAt + QUALITY.DEGRADE_WINDOW_MS - 100);
    expect(s.struggling).toBe(false);
    s = feed(s, LOW_FPS, reachedAt + QUALITY.DEGRADE_WINDOW_MS, reachedAt + QUALITY.DEGRADE_WINDOW_MS + 100);
    expect(s.struggling).toBe(true);
    expect(s.tierIndex).toBe(LOWEST_TIER_INDEX);
  });

  it("is set in manual mode at the lowest tier and never at a higher manual tier", () => {
    let low = setQualityManual(createQualityState(), LOWEST_TIER_INDEX, 0);
    low = feed(low, LOW_FPS, 0, QUALITY.DEGRADE_WINDOW_MS);
    expect(low.struggling).toBe(true);
    expect(low.mode).toBe("manual");

    let mid = setQualityManual(createQualityState(), LOWEST_TIER_INDEX - 1, 0);
    mid = feed(mid, LOW_FPS, 0, 30_000);
    expect(mid.struggling).toBe(false);
    expect(mid.tierIndex).toBe(LOWEST_TIER_INDEX - 1);
  });

  it("clears on window reset, mode switch and manual tier change", () => {
    let s = setQualityManual(createQualityState(), LOWEST_TIER_INDEX, 0);
    s = feed(s, LOW_FPS, 0, QUALITY.DEGRADE_WINDOW_MS);
    expect(s.struggling).toBe(true);

    expect(resetQualityWindows(s).struggling).toBe(false);
    expect(setQualityAuto(s).struggling).toBe(false);
    expect(setQualityManual(s, 1, QUALITY.DEGRADE_WINDOW_MS + 100).struggling).toBe(false);
  });

  it("clears when FPS rises to or above the degrade threshold", () => {
    let s = setQualityManual(createQualityState(), LOWEST_TIER_INDEX, 0);
    s = feed(s, LOW_FPS, 0, QUALITY.DEGRADE_WINDOW_MS);
    expect(s.struggling).toBe(true);
    s = stepQuality(s, { fps: QUALITY.DEGRADE_FPS_THRESHOLD, now: QUALITY.DEGRADE_WINDOW_MS + 100 });
    expect(s.struggling).toBe(false);
  });
});

describe("window reset", () => {
  it("resetQualityWindows prevents a change attributable to paused time", () => {
    let s = createQualityState();
    s = feed(s, LOW_FPS, 0, 2000);
    s = resetQualityWindows(s);
    s = stepQuality(s, { fps: LOW_FPS, now: 60_000 });
    expect(s.tierIndex).toBe(0);
    expect(s.belowSince).toBe(60_000);
  });
});
