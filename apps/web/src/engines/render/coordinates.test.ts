import { describe, expect, it } from "vitest";
import { compositeToScene, normalizedToComposite, normalizedToScene } from "./coordinates";

const size = { width: 640, height: 480 };

describe("normalizedToComposite", () => {
  it("maps (x, y) to (x * width, y * height) with a top-left origin", () => {
    const out = { x: 0, y: 0 };
    expect(normalizedToComposite(0, 0, size, out)).toEqual({ x: 0, y: 0 });
    expect(normalizedToComposite(1, 1, size, out)).toEqual({ x: 640, y: 480 });
    expect(normalizedToComposite(0.25, 0.5, size, out)).toEqual({ x: 160, y: 240 });
  });

  it("does not mirror x: a point on the left of the frame stays on the left", () => {
    const out = { x: 0, y: 0 };
    normalizedToComposite(0.1, 0.5, size, out);
    expect(out.x).toBeCloseTo(64);
  });

  it("maps out-of-frame landmarks linearly without clamping", () => {
    const out = { x: 0, y: 0 };
    expect(normalizedToComposite(-0.05, 1.1, size, out)).toEqual({ x: -32, y: 528 });
  });

  it("writes into and returns the caller-owned object", () => {
    const out = { x: 0, y: 0 };
    expect(normalizedToComposite(0.5, 0.5, size, out)).toBe(out);
  });
});

describe("scene space", () => {
  it("flips only y between composite pixels and scene units", () => {
    const out = { x: 0, y: 0 };
    expect(compositeToScene(0, 0, size, out)).toEqual({ x: 0, y: 480 });
    expect(compositeToScene(640, 480, size, out)).toEqual({ x: 640, y: 0 });
  });

  it("normalizedToScene equals normalizedToComposite followed by compositeToScene", () => {
    const a = { x: 0, y: 0 };
    const b = { x: 0, y: 0 };
    for (const [x, y] of [
      [0, 0],
      [0.3, 0.7],
      [1, 1],
      [-0.1, 1.2],
    ] as const) {
      normalizedToComposite(x, y, size, a);
      compositeToScene(a.x, a.y, size, a);
      normalizedToScene(x, y, size, b);
      expect(b.x).toBeCloseTo(a.x);
      expect(b.y).toBeCloseTo(a.y);
    }
  });
});
