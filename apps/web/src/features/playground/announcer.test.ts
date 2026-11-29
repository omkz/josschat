import { describe, expect, it } from "vitest";
import {
  ANNOUNCER_TIMING,
  createAnnouncer,
  describeRenderError,
  RENDER_RECOVERING_MESSAGE,
  RENDER_RETRY_LABEL,
  RESUMED_ANNOUNCEMENT,
  type AnnouncerInput,
  type AnnouncerStep,
} from "./announcer";
import { describeCameraStatus } from "./cameraStatus";
import {
  LOOP_ERROR_MESSAGE,
  PAUSED_STATE_MESSAGE,
  STRUGGLING_NOTICE,
  TRACKING_ERROR_MESSAGE,
  TRACKING_RETRY_ANNOUNCEMENT,
} from "./captureStatus";

const { TRACKING_SETTLE_MS: SETTLE, TRACKING_MIN_INTERVAL_MS: INTERVAL } = ANNOUNCER_TIMING;

const idle: AnnouncerInput = {
  cameraState: "idle",
  cameraError: null,
  phase: "idle",
  activeEffect: "spell",
  models: "idle",
  tracked: false,
  renderError: null,
};
const running: AnnouncerInput = { ...idle, cameraState: "active", phase: "running", models: "ready" };

/** Drives one announcer, honouring `recheckAtMs` like the view's timer. */
function driver(initial: AnnouncerInput = idle) {
  const announcer = createAnnouncer();
  let input = initial;
  let now = 0;
  let recheck: number | null = null;
  const polite: string[] = [];
  const assertive: string[] = [];
  const apply = (r: AnnouncerStep) => {
    if (r.polite !== null) polite.push(r.polite);
    if (r.assertive !== null) assertive.push(r.assertive);
    recheck = r.recheckAtMs;
  };
  apply(announcer.step(input, now));
  return {
    polite,
    assertive,
    get recheck() {
      return recheck;
    },
    set(patch: Partial<AnnouncerInput>) {
      input = { ...input, ...patch };
      apply(announcer.step(input, now));
    },
    /** Advances time, firing the recheck timer if it falls due. */
    advance(ms: number) {
      const target = now + ms;
      while (recheck !== null && recheck <= target) {
        now = recheck;
        apply(announcer.step(input, now));
      }
      now = target;
    },
  };
}

describe("announcer wording and dedupe (14.8)", () => {
  it("announces nothing for the initial state", () => {
    const d = driver();
    expect(d.polite).toEqual([]);
    expect(d.assertive).toEqual([]);
  });

  it("announces camera state changes with the camera status text", () => {
    const d = driver();
    d.set({ cameraState: "requesting" });
    d.set({ cameraState: "denied", cameraError: { reason: "permission-denied", errorName: "NotAllowedError" } });
    expect(d.polite).toEqual([
      describeCameraStatus("requesting", null).announcement,
      describeCameraStatus("denied", { reason: "permission-denied", errorName: null }).announcement,
    ]);
  });

  it("does not repeat an unchanged announcement on unrelated input changes", () => {
    const d = driver();
    d.set({ cameraState: "requesting" });
    d.set({ cameraState: "requesting", activeEffect: "ghost" });
    d.set({ cameraState: "requesting", activeEffect: "spell" });
    expect(d.polite).toHaveLength(1);
  });

  it("announces the Paused_State and the resume with distinct wording", () => {
    const d = driver(running);
    d.set({ phase: "paused", tracked: false });
    d.set({ phase: "running" });
    expect(d.polite[0]).toContain(PAUSED_STATE_MESSAGE);
    expect(d.polite[1]).toBe(RESUMED_ANNOUNCEMENT);
  });

  it("announces a tracking-model load failure once, politely", () => {
    const d = driver(running);
    d.set({ models: "loading" });
    d.set({ models: "error" });
    d.set({ models: "error", activeEffect: "spell" });
    expect(d.polite).toEqual(["Tracking models could not be loaded. Gesture control is unavailable."]);
    expect(d.assertive).toEqual([]);
  });

  it("names the failed model, announces a retry, and announces a tracking failure assertively", () => {
    const d = driver(running);
    d.set({ models: "error", failedModels: ["hand"] });
    d.set({ models: "loading", failedModels: [] });
    d.set({ models: "error", failedModels: ["hand"] });
    expect(d.polite).toEqual([
      "The hand tracking model could not be loaded. Gesture control is unavailable.",
      TRACKING_RETRY_ANNOUNCEMENT,
      "The hand tracking model could not be loaded. Gesture control is unavailable.",
    ]);
    d.set({ models: "idle", trackingFailed: true });
    expect(d.assertive).toEqual([TRACKING_ERROR_MESSAGE]);
  });

  it("announces loop and render errors assertively and clears the region when they end", () => {
    const d = driver(running);
    d.set({ phase: "error" });
    expect(d.assertive).toEqual([LOOP_ERROR_MESSAGE]);
    d.set({ phase: "idle", cameraState: "stopped" });
    expect(d.assertive).toEqual([LOOP_ERROR_MESSAGE, ""]);
    d.set({ renderError: "webgl-unsupported" });
    expect(d.assertive.at(-1)).toBe(describeRenderError("webgl-unsupported"));
    // Errors never go to the polite region.
    expect(d.polite.join(" ")).not.toContain(LOOP_ERROR_MESSAGE);
  });
});

describe("announcer tracking debounce (14.8)", () => {
  it("announces a tracking value only after it has held for the settle time", () => {
    const d = driver(running);
    d.set({ tracked: true });
    expect(d.polite).toEqual([]);
    expect(d.recheck).toBe(SETTLE);
    d.advance(SETTLE - 1);
    expect(d.polite).toEqual([]);
    d.advance(1);
    expect(d.polite).toEqual(["Hand tracked."]);
  });

  it("never announces a flicker shorter than the settle time", () => {
    const d = driver(running); // Baseline: "No hand detected." is already visible.
    for (let i = 0; i < 10; i++) {
      d.set({ tracked: true });
      d.advance(SETTLE / 4);
      d.set({ tracked: false });
      d.advance(SETTLE / 4);
    }
    d.advance(INTERVAL * 2);
    expect(d.polite).toEqual([]);
  });

  it("keeps tracking announcements at least the minimum interval apart", () => {
    const d = driver(running);
    d.set({ tracked: true });
    d.advance(SETTLE);
    d.set({ tracked: false });
    d.advance(SETTLE);
    expect(d.polite).toEqual(["Hand tracked."]);
    d.advance(INTERVAL - SETTLE - 1);
    expect(d.polite).toHaveLength(1);
    d.advance(1);
    expect(d.polite).toEqual(["Hand tracked.", "No hand detected."]);
  });

  it("uses the Active_Effect's subject and starts over on an effect switch", () => {
    const d = driver(running);
    d.set({ tracked: true });
    d.advance(SETTLE);
    d.set({ activeEffect: "ghost", models: "loading", tracked: false });
    d.set({ models: "ready", tracked: true });
    d.advance(SETTLE - 1);
    expect(d.polite).toEqual(["Hand tracked."]);
    d.advance(INTERVAL);
    expect(d.polite).toEqual(["Hand tracked.", "Face tracked."]);
  });

  it("does not repeat an unchanged tracking value after a pause and resume", () => {
    const d = driver(running);
    d.set({ tracked: true });
    d.advance(SETTLE);
    d.set({ phase: "paused", tracked: false });
    d.set({ phase: "running" });
    d.set({ tracked: true });
    d.advance(INTERVAL * 2);
    expect(d.polite).not.toContain("No hand detected.");
    expect(d.polite.filter((p) => p === "Hand tracked.")).toHaveLength(1);
    expect(d.polite.at(-1)).toBe(RESUMED_ANNOUNCEMENT);
  });

  it("announces nothing about tracking while the camera is off and schedules no recheck", () => {
    const d = driver();
    d.set({ tracked: true });
    d.advance(INTERVAL * 2);
    expect(d.polite).toEqual([]);
    expect(d.recheck).toBeNull();
  });
});

describe("announcer: device-struggling notice (13.6; task 34.4)", () => {
  it("announces once politely when the condition starts and clears the region when it ends", () => {
    const d = driver(running);
    d.set({ deviceStruggling: true });
    d.set({ deviceStruggling: true, activeEffect: "spell" });
    expect(d.polite).toEqual([STRUGGLING_NOTICE]);
    expect(d.assertive).toEqual([]);
    d.set({ deviceStruggling: false });
    expect(d.polite).toEqual([STRUGGLING_NOTICE, ""]);
    // A later episode is announced again.
    d.set({ deviceStruggling: true });
    expect(d.polite).toEqual([STRUGGLING_NOTICE, "", STRUGGLING_NOTICE]);
  });

  it("records the initial value without announcing it", () => {
    const d = driver({ ...running, deviceStruggling: true });
    d.set({ deviceStruggling: true, activeEffect: "spell" });
    expect(d.polite).toEqual([]);
  });

  it("does not clear the region when another announcement replaced the notice", () => {
    const d = driver(running);
    d.set({ deviceStruggling: true });
    d.set({ models: "error" });
    d.set({ deviceStruggling: false });
    expect(d.polite).toEqual([STRUGGLING_NOTICE, "Tracking models could not be loaded. Gesture control is unavailable."]);
  });

  it("is not announced while the camera is not active", () => {
    const d = driver();
    d.set({ deviceStruggling: true });
    expect(d.polite).toEqual([]);
  });
});

describe("announcer: render recovery (6.8; task 34.4)", () => {
  it("announces recovery assertively and clears it on restore", () => {
    const d = driver(running);
    d.set({ renderRecovering: true });
    expect(d.assertive).toEqual([RENDER_RECOVERING_MESSAGE]);
    d.set({ renderRecovering: false });
    expect(d.assertive).toEqual([RENDER_RECOVERING_MESSAGE, ""]);
    expect(d.polite).toEqual([]);
  });

  it("replaces the recovery status with the context-lost error, which names the retry control", () => {
    const d = driver(running);
    d.set({ renderRecovering: true });
    d.set({ renderRecovering: false, renderError: "context-lost" });
    expect(d.assertive).toEqual([RENDER_RECOVERING_MESSAGE, describeRenderError("context-lost")]);
    expect(describeRenderError("context-lost")).toContain(RENDER_RETRY_LABEL);
    // A successful retry or late restore clears it.
    d.set({ renderError: null });
    expect(d.assertive.at(-1)).toBe("");
  });
});
