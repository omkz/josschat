// @vitest-environment jsdom
/**
 * DiagnosticsPanel component (task 24.4, Requirements 12.3, 12.6, 12.8).
 *
 * Mounts the real panel in jsdom and feeds it real collector snapshots. The
 * only test doubles are Vitest's fake timers and fake `performance.now()`,
 * which let the test advance time deterministically. Formatter details are in
 * formatDiagnostics.test.ts and reader spacing in throttledReader.test.ts;
 * this file checks that the mounted panel wires them together.
 */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDiagnosticsCollector,
  DIAGNOSTICS,
  type DiagnosticsSnapshot,
} from "../../../engines/diagnostics/diagnosticsCollector";
import DiagnosticsPanel from "./DiagnosticsPanel.svelte";
import { NOT_MEASURED } from "./formatDiagnostics";

/** Rows whose value is a label, not a measurement. */
const NON_MEASURED_KEYS = new Set(["captureState", "window", "hand.required", "face.required"]);

let mounted: ReturnType<typeof mount> | null = null;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.setSystemTime(0);
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function render(read: () => DiagnosticsSnapshot | null) {
  const target = document.createElement("div");
  document.body.append(target);
  const readAt: number[] = [];
  mounted = mount(DiagnosticsPanel, {
    target,
    props: {
      read: () => {
        readAt.push(performance.now());
        return read();
      },
    },
  });
  flushSync();
  const toggle = target.querySelector<HTMLButtonElement>("button.toggle");
  if (!toggle) throw new Error("no toggle");
  const values = () =>
    [...target.querySelectorAll<HTMLElement>("[data-testid=diagnostics-values] .row")].map((row) => ({
      key: row.dataset["key"] ?? "",
      value: row.querySelector("dd")?.textContent ?? "",
    }));
  const click = () => {
    toggle.click();
    flushSync();
  };
  return { target, toggle, readAt, values, click };
}

/** Largest number of entries inside any half-open 1 s window. */
function maxPerSecond(times: readonly number[]): number {
  let max = 0;
  for (const start of times) max = Math.max(max, times.filter((t) => t >= start && t < start + 1000).length);
  return max;
}

describe("DiagnosticsPanel: not measured (12.6)", () => {
  it('renders every unmeasured value as "not measured" with no placeholder digits', () => {
    const snapshot = createDiagnosticsCollector({ now: () => 0 }).getSnapshot();
    const h = render(() => snapshot);
    h.click();
    const measured = h.values().filter((row) => !NON_MEASURED_KEYS.has(row.key));
    expect(measured.length).toBeGreaterThan(0);
    for (const row of measured) {
      expect(row.value, row.key).toBe(NOT_MEASURED);
      expect(row.value, row.key).not.toMatch(/\d/);
    }
  });

  it("shows an unavailable message instead of values when no snapshot exists", () => {
    const h = render(() => null);
    h.click();
    expect(h.target.textContent).toContain("Diagnostics are not available.");
    expect(h.values()).toEqual([]);
  });
});

describe("DiagnosticsPanel: publish rate (12.3, 12.8)", () => {
  it("is hidden by default and reads nothing until opened", () => {
    const h = render(() => null);
    expect(h.toggle.getAttribute("aria-expanded")).toBe("false");
    expect(h.target.querySelector<HTMLElement>("#diagnostics-content")?.hidden).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(h.readAt).toEqual([]);
  });

  it(`reads and publishes at no more than ${DIAGNOSTICS.PUBLISH_MAX_HZ} Hz while open, and stops when closed`, () => {
    expect(DIAGNOSTICS.PUBLISH_MAX_HZ).toBeLessThanOrEqual(4);
    const collector = createDiagnosticsCollector({ now: () => 0 });
    const h = render(() => collector.getSnapshot());
    h.click();
    expect(h.readAt).toHaveLength(1);
    vi.advanceTimersByTime(5000);
    expect(maxPerSecond(h.readAt)).toBeLessThanOrEqual(4);
    expect(h.readAt.length).toBeGreaterThanOrEqual(5 * DIAGNOSTICS.PUBLISH_MAX_HZ);

    h.click();
    const count = h.readAt.length;
    vi.advanceTimersByTime(5000);
    expect(h.readAt).toHaveLength(count);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the cap when the panel is toggled rapidly", () => {
    const h = render(() => null);
    for (let i = 0; i < 20; i++) {
      h.click();
      vi.advanceTimersByTime(25);
    }
    vi.advanceTimersByTime(2000);
    expect(maxPerSecond(h.readAt)).toBeLessThanOrEqual(4);
  });
});
