import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DIAGNOSTICS } from "../../../engines/diagnostics/diagnosticsCollector";
import { createThrottledReader } from "./throttledReader";

function setup() {
  const publishedAt: number[] = [];
  const reader = createThrottledReader({
    read: () => Date.now(),
    publish: (t) => publishedAt.push(t),
    maxHz: DIAGNOSTICS.PUBLISH_MAX_HZ,
    now: () => Date.now(),
    timers: {
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
  });
  return { reader, publishedAt };
}

/** Largest number of publishes inside any half-open 1 s window. */
function maxPerSecond(times: readonly number[]): number {
  let max = 0;
  for (const start of times) max = Math.max(max, times.filter((t) => t >= start && t < start + 1000).length);
  return max;
}

describe("createThrottledReader", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => vi.useRealTimers());

  it("publishes immediately on start, then at no more than PUBLISH_MAX_HZ", () => {
    const { reader, publishedAt } = setup();
    reader.start();
    expect(publishedAt).toEqual([0]);
    vi.advanceTimersByTime(5000);
    expect(maxPerSecond(publishedAt)).toBeLessThanOrEqual(DIAGNOSTICS.PUBLISH_MAX_HZ);
    expect(publishedAt.length).toBeGreaterThanOrEqual(5 * DIAGNOSTICS.PUBLISH_MAX_HZ);
    reader.stop();
  });

  it("clears its timer on stop and publishes nothing afterwards", () => {
    const { reader, publishedAt } = setup();
    reader.start();
    vi.advanceTimersByTime(600);
    reader.stop();
    const count = publishedAt.length;
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5000);
    expect(publishedAt.length).toBe(count);
    expect(reader.running).toBe(false);
  });

  it("keeps the rate cap across rapid stop/start toggling", () => {
    const { reader, publishedAt } = setup();
    for (let i = 0; i < 40; i++) {
      reader.start();
      vi.advanceTimersByTime(30);
      reader.stop();
      vi.advanceTimersByTime(20);
    }
    expect(maxPerSecond(publishedAt)).toBeLessThanOrEqual(DIAGNOSTICS.PUBLISH_MAX_HZ);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never publishes faster than the cap when timers fire early", () => {
    expect(DIAGNOSTICS.PUBLISH_MAX_HZ).toBeLessThanOrEqual(4);
    const publishedAt: number[] = [];
    const reader = createThrottledReader({
      read: () => Date.now(),
      publish: (t) => publishedAt.push(t),
      maxHz: DIAGNOSTICS.PUBLISH_MAX_HZ,
      now: () => Date.now(),
      // Test double: a timer that fires 100 ms before the requested delay.
      timers: {
        setTimeout: (cb, ms) => setTimeout(cb, Math.max(0, ms - 100)),
        clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      },
    });
    reader.start();
    vi.advanceTimersByTime(5000);
    reader.stop();
    const minGap = 1000 / DIAGNOSTICS.PUBLISH_MAX_HZ;
    for (let i = 1; i < publishedAt.length; i++) {
      expect(publishedAt[i]! - publishedAt[i - 1]!).toBeGreaterThanOrEqual(minGap);
    }
    expect(maxPerSecond(publishedAt)).toBeLessThanOrEqual(DIAGNOSTICS.PUBLISH_MAX_HZ);
    expect(publishedAt.length).toBeGreaterThan(1);
  });
});
