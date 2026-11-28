import { describe, expect, it } from "vitest";
import { createAnchorTransitionState, maxAnchorStepPx, resetAnchor, stepAnchor } from "./anchorTransition";

const DIAGONAL = Math.hypot(640, 480);
const DURATION = 250;

describe("anchorTransition", () => {
  it("snaps on the first sample and after reset", () => {
    const s = createAnchorTransitionState();
    stepAnchor(s, 100, 200, "landmark", 16, DURATION, DIAGONAL);
    expect(s).toMatchObject({ x: 100, y: 200, source: "landmark", initialized: true });
    resetAnchor(s);
    expect(s.initialized).toBe(false);
    stepAnchor(s, 500, 10, "fallback", 16, DURATION, DIAGONAL);
    expect(s).toMatchObject({ x: 500, y: 10, source: "fallback" });
  });

  it("never moves farther than the per-frame cap on a source switch, and arrives within the duration", () => {
    const s = createAnchorTransitionState();
    stepAnchor(s, 0, 0, "landmark", 16, DURATION, DIAGONAL);
    const cap = maxAnchorStepPx(DURATION, DIAGONAL, 16);
    let elapsed = 0;
    while (s.x !== 640 || s.y !== 480) {
      const px = s.x;
      const py = s.y;
      stepAnchor(s, 640, 480, "fallback", 16, DURATION, DIAGONAL);
      expect(Math.hypot(s.x - px, s.y - py)).toBeLessThanOrEqual(cap + 1e-9);
      elapsed += 16;
      expect(elapsed).toBeLessThanOrEqual(DURATION + 16);
    }
    expect(s.source).toBe("fallback");
  });

  it("ignores non-finite targets and does not move for a non-positive delta", () => {
    const s = createAnchorTransitionState();
    stepAnchor(s, 10, 10, "landmark", 16, DURATION, DIAGONAL);
    stepAnchor(s, Number.NaN, 0, "fallback", 16, DURATION, DIAGONAL);
    expect(s).toMatchObject({ x: 10, y: 10, source: "landmark" });
    stepAnchor(s, 300, 300, "fallback", 0, DURATION, DIAGONAL);
    expect(s).toMatchObject({ x: 10, y: 10 });
  });
});
