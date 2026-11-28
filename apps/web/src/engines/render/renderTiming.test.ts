import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RENDER_TIMING, clampDeltaMs } from "./renderTiming";

describe("clampDeltaMs", () => {
  it("passes normal deltas through", () => {
    expect(clampDeltaMs(16.7)).toBe(16.7);
    expect(clampDeltaMs(RENDER_TIMING.MAX_DELTA_MS)).toBe(RENDER_TIMING.MAX_DELTA_MS);
  });

  it("caps long gaps at MAX_DELTA_MS", () => {
    expect(clampDeltaMs(5000)).toBe(RENDER_TIMING.MAX_DELTA_MS);
    expect(clampDeltaMs(Number.POSITIVE_INFINITY)).toBe(RENDER_TIMING.MAX_DELTA_MS);
  });

  it("maps negative and NaN deltas to 0", () => {
    expect(clampDeltaMs(-5)).toBe(0);
    expect(clampDeltaMs(Number.NaN)).toBe(0);
  });

  it("honors a custom cap", () => {
    expect(clampDeltaMs(80, 50)).toBe(50);
  });

  /** **Validates: Requirements 6.12** */
  it("always returns a value in [0, MAX_DELTA_MS]", () => {
    fc.assert(
      fc.property(fc.double(), (delta) => {
        const clamped = clampDeltaMs(delta);
        expect(clamped).toBeGreaterThanOrEqual(0);
        expect(clamped).toBeLessThanOrEqual(RENDER_TIMING.MAX_DELTA_MS);
        if (delta > 0 && delta <= RENDER_TIMING.MAX_DELTA_MS) expect(clamped).toBe(delta);
      }),
    );
  });
});
