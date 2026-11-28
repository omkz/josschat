import { describe, expect, it } from "vitest";
import { createReducedMotionSource, matchReducedMotion, REDUCED_MOTION_QUERY, type ReducedMotionQuery } from "./reducedMotion";

// MOCK MediaQueryList: the browser's `matchMedia` result is not available in Node.
function mockQuery(initial: boolean, api: "modern" | "legacy" = "modern") {
  const listeners = new Set<() => void>();
  const counts = { added: 0, removed: 0 };
  const state = { matches: initial };
  const add = (l: () => void) => {
    counts.added += 1;
    listeners.add(l);
  };
  const remove = (l: () => void) => {
    counts.removed += 1;
    listeners.delete(l);
  };
  const query: ReducedMotionQuery =
    api === "modern"
      ? { get matches() { return state.matches; }, addEventListener: (_t, l) => add(l), removeEventListener: (_t, l) => remove(l) }
      : { get matches() { return state.matches; }, addListener: add, removeListener: remove };
  return {
    query,
    listeners,
    counts,
    set(value: boolean) {
      state.matches = value;
      for (const l of [...listeners]) l();
    },
  };
}

describe("Reduced_Motion source (14.6)", () => {
  it("reads the initial value and follows change events while connected", () => {
    const m = mockQuery(false);
    const source = createReducedMotionSource(m.query);
    expect(source.current).toBe(false);
    source.connect();
    expect(m.listeners.size).toBe(1);
    m.set(true);
    expect(source.current).toBe(true);
    m.set(false);
    expect(source.current).toBe(false);
  });

  it("re-reads the query on connect", () => {
    const m = mockQuery(false);
    const source = createReducedMotionSource(m.query);
    m.set(true); // No listener yet.
    expect(source.current).toBe(false);
    source.connect();
    expect(source.current).toBe(true);
  });

  it("adds exactly one listener and removes it on dispose; both are idempotent", () => {
    const m = mockQuery(true);
    const source = createReducedMotionSource(m.query);
    source.connect();
    source.connect();
    expect(m.counts).toEqual({ added: 1, removed: 0 });
    source.dispose();
    source.dispose();
    expect(m.counts).toEqual({ added: 1, removed: 1 });
    expect(m.listeners.size).toBe(0);
    source.connect(); // Terminal after dispose.
    expect(m.counts.added).toBe(1);
    m.set(false);
    expect(source.current).toBe(true);
  });

  it("uses the legacy addListener/removeListener pair when addEventListener is missing", () => {
    const m = mockQuery(false, "legacy");
    const source = createReducedMotionSource(m.query);
    source.connect();
    m.set(true);
    expect(source.current).toBe(true);
    source.dispose();
    expect(m.counts).toEqual({ added: 1, removed: 1 });
  });

  it("dispose before connect adds and removes nothing", () => {
    const m = mockQuery(false);
    const source = createReducedMotionSource(m.query);
    source.dispose();
    expect(m.counts).toEqual({ added: 0, removed: 0 });
  });

  it("reports false without matchMedia", () => {
    expect(matchReducedMotion({})).toBeNull();
    const source = createReducedMotionSource(null);
    source.connect();
    expect(source.current).toBe(false);
    source.dispose();
  });

  it("queries the prefers-reduced-motion media feature", () => {
    const queries: string[] = [];
    const m = mockQuery(true);
    const result = matchReducedMotion({
      matchMedia: ((q: string) => {
        queries.push(q);
        return m.query;
      }) as unknown as Window["matchMedia"],
    });
    expect(queries).toEqual([REDUCED_MOTION_QUERY]);
    expect(result?.matches).toBe(true);
  });
});
