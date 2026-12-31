// @vitest-environment jsdom
/**
 * Filter_Picker component (M5.1 Requirement 3) and its status line. jsdom has
 * no layout: this checks semantics, names, the selection path and the
 * loading and error states. Real keyboard checks belong to Playwright.
 */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import FaceFilterPicker from "./FaceFilterPicker.svelte";
import { describeFaceFilterStatus, FACE_FILTER_TEXT, type FaceFilterId, type FaceFilterStatus } from "./faceFilters";

let mounted: ReturnType<typeof mount> | null = null;
afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = "";
});

function render(props: { faceFilter: FaceFilterId; status?: FaceFilterStatus }) {
  const onselect = vi.fn();
  const onretry = vi.fn();
  mounted = mount(FaceFilterPicker, { target: document.body, props: { status: null, ...props, onselect, onretry } });
  flushSync();
  const radios = () => [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  return { onselect, onretry, radios };
}

describe("FaceFilterPicker", () => {
  it("is a named native radio group with a described option per filter", () => {
    const { radios } = render({ faceFilter: "off" });
    const group = document.querySelector("fieldset");
    expect(group?.querySelector("legend")?.textContent).toBe("Choose a face filter");
    expect(radios().map((r) => r.value)).toEqual(["off", "sunglasses"]);
    for (const radio of radios()) {
      expect(document.getElementById(radio.getAttribute("aria-labelledby")!)?.textContent).toBeTruthy();
      expect(document.getElementById(radio.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
      expect(radio.name).toBe("face-filter");
    }
    expect(radios()[0]!.checked).toBe(true);
  });

  it("sends a selection and restores the real selection when it is not applied", async () => {
    const { radios, onselect } = render({ faceFilter: "off" });
    radios()[1]!.click();
    expect(onselect).toHaveBeenCalledWith("sunglasses");
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
    expect(radios()[0]!.checked).toBe(true);
  });

  it("shows a polite loading line and an error alert with retry", () => {
    const loading = render({ faceFilter: "sunglasses", status: { kind: "loading", text: FACE_FILTER_TEXT.LOADING } });
    const line = document.querySelector('[data-testid="face-filter-status"]');
    expect(line?.getAttribute("role")).toBe("status");
    expect(document.querySelector("button")).toBeNull();
    expect(loading.radios()[1]!.checked).toBe(true);
    unmount(mounted!);
    mounted = null;
    const failed = render({ faceFilter: "sunglasses", status: { kind: "error", text: FACE_FILTER_TEXT.FAILED } });
    expect(document.querySelector('[data-testid="face-filter-status"]')?.getAttribute("role")).toBe("alert");
    const retry = document.querySelector<HTMLButtonElement>("button");
    expect(retry?.textContent).toBe(FACE_FILTER_TEXT.RETRY);
    retry!.click();
    expect(failed.onretry).toHaveBeenCalledTimes(1);
  });
});

describe("describeFaceFilterStatus", () => {
  const base = { phase: "running", faceFilter: "sunglasses" as FaceFilterId, faceFilterError: false, models: "ready", failedModels: [] as string[] };
  it("shows nothing for Off, a ready filter or a stopped camera", () => {
    expect(describeFaceFilterStatus({ ...base, faceFilter: "off", faceFilterError: true })).toBeNull();
    expect(describeFaceFilterStatus(base)).toBeNull();
    expect(describeFaceFilterStatus({ ...base, phase: "idle", models: "loading" })).toBeNull();
  });
  it("reports loading, a face-model failure and a filter failure", () => {
    expect(describeFaceFilterStatus({ ...base, models: "loading" })?.kind).toBe("loading");
    expect(describeFaceFilterStatus({ ...base, models: "error", failedModels: ["face"] })).toEqual({ kind: "error", text: FACE_FILTER_TEXT.MODEL_FAILED });
    // A hand-model failure is the gesture tracking error, not the filter's.
    expect(describeFaceFilterStatus({ ...base, models: "error", failedModels: ["hand"] })).toBeNull();
    expect(describeFaceFilterStatus({ ...base, faceFilterError: true })).toEqual({ kind: "error", text: FACE_FILTER_TEXT.FAILED });
  });
});
