import { afterEach, describe, expect, it, vi } from "vitest";
import { COARSE_POINTER_QUERY, defaultGestureTracking } from "./trackingPreference";

// MOCK matchMedia: the browser media query is not available in Node.
function matchMediaFor(coarse: boolean) {
  const queries: string[] = [];
  const fn = (query: string) => {
    queries.push(query);
    return { matches: query === COARSE_POINTER_QUERY && coarse };
  };
  return { fn, queries };
}

describe("defaultGestureTracking (7.1, 8.1)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is off on a coarse primary pointer (Mobile_Device)", () => {
    const m = matchMediaFor(true);
    expect(defaultGestureTracking(m.fn)).toBe(false);
    expect(m.queries).toEqual(["(pointer: coarse)"]);
  });

  it("is on on a fine primary pointer (Desktop_Device)", () => {
    expect(defaultGestureTracking(matchMediaFor(false).fn)).toBe(true);
  });

  it("is on when matchMedia is missing", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(defaultGestureTracking()).toBe(true);
    expect(defaultGestureTracking(undefined)).toBe(true);
  });

  it("reads the global matchMedia by default", () => {
    const m = matchMediaFor(true);
    vi.stubGlobal("matchMedia", m.fn);
    expect(defaultGestureTracking()).toBe(false);
    expect(m.queries).toEqual([COARSE_POINTER_QUERY]);
  });
});
