import { describe, expect, it } from "vitest";
import { SMOOTHING } from "./constants";
import {
  HandFilterRegistry,
  LandmarkFilter,
  createFaceFilter,
  createHandFilter,
  type LandmarkLike,
} from "./landmarkFilter";

function uniform(count: number, x: number, y: number, z = 0): LandmarkLike[] {
  return Array.from({ length: count }, () => ({ x, y, z }));
}

const HAND_N = SMOOTHING.HAND_POINT_COUNT;

describe("LandmarkFilter", () => {
  it("passes the first sample through unchanged", () => {
    const f = createHandFilter();
    const out = f.apply(uniform(HAND_N, 0.25, 0.5, -0.1), 1000);
    expect(out).not.toBeNull();
    expect(out![0]).toBeCloseTo(0.25);
    expect(out![1]).toBeCloseTo(0.5);
    expect(out![2]).toBeCloseTo(-0.1);
    expect(f.hasHistory).toBe(true);
  });

  it("moves part of the way toward a step, staying between old and new", () => {
    const f = createHandFilter();
    f.apply(uniform(HAND_N, 0.2, 0.2), 0);
    const out = f.apply(uniform(HAND_N, 0.4, 0.2), 33)!;
    expect(out[0]).toBeGreaterThan(0.2);
    expect(out[0]).toBeLessThan(0.4);
    expect(out[1]).toBeCloseTo(0.2);
  });

  it("converges to a constant input", () => {
    const f = createHandFilter();
    f.apply(uniform(HAND_N, 0.1, 0.1), 0);
    let out: Float32Array | null = null;
    for (let t = 33; t <= 3300; t += 33) out = f.apply(uniform(HAND_N, 0.6, 0.1), t);
    expect(out![0]).toBeCloseTo(0.6, 3);
  });

  it("ignores non-increasing timestamps and returns the previous output", () => {
    const f = createHandFilter();
    f.apply(uniform(HAND_N, 0.2, 0.2), 100);
    const before = f.apply(uniform(HAND_N, 0.3, 0.2), 133)![0];
    expect(f.apply(uniform(HAND_N, 0.9, 0.9), 133)![0]).toBe(before);
    expect(f.apply(uniform(HAND_N, 0.9, 0.9), 50)![0]).toBe(before);
    expect(f.lastTimestamp).toBe(133);
  });

  it("resets after a gap longer than RESET_AFTER_GAP_MS", () => {
    const f = createHandFilter();
    f.apply(uniform(HAND_N, 0.1, 0.1), 0);
    const out = f.apply(uniform(HAND_N, 0.8, 0.8), SMOOTHING.RESET_AFTER_GAP_MS + 1)!;
    expect(out[0]).toBeCloseTo(0.8);
  });

  it("reset() makes the next sample a first sample", () => {
    const f = createHandFilter();
    f.apply(uniform(HAND_N, 0.1, 0.1), 0);
    f.reset();
    expect(f.hasHistory).toBe(false);
    expect(f.apply(uniform(HAND_N, 0.7, 0.3), 10)![0]).toBeCloseTo(0.7);
  });

  it("rejects malformed samples without changing state", () => {
    const f = createHandFilter();
    f.apply(uniform(HAND_N, 0.2, 0.2), 0);
    expect(f.apply(uniform(HAND_N - 1, 0.5, 0.5), 33)).toBeNull();
    const bad = uniform(HAND_N, 0.5, 0.5);
    bad[3] = { x: Number.NaN, y: 0.5, z: 0 };
    expect(f.apply(bad, 33)).toBeNull();
    expect(f.lastTimestamp).toBe(0);
    expect(f.values[0]).toBeCloseTo(0.2);
  });

  it("reuses its output buffer across calls", () => {
    const f = createFaceFilter();
    const a = f.apply(uniform(SMOOTHING.FACE_POINT_COUNT, 0.5, 0.5), 0);
    const b = f.apply(uniform(SMOOTHING.FACE_POINT_COUNT, 0.6, 0.5), 33);
    expect(a).toBe(b);
    expect(a!.length).toBe(SMOOTHING.FACE_POINT_COUNT * 3);
  });

  it("rejects an invalid point count", () => {
    expect(() => new LandmarkFilter(0, { minCutoffHz: 1, beta: 0, derivativeCutoffHz: 1, resetAfterGapMs: 1 })).toThrow(
      RangeError,
    );
  });
});

describe("HandFilterRegistry", () => {
  it("creates filters on assignment and discards them on expiry", () => {
    const reg = new HandFilterRegistry();
    reg.sync({ assignedIds: [1, null, 2], expiredIds: [] });
    expect(reg.has(1)).toBe(true);
    expect(reg.has(2)).toBe(true);
    expect(reg.size).toBe(2);
    reg.sync({ assignedIds: [2], expiredIds: [1] });
    expect(reg.has(1)).toBe(false);
    expect(reg.size).toBe(1);
  });

  it("keeps independent state per hand", () => {
    const reg = new HandFilterRegistry();
    reg.sync({ assignedIds: [1, 2], expiredIds: [] });
    reg.get(1)!.apply(uniform(HAND_N, 0.1, 0.1), 0);
    reg.get(2)!.apply(uniform(HAND_N, 0.9, 0.9), 0);
    expect(reg.get(1)!.values[0]).toBeCloseTo(0.1);
    expect(reg.get(2)!.values[0]).toBeCloseTo(0.9);
  });

  it("gives a new id a fresh filter with no inherited history, even from the pool", () => {
    const reg = new HandFilterRegistry();
    reg.sync({ assignedIds: [1], expiredIds: [] });
    reg.get(1)!.apply(uniform(HAND_N, 0.1, 0.1), 0);
    reg.sync({ assignedIds: [3], expiredIds: [1] });
    const fresh = reg.get(3)!;
    expect(fresh.hasHistory).toBe(false);
    expect(fresh.apply(uniform(HAND_N, 0.8, 0.8), 10)![0]).toBeCloseTo(0.8);
  });

  it("clear() discards every filter", () => {
    const reg = new HandFilterRegistry();
    reg.sync({ assignedIds: [1, 2], expiredIds: [] });
    reg.clear();
    expect(reg.size).toBe(0);
  });
});
