import { describe, expect, it } from "vitest";
import { createSeries, MIN_PERCENTILE_SAMPLES, percentile, summarize, summarizeRate } from "./series";

describe("benchmark series", () => {
  it("keeps every sample, doubling when full, and counts the growth", () => {
    const series = createSeries(16);
    for (let i = 0; i < 100; i++) series.push(i, i * 2);
    expect(series.count).toBe(100);
    expect(series.growths).toBe(3);
    expect(Array.from(series.values()).slice(0, 3)).toEqual([0, 2, 4]);
    expect(series.values()[99]).toBe(198);
  });

  it("selects values by time", () => {
    const series = createSeries(16);
    for (let i = 0; i < 10; i++) series.push(i * 10, i);
    expect(Array.from(series.valuesBetween(20, 50))).toEqual([2, 3, 4]);
  });
});

describe("summaries", () => {
  it("uses nearest-rank percentiles", () => {
    const sorted = Float64Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(sorted, 0.5)).toBe(50);
    expect(percentile(sorted, 0.95)).toBe(95);
    expect(percentile(sorted, 1)).toBe(100);
    expect(percentile(new Float64Array(0), 0.5)).toBeNull();
  });

  it("reports percentiles only from enough samples, and never sorts the input in place", () => {
    const few = Float64Array.from({ length: MIN_PERCENTILE_SAMPLES - 1 }, (_, i) => 19 - i);
    const s = summarize(few);
    expect(s).toMatchObject({ count: 19, p50: null, p95: null, max: 19 });
    expect(few[0]).toBe(19);
    const enough = summarize(Float64Array.from({ length: 40 }, (_, i) => i));
    expect(enough.p50).toBe(19);
    expect(enough.p95).toBe(37);
    expect(enough.mean).toBeCloseTo(19.5, 9);
    expect(summarize([])).toEqual({ count: 0, mean: null, p50: null, p95: null, max: null });
  });

  it("summarizes per-second rates with the overall mean", () => {
    const r = summarizeRate([30, 29, 30, 28], 117, 4000);
    expect(r).toEqual({ mean: 29.25, p50: 29, min: 28, seconds: 4 });
  });
});
