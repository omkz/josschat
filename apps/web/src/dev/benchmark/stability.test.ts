import { describe, expect, it } from "vitest";
import { createStabilityAccumulator, HAND_KEY_POINTS, type PointLike } from "./stability";

/** A 21-point hand with every point at (x, y). */
function hand(x: number, y: number): PointLike[] {
  return Array.from({ length: 21 }, () => ({ x, y }));
}

describe("stability aggregates", () => {
  it("measures Stationary_Jitter as the RMS frame-to-frame displacement", () => {
    const acc = createStabilityAccumulator();
    // The smoothed hand alternates by 0.001 in x around a fixed raw position.
    for (let i = 0; i < 50; i++) acc.addHand(1, hand(0.5, 0.5), hand(0.5 + (i % 2) * 0.001, 0.5), i * 33);
    const result = acc.hand(640);
    expect(result.samples).toBe(49);
    expect(result.jitterRms).toBeCloseTo(0.001, 9);
    expect(result.jitterPx).toBeCloseTo(0.64, 6);
  });

  it("measures Motion_Lag of a smoothed point that trails steady motion by a known time", () => {
    const acc = createStabilityAccumulator();
    const speedPerMs = 0.0005;
    const lagMs = 40;
    for (let i = 0; i < 60; i++) {
      const t = i * 33;
      acc.addHand(1, hand(0.1 + speedPerMs * t, 0.5), hand(0.1 + speedPerMs * (t - lagMs), 0.5), t);
    }
    const result = acc.hand(640);
    expect(result.motionLagMs).toBeCloseTo(lagMs, 6);
    expect(result.meanRawSpeedPerS).toBeCloseTo(0.5, 6);
  });

  it("gives no lag for a hand at rest and restarts on a different hand id", () => {
    const acc = createStabilityAccumulator();
    for (let i = 0; i < 10; i++) acc.addHand(1, hand(0.5, 0.5), hand(0.5, 0.5), i * 33);
    expect(acc.hand(640).motionLagMs).toBeNull();
    const switched = createStabilityAccumulator();
    switched.addHand(1, hand(0.1, 0.1), hand(0.1, 0.1), 0);
    // A different hand far away must not count as one large jump.
    switched.addHand(2, hand(0.9, 0.9), hand(0.9, 0.9), 33);
    expect(switched.hand(640).samples).toBe(0);
    expect(switched.hand(640).jitterRms).toBeNull();
  });

  it("ignores hands with missing key points and uses the documented points", () => {
    expect(HAND_KEY_POINTS).toEqual([0, 8]);
    const acc = createStabilityAccumulator();
    acc.addHand(1, hand(0.5, 0.5).slice(0, 5), hand(0.5, 0.5).slice(0, 5), 0);
    acc.addHand(1, hand(0.5, 0.5), hand(0.5, 0.5), 33);
    expect(acc.hand(640).samples).toBe(0);
  });

  it("measures face jitter on the nose tip", () => {
    const acc = createStabilityAccumulator();
    const face = (dy: number) => Array.from({ length: 478 }, (_, i) => ({ x: 0.5, y: i === 1 ? 0.5 + dy : 0.9 }));
    for (let i = 0; i < 20; i++) acc.addFace(face((i % 2) * 0.002));
    expect(acc.face(1000).jitterRms).toBeCloseTo(0.002, 9);
    expect(acc.face(1000).jitterPx).toBeCloseTo(2, 6);
  });
});
