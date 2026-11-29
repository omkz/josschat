// @vitest-environment jsdom
/**
 * DiagnosticsPanel component (task 24.4, Requirements 12.3, 12.6, 12.8), and
 * the QualitySelector in its controls slot (task 34.4, Requirement 13.7).
 *
 * Mounts the real panel in jsdom and feeds it real collector snapshots. The
 * only test doubles are Vitest's fake timers and fake `performance.now()`,
 * which let the test advance time deterministically, and the MOCK
 * orchestrator behind the quality selector (see `renderWithSelector`). Formatter details are in
 * formatDiagnostics.test.ts and reader spacing in throttledReader.test.ts;
 * this file checks that the mounted panel wires them together.
 */
import { createRawSnippet, flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDiagnosticsCollector,
  DIAGNOSTICS,
  type DiagnosticsSnapshot,
} from "../../../engines/diagnostics/diagnosticsCollector";
import { QUALITY_TIERS } from "../../../engines/quality/qualityController";
import type { QualitySelection } from "../orchestrator";
import DiagnosticsPanel from "./DiagnosticsPanel.svelte";
import QualitySelector from "./QualitySelector.svelte";
import { QUALITY_SELECTION_HINT, QUALITY_SELECTION_LABEL, QUALITY_SELECTION_OPTIONS } from "./qualitySelection";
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

describe("DiagnosticsPanel with the quality selector (12.8, 13.7; task 34.4)", () => {
  /**
   * Mounts the panel with the real QualitySelector in its `controls` slot.
   * `value` is reactive `$state`, as the snapshot mirror is in Playground.
   * MOCK orchestrator: `onSelect` records the selection and, unless `apply`
   * is false, writes it back to `value` the way the snapshot would.
   */
  function renderWithSelector(options: { apply?: boolean } = {}) {
    const target = document.createElement("div");
    document.body.append(target);
    const readAt: number[] = [];
    const selections: QualitySelection[] = [];
    const selectorProps = $state<{ value: QualitySelection; onSelect: (s: QualitySelection) => void }>({
      value: "auto",
      onSelect: (selection) => {
        selections.push(selection);
        if (options.apply !== false) selectorProps.value = selection;
      },
    });
    const controls = createRawSnippet(() => ({
      render: () => "<div></div>",
      setup: (element: Element) => {
        const selector = mount(QualitySelector, { target: element, props: selectorProps });
        return () => {
          void unmount(selector);
        };
      },
    }));
    const collector = createDiagnosticsCollector({ now: () => 0 });
    mounted = mount(DiagnosticsPanel, {
      target,
      props: {
        read: () => {
          readAt.push(performance.now());
          return collector.getSnapshot();
        },
        controls,
      },
    });
    flushSync();
    target.querySelector<HTMLButtonElement>("button.toggle")?.click();
    flushSync();
    const select = target.querySelector<HTMLSelectElement>("select");
    if (!select) throw new Error("no quality selector");
    const choose = async (value: string) => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      flushSync();
      await Promise.resolve();
      flushSync();
    };
    return { target, select, readAt, selections, selectorProps, choose };
  }

  it("names the selector by its visible label, describes it by the hint and lists Automatic plus every tier", () => {
    const h = renderWithSelector();
    const label = h.target.querySelector(`label[for="${h.select.id}"]`);
    expect(label?.textContent).toBe(QUALITY_SELECTION_LABEL);
    const hint = document.getElementById(h.select.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe(QUALITY_SELECTION_HINT);
    expect([...h.select.options].map((o) => o.value)).toEqual(["auto", ...QUALITY_TIERS.map((t) => t.name)]);
    expect([...h.select.options].map((o) => o.textContent)).toEqual(QUALITY_SELECTION_OPTIONS.map((o) => o.label));
    expect(h.select.value).toBe("auto");
  });

  it("reports a tier and Automatic, and mirrors the applied value", async () => {
    const h = renderWithSelector();
    await h.choose("low");
    expect(h.selections).toEqual(["low"]);
    expect(h.select.value).toBe("low");
    await h.choose("auto");
    expect(h.selections).toEqual(["low", "auto"]);
    expect(h.select.value).toBe("auto");
  });

  it("restores the real value when a selection is not applied", async () => {
    const h = renderWithSelector({ apply: false });
    await h.choose("reducedEffects");
    expect(h.selections).toEqual(["reducedEffects"]);
    expect(h.select.value).toBe("auto");
  });

  it(`keeps the publish rate at no more than ${DIAGNOSTICS.PUBLISH_MAX_HZ} Hz while selections change`, async () => {
    const h = renderWithSelector();
    const values = ["low", "auto", "high", "reducedCadence", "auto"];
    for (let i = 0; i < 50; i++) {
      await h.choose(values[i % values.length]!);
      vi.advanceTimersByTime(100);
    }
    expect(h.selections).toHaveLength(50);
    expect(maxPerSecond(h.readAt)).toBeLessThanOrEqual(4);
  });
});
