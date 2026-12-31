import { describe, expect, it } from "vitest";
import type { GestureEvent, GestureStepResult } from "../../engines/gestures/gestureEngine";
import { createFireballContext, FIREBALL, reduceFireball } from "../../engines/effects/fireball";
import { GHOST } from "../../engines/effects/ghost";
import { createShieldContext, reduceShield } from "../../engines/effects/shield";
import { GESTURE } from "../../engines/gestures/constants";
import {
  createGestureState,
  flushGesturesOnResume,
  type GestureState,
} from "../../engines/gestures/gestureEngine";
import { QUALITY } from "../../engines/quality/qualityController";
import { RENDER_TIMING } from "../../engines/render/renderTiming";
import type { NormalizedPoint, TrackedHandObservation } from "../../engines/tracking/types";
import type { RenderInput } from "../../engines/render/effectVisual";
import { ModelLoadError, type ProcessFrameStatus, type TrackingModel } from "../../engines/tracking/trackingEngine";
import { describeCameraStatus } from "./cameraStatus";
import {
  describeCaptureStatus,
  describeTracking,
  PAUSED_STATE_LABEL,
  PAUSED_STATE_MESSAGE,
} from "./captureStatus";
import {
  createEffectContexts,
  createPlaygroundOrchestrator,
  fireballLockOf,
  routeGestureEvents,
  type ActiveEffectId,
  type ComboHook,
  type OrchestratorRender,
  type OrchestratorTracking,
  type FrameTapSample,
} from "./orchestrator";
import type { VideoFrameClock, VideoFrameInfo } from "../../engines/scheduler/videoFrameClock";
import { describeFaceFilterStatus, type FaceFilterId } from "./faceFilters";

/** Records `request`/`cancel` and runs callbacks only when the test flushes. */
function createFrames() {
  let nextHandle = 1;
  const pending = new Map<number, (time: number) => void>();
  let requested = 0;
  let cancelled = 0;
  return {
    host: {
      request(callback: (time: number) => void): number {
        requested += 1;
        const handle = nextHandle++;
        pending.set(handle, callback);
        return handle;
      },
      cancel(handle: number): void {
        if (pending.delete(handle)) cancelled += 1;
      },
    },
    /** Runs every pending callback once, like one browser animation frame. */
    flush(time = 0): void {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const cb of callbacks) cb(time);
    },
    get pendingCount() {
      return pending.size;
    },
    get requested() {
      return requested;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

/** A hand the tracking stand-in reports on every hand inference. */
interface ScriptedHand {
  readonly handId: number;
  readonly points: readonly NormalizedPoint[];
}

function createTracking(
  options: {
    failLoad?: boolean | (() => boolean);
    throwOnProcess?: () => boolean;
    hands?: () => readonly ScriptedHand[];
    /** Loads settle only on `resolveLoads()`, so a test can supersede one first. */
    deferLoads?: boolean;
  } = {},
) {
  const loaded = new Set<TrackingModel>();
  const calls = {
    pause: 0,
    resume: 0,
    processFrame: [] as TrackingModel[],
    cancelPendingLoads: 0,
    setActiveModels: [] as (readonly TrackingModel[])[],
    /** Models whose task a superseded load created and then closed. */
    closed: [] as TrackingModel[],
  };
  let paused = false;
  // Like the real engine: each call and `cancelPendingLoads` invalidate the request token.
  let token = 0;
  const pendingLoads: (() => void)[] = [];
  // Like the real engine: hands are published by a hand inference and cleared by pause.
  let latestHands: TrackedHandObservation[] = [];
  const tracking: OrchestratorTracking = {
    async setActiveModels(models) {
      calls.setActiveModels.push([...models]);
      const fail = typeof options.failLoad === "function" ? options.failLoad() : options.failLoad;
      // Like the real engine: unneeded models are released before the first await.
      for (const m of [...loaded]) if (!models.includes(m)) loaded.delete(m);
      const mine = ++token;
      if (options.deferLoads && models.length > 0) await new Promise<void>((resolve) => pendingLoads.push(resolve));
      if (fail) throw new ModelLoadError(models.map((model) => ({ model, cause: new Error("load failed") })));
      if (mine !== token) {
        // A stale resolution: the created task is closed, never registered.
        for (const m of models) if (!loaded.has(m)) calls.closed.push(m);
        return;
      }
      for (const m of models) loaded.add(m);
    },
    getLoadedModels: () => (["face", "hand"] as TrackingModel[]).filter((m) => loaded.has(m)),
    cancelPendingLoads() {
      calls.cancelPendingLoads += 1;
      token += 1;
    },
    processFrame(model, _video, timestampMs): ProcessFrameStatus {
      calls.processFrame.push(model);
      if (paused) return "paused";
      if (options.throwOnProcess?.()) throw new Error("inference failed");
      if (!loaded.has(model)) return "not-loaded";
      if (model === "hand" && options.hands) {
        latestHands = options.hands().map((h) => ({
          handId: h.handId,
          landmarks: h.points,
          smoothed: h.points,
          handedness: { categoryName: "Right", score: 1 },
          lastSeenAt: timestampMs,
        }));
      }
      return "ran";
    },
    getLatestHands: () => ({ hands: latestHands, producedAt: Number.NEGATIVE_INFINITY }),
    getLatestFace: () => ({ face: null, producedAt: Number.NEGATIVE_INFINITY }),
    drainExpiredHandIds: () => [],
    pause() {
      calls.pause += 1;
      paused = true;
      latestHands = [];
    },
    resume() {
      calls.resume += 1;
      paused = false;
    },
  };
  return {
    tracking,
    calls,
    resolveLoads() {
      for (const resolve of pendingLoads.splice(0)) resolve();
    },
  };
}

function createRender(options: { throwOnRender?: () => boolean } = {}) {
  const calls = {
    pause: 0,
    resume: 0,
    renders: [] as { nowMs: number; deltaMs: number }[],
    activeEffects: [] as (string | null)[],
    faceFilters: [] as (string | null | undefined)[],
    fireballs: [] as (RenderInput["fireball"])[],
    tiers: [] as string[],
  };
  const render: OrchestratorRender = {
    render(input: RenderInput, deltaMs: number) {
      if (options.throwOnRender?.()) throw new Error("render failed");
      calls.renders.push({ nowMs: input.nowMs, deltaMs });
      calls.activeEffects.push(input.activeEffect);
      calls.faceFilters.push(input.faceFilter);
      calls.fireballs.push(input.fireball);
    },
    pause() {
      calls.pause += 1;
    },
    resume() {
      calls.resume += 1;
    },
    setRenderScale() {},
    setQualityTier(name) {
      calls.tiers.push(name);
    },
  };
  return { render, calls };
}

/** A `<video>` stand-in whose frame advances on demand. */
function createVideo() {
  const video = { currentTime: 0, readyState: 4, videoWidth: 640, videoHeight: 480 };
  return { element: video as unknown as HTMLVideoElement, advance: () => (video.currentTime += 1 / 30) };
}

function setup(
  options: {
    hidden?: boolean;
    failLoad?: boolean | (() => boolean);
    throwOnProcess?: () => boolean;
    throwOnRender?: () => boolean;
    hands?: () => readonly ScriptedHand[];
    activeEffect?: ActiveEffectId;
    combo?: ComboHook;
    trackingEnabled?: boolean;
    deferLoads?: boolean;
    videoFrameClock?: VideoFrameClock;
    renderResult?: () => boolean;
    faceFilter?: FaceFilterId;
    filterVisuals?: { activate(filter: FaceFilterId): void; dispose?(): void };
  } = {},
) {
  let time = 1000;
  let hidden = options.hidden ?? false;
  const frames = createFrames();
  const t = createTracking({
    failLoad: options.failLoad,
    throwOnProcess: options.throwOnProcess,
    hands: options.hands,
    deferLoads: options.deferLoads,
  });
  const r = createRender({ throwOnRender: options.throwOnRender });
  const video = createVideo();
  const orchestrator = createPlaygroundOrchestrator({
    tracking: t.tracking,
    render: r.render,
    frames: frames.host,
    now: () => time,
    isPageHidden: () => hidden,
    activeEffect: options.activeEffect,
    combo: options.combo,
    trackingEnabled: options.trackingEnabled,
    videoFrameClock: options.videoFrameClock,
    faceFilter: options.faceFilter,
    filterVisuals: options.filterVisuals,
  });
  if (options.renderResult) {
    const record = r.render.render.bind(r.render);
    const renderResult = options.renderResult;
    r.render.render = (input, deltaMs) => {
      record(input, deltaMs);
      return renderResult();
    };
  }
  return {
    orchestrator,
    now: () => time,
    frames,
    tracking: t.calls,
    loadedModels: () => t.tracking.getLoadedModels(),
    resolveLoads: t.resolveLoads,
    render: r.calls,
    video,
    /** Advances the clock and the video, then runs one animation frame. */
    frame(ms = 33) {
      time += ms;
      video.advance();
      frames.flush(time);
    },
    advanceClock(ms: number) {
      time += ms;
    },
    setHidden(value: boolean) {
      hidden = value;
      orchestrator.setPageHidden(value);
    },
  };
}

const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("single animation-frame loop (6.2, design Runtime loop ownership)", () => {
  it("keeps exactly one frame registered and renders once per frame", async () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
    expect(s.frames.pendingCount).toBe(1);

    await flushPromises(); // model load resolves
    expect(s.orchestrator.getSnapshot().models).toBe("ready");

    for (let i = 0; i < 5; i++) {
      s.frame();
      expect(s.frames.pendingCount).toBe(1);
    }
    expect(s.render.renders).toHaveLength(5);
    // First delta after start is 0; later ones are the measured frame gap.
    expect(s.render.renders.map((c) => c.deltaMs)).toEqual([0, 33, 33, 33, 33]);
    expect(s.tracking.processFrame.every((m) => m === "hand")).toBe(true);
    expect(s.tracking.processFrame.length).toBeGreaterThan(0);
  });

  it("does not register a second frame when start is called again", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.orchestrator.start(s.video.element);
    expect(s.frames.requested).toBe(1);
    expect(s.frames.pendingCount).toBe(1);
  });

  it("passes a clamped delta after a long gap", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.frame();
    s.frame(5000);
    expect(s.render.renders.at(-1)!.deltaMs).toBe(RENDER_TIMING.MAX_DELTA_MS);
  });
});

describe("None effect (M2.5 8.2, 8.5)", () => {
  it("runs no inference and passes a null effect to the engines, also after switching back from Spell", async () => {
    const palm = { handId: 1, points: Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 })) };
    const s = setup({ activeEffect: "none", hands: () => [palm] });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.frame();
    s.frame();
    expect(s.tracking.processFrame).toEqual([]);
    expect(s.render.activeEffects).toEqual([null, null]);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "none", models: "ready", tracked: false });

    s.orchestrator.setActiveEffect("spell");
    await flushPromises();
    s.frame();
    expect(s.render.activeEffects.at(-1)).toBe("spell");
    expect(s.tracking.processFrame.length).toBeGreaterThan(0);

    s.orchestrator.setActiveEffect("none");
    await flushPromises();
    const inferences = s.tracking.processFrame.length;
    s.frame();
    expect(s.tracking.processFrame).toHaveLength(inferences);
    expect(s.render.activeEffects.at(-1)).toBeNull();
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "none", tracked: false });
  });
});

describe("visibility fan-out (6.6, 6.7, 6.15, 6.16)", () => {
  it("pauses tracking and rendering on hide and resumes them on show", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.frame();
    const rendersBefore = s.render.renders.length;
    const resumesBefore = { tracking: s.tracking.resume, render: s.render.resume };

    s.setHidden(true);
    const paused = s.orchestrator.getSnapshot();
    expect(paused.phase).toBe("paused");
    expect(paused.compositeMayBeFrozen).toBe(true);
    expect(s.frames.pendingCount).toBe(0);
    expect(s.tracking.pause).toBe(1);
    expect(s.render.pause).toBe(1);

    // No tracking or rendering while hidden, even if a stray frame flush happens.
    s.frame();
    s.frame();
    expect(s.render.renders.length).toBe(rendersBefore);

    s.setHidden(false);
    const resumed = s.orchestrator.getSnapshot();
    expect(resumed.phase).toBe("running");
    expect(resumed.compositeMayBeFrozen).toBe(false);
    expect(resumed.pausedNotice).toBe(true);
    expect(s.tracking.resume).toBe(resumesBefore.tracking + 1);
    expect(s.render.resume).toBe(resumesBefore.render + 1);
    expect(s.frames.pendingCount).toBe(1);

    s.frame();
    expect(s.render.renders.length).toBe(rendersBefore + 1);

    s.orchestrator.dismissPausedNotice();
    expect(s.orchestrator.getSnapshot().pausedNotice).toBe(false);
  });

  it("starts the first frame after resume with a zero delta, not the hidden duration", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.frame();
    s.setHidden(true);
    s.advanceClock(60_000);
    s.setHidden(false);
    s.frame();
    expect(s.render.renders.at(-1)!.deltaMs).toBe(0);
  });

  it("enters the Paused_State directly when started while hidden", () => {
    const s = setup({ hidden: true });
    s.orchestrator.start(s.video.element);
    expect(s.orchestrator.getSnapshot().phase).toBe("paused");
    expect(s.frames.pendingCount).toBe(0);
    expect(s.tracking.pause).toBe(1);
    s.setHidden(false);
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
    expect(s.frames.pendingCount).toBe(1);
  });

  it("ignores repeated hide events and visibility changes while idle", () => {
    const s = setup();
    s.setHidden(true);
    s.setHidden(false);
    expect(s.tracking.pause).toBe(0);
    expect(s.frames.requested).toBe(0);

    s.orchestrator.start(s.video.element);
    s.setHidden(true);
    s.setHidden(true);
    expect(s.tracking.pause).toBe(1);
    expect(s.render.pause).toBe(1);
  });
});

describe("stop, errors and dispose", () => {
  it("stop cancels the frame, cancels pending loads and returns effects to neutral", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.orchestrator.stop();
    const snap = s.orchestrator.getSnapshot();
    expect(snap.phase).toBe("idle");
    expect(snap.models).toBe("idle");
    expect(s.frames.pendingCount).toBe(0);
    expect(s.frames.cancelled).toBe(1);
    expect(s.tracking.cancelPendingLoads).toBe(1);
    // Stop pauses tracking so no landmarks survive into a restart.
    expect(s.tracking.pause).toBe(1);
    const effects = s.orchestrator.getEffects();
    expect(effects.fireball.state).toBe("idle");
    expect(effects.ghost.state).toBe("neutral");
    expect(effects.shield.state).toBe("lowered");

    // A hide after stop does not pause anything again (the camera is already off).
    s.setHidden(true);
    expect(s.tracking.pause).toBe(1);
    expect(s.render.pause).toBe(0);
  });

  it("stop while paused clears the Paused_State and a later start runs again", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.setHidden(true);
    s.orchestrator.stop();
    expect(s.orchestrator.getSnapshot().compositeMayBeFrozen).toBe(false);
    s.setHidden(false);
    s.orchestrator.start(s.video.element);
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
    expect(s.tracking.resume).toBeGreaterThan(0);
    expect(s.frames.pendingCount).toBe(1);
  });

  it("stops the loop and reports an error when a tick throws, and recovers on restart", () => {
    let fail = false;
    const s = setup({ throwOnRender: () => fail });
    s.orchestrator.start(s.video.element);
    s.frame();
    fail = true;
    s.frame();
    const snap = s.orchestrator.getSnapshot();
    expect(snap.phase).toBe("error");
    expect(snap.error?.kind).toBe("tick-failed");
    expect(s.frames.pendingCount).toBe(0);

    fail = false;
    s.orchestrator.stop();
    s.orchestrator.start(s.video.element);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "running", error: null });
    s.frame();
    expect(s.frames.pendingCount).toBe(1);
  });

  it("names the failed models and reloads them on retry (4.9)", async () => {
    let fail = true;
    const s = setup({ failLoad: () => fail });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    expect(s.orchestrator.getSnapshot()).toMatchObject({ models: "error", failedModels: ["hand"], phase: "running" });
    // Fallback_Controls stay usable while the models are missing.
    expect(s.orchestrator.dispatchFallback("fireball.summon")).toBe(true);

    fail = false;
    expect(s.orchestrator.retryTracking()).toBe(true);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ models: "loading", failedModels: [] });
    await flushPromises();
    expect(s.orchestrator.getSnapshot().models).toBe("ready");
    expect(s.orchestrator.retryTracking()).toBe(false);
  });

  it("stops only tracking when the tracking stage throws and keeps rendering and fallbacks (15.4)", async () => {
    let fail = false;
    const s = setup({ throwOnProcess: () => fail });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.frame();
    fail = true;
    s.frame(100); // hand model due
    const snap = s.orchestrator.getSnapshot();
    expect(snap).toMatchObject({ phase: "running", tracked: false, error: { kind: "tick-failed", component: "tracking" } });
    expect(s.frames.pendingCount).toBe(1);

    const inferences = s.tracking.processFrame.length;
    const renders = s.render.renders.length;
    s.frame();
    s.frame();
    expect(s.tracking.processFrame.length).toBe(inferences);
    expect(s.render.renders.length).toBe(renders + 2);
    expect(s.orchestrator.dispatchFallback("fireball.summon")).toBe(true);

    fail = false;
    expect(s.orchestrator.retryTracking()).toBe(true);
    expect(s.orchestrator.getSnapshot().error).toBeNull();
    await flushPromises();
    s.frame();
    expect(s.tracking.processFrame.length).toBeGreaterThan(inferences);
    expect(s.orchestrator.getSnapshot().models).toBe("ready");
  });

  it("reports a model-load failure without stopping the loop", async () => {
    const s = setup({ failLoad: true });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    expect(s.orchestrator.getSnapshot().models).toBe("error");
    s.frame();
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
    expect(s.render.renders).toHaveLength(1);
  });

  it("ignores a model load that settles after stop", async () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.orchestrator.stop();
    await flushPromises();
    expect(s.orchestrator.getSnapshot().models).toBe("idle");
  });

  it("dispose cancels the frame and turns later calls into no-ops", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.orchestrator.dispose();
    expect(s.frames.pendingCount).toBe(0);
    s.orchestrator.start(s.video.element);
    s.setHidden(true);
    expect(s.frames.pendingCount).toBe(0);
    expect(s.tracking.pause).toBe(0);
    expect(s.orchestrator.getSnapshot().phase).toBe("disposed");
  });

  it("publishes snapshots only when a UI-meaningful field changes", () => {
    const s = setup();
    const seen: string[] = [];
    s.orchestrator.subscribe((snap) => seen.push(snap.phase));
    s.orchestrator.start(s.video.element);
    const count = seen.length;
    s.frame();
    s.frame();
    s.frame();
    expect(seen.length).toBe(count);
  });
});

// Synthetic hand (same construction as gestureEngine.test.ts): wrist at origin, fingers +y, palm units.
type Shape = { fingers: [boolean, boolean, boolean, boolean]; thumbOut: boolean };
const OPEN_PALM: Shape = { fingers: [true, true, true, true], thumbOut: true };
const SHIELD_POSE: Shape = { fingers: [true, true, true, true], thumbOut: false };
const VICTORY: Shape = { fingers: [true, true, false, false], thumbOut: false };
const FIST: Shape = { fingers: [false, false, false, false], thumbOut: false };
const MCP: ReadonlyArray<readonly [number, number]> = [
  [-0.3, 0.95],
  [0, 1],
  [0.25, 0.95],
  [0.48, 0.85],
];
function handPoints(shape: Shape, cx = 0.5): NormalizedPoint[] {
  const local: Array<[number, number]> = Array.from({ length: 21 }, () => [0, 0] as [number, number]);
  local[1] = [-0.2, 0.2];
  local[2] = [-0.4, 0.4];
  local[3] = shape.thumbOut ? [-0.55, 0.6] : [-0.15, 0.5];
  local[4] = shape.thumbOut ? [-0.7, 0.8] : [0.1, 0.55];
  MCP.forEach(([mx, my], f) => {
    const base = 5 + f * 4;
    local[base] = [mx, my];
    if (shape.fingers[f]) {
      local[base + 1] = [mx, my + 0.45];
      local[base + 2] = [mx, my + 0.73];
      local[base + 3] = [mx, my + 0.98];
    } else {
      local[base + 1] = [mx, my + 0.35];
      local[base + 2] = [mx, my + 0.1];
      local[base + 3] = [mx * 0.8, 0.6];
    }
  });
  return local.map(([x, y]) => ({ x: cx + x * 0.2, y: 0.7 - y * 0.2, z: 0 }));
}

/** Frames needed to hold a pose past `GESTURE.MIN_HOLD_MS` at 33 ms per frame, with margin. */
const HOLD_FRAMES = Math.ceil(GESTURE.MIN_HOLD_MS / 33) + 2;

describe("Timing_Baseline reset on resume (6.11-6.13)", () => {
  const HIDDEN_MS = 60_000;

  it("keeps effect time continuous across the pause and starts with a zero delta", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.frame();
    s.frame();
    const before = s.render.renders.at(-1)!.nowMs;
    s.setHidden(true);
    s.advanceClock(HIDDEN_MS);
    s.setHidden(false);
    s.frame(33);
    s.frame(33);
    const [first, second] = s.render.renders.slice(-2);
    expect(first).toEqual({ nowMs: before + 33, deltaMs: 0 });
    expect(second).toEqual({ nowMs: before + 66, deltaMs: 33 });
  });

  it("does not complete a pending hold from paused time: a held pose needs a fresh full hold", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    hands = [{ handId: 1, points: handPoints(OPEN_PALM) }];
    // Pending, not yet active: shorter than the minimum hold.
    s.frame();
    s.frame();
    s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");

    s.setHidden(true);
    s.advanceClock(HIDDEN_MS);
    s.setHidden(false);
    // The same hand id keeps the pose after resume; one frame is far below a full hold.
    s.frame();
    s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");

    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "summoned", lockedHandId: 1 });
  });

  it("cancels a Gesture_Driven_Sequence and lowers a gesture-raised Shield on resume, with no new start", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    hands = [{ handId: 1, points: handPoints(OPEN_PALM, 0.3) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    hands = [{ handId: 1, points: handPoints(FIST, 0.3) }, { handId: 2, points: handPoints(SHIELD_POSE, 0.7) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "charging", lockedHandId: 1 });
    expect(s.orchestrator.getEffects().shield).toMatchObject({ state: "raised", raisedBy: "gesture", raisedByHandId: 2 });

    s.setHidden(true);
    s.advanceClock(HIDDEN_MS);
    s.setHidden(false);
    // Ended by the resume itself, before any frame, through the normal hand-lost routing.
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "idle", sequenceKind: "none" });
    expect(s.orchestrator.getEffects().shield.state).toBe("lowered");

    // The poses are still held after resume: nothing starts on the first frames.
    s.frame();
    s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");
    expect(s.orchestrator.getEffects().shield.state).toBe("lowered");
  });

  it("continues a released Fireball's flight from where it was paused", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    for (const shape of [OPEN_PALM, FIST, OPEN_PALM]) {
      hands = [{ handId: 1, points: handPoints(shape) }];
      for (let i = 0; i < HOLD_FRAMES; i++) {
        s.frame();
        if (s.orchestrator.getEffects().fireball.state === "released") break;
      }
    }
    const released = s.orchestrator.getEffects().fireball;
    expect(released.state).toBe("released");
    const elapsedBefore = s.render.renders.at(-1)!.nowMs - released.enteredAt;
    expect(elapsedBefore).toBeLessThan(FIREBALL.FLIGHT_DURATION_MS);

    s.setHidden(true);
    s.advanceClock(HIDDEN_MS);
    s.setHidden(false);
    s.frame();
    const after = s.orchestrator.getEffects().fireball;
    expect(after.state).toBe("released");
    expect(s.render.renders.at(-1)!.nowMs - after.enteredAt).toBe(elapsedBefore + 33);
  });

  it("makes no quality stage change from the paused interval", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    const tier = s.orchestrator.getSnapshot().qualityTier;
    const tierCalls = s.render.tiers.length;
    // 10 FPS (below the degrade threshold) for less than the degrade window.
    const slowFrames = Math.floor((QUALITY.DEGRADE_WINDOW_MS - 500) / 100);
    for (let i = 0; i < slowFrames; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot().qualityTier).toBe(tier);

    s.setHidden(true);
    s.advanceClock(HIDDEN_MS);
    s.setHidden(false);
    for (let i = 0; i < 5; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot().qualityTier).toBe(tier);
    expect(s.render.tiers.length).toBe(tierCalls);

    // A full slow window measured after resume still degrades normally.
    for (let i = 0; i < (QUALITY.DEGRADE_WINDOW_MS + 2000) / 100; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot().qualityTier).not.toBe(tier);
  });

  it("leaves a Manual_Sequence and a manual Shield untouched by the resume flush", () => {
    // A hand tracked before the pause with an active openPalm, while the Fireball runs a Manual_Sequence.
    const gesture: GestureState = {
      recentLock: null,
      perHand: {
        1: {
          lastSampleAt: 100,
          poseHold: {
            openPalm: { active: true, pendingSince: null },
            fist: { active: false, pendingSince: null },
            victory: { active: false, pendingSince: null },
            shieldPose: { active: true, pendingSince: null },
          },
        },
      },
    };
    const manualFireball = reduceFireball(createFireballContext(), {
      type: "fallback",
      action: "summon",
      now: 50,
    }).context;
    const manualShield = reduceShield(createShieldContext(), { type: "fallback", action: "toggle", now: 50 }).context;
    const effects = { ...createEffectContexts(), fireball: manualFireball, shield: manualShield };
    const step = flushGesturesOnResume(gesture, "spell", 200);
    const next = routeGestureEvents(effects, step, fireballLockOf(manualFireball), manualFireball.state);
    expect(step.events.map((e) => e.type)).toEqual(["gesture-end", "gesture-end", "hand-lost"]);
    expect(next.fireball).toBe(manualFireball);
    expect(next.shield).toBe(manualShield);
  });
});

describe("routeGestureEvents (gestureEngine.ts Fireball routing)", () => {
  const step = (events: GestureEvent[], fireballCandidate: number | null = null): GestureStepResult => ({
    state: createGestureState(),
    events,
    fireballCandidate,
  });
  const start = (pose: "openPalm" | "fist" | "shieldPose" | "victory", handId: number, now = 10): GestureEvent => ({
    type: "gesture-start",
    pose,
    handId,
    now,
  });

  it("summons only from the Fireball candidate while idle and unlocked", () => {
    const effects = createEffectContexts();
    const lock = fireballLockOf(effects.fireball);
    expect(lock).toBeNull();
    const ignored = routeGestureEvents(effects, step([start("openPalm", 2)], 1), lock, "idle");
    expect(ignored).toBe(effects);
    const summoned = routeGestureEvents(effects, step([start("openPalm", 1)], 1), lock, "idle");
    expect(summoned.fireball).toMatchObject({ state: "summoned", lockedHandId: 1, sequenceKind: "gesture" });
  });

  it("forwards only the Locked_Hand's events during a gesture sequence", () => {
    const summoned = routeGestureEvents(createEffectContexts(), step([start("openPalm", 1)], 1), null, "idle");
    const lock = fireballLockOf(summoned.fireball);
    const other = routeGestureEvents(summoned, step([start("fist", 2, 20)]), lock, "summoned");
    expect(other.fireball.state).toBe("summoned");
    const charged = routeGestureEvents(summoned, step([start("fist", 1, 20)]), lock, "summoned");
    expect(charged.fireball.state).toBe("charging");
  });

  it("sends shieldPose to Shield, victory to Ghost and hand-lost to Fireball and Shield", () => {
    const summoned = routeGestureEvents(createEffectContexts(), step([start("openPalm", 1)], 1), null, "idle");
    const lock = fireballLockOf(summoned.fireball);
    const next = routeGestureEvents(
      summoned,
      step([start("shieldPose", 2, 20), start("victory", 3, 20), { type: "hand-lost", handId: 1, now: 30 }]),
      lock,
      "summoned",
    );
    expect(next.shield).toMatchObject({ state: "raised", raisedByHandId: 2 });
    expect(next.ghost.victoryHands).toEqual([3]);
    // Losing the Locked_Hand cancels the gesture sequence.
    expect(next.fireball).toMatchObject({ state: "idle", lockedHandId: null, sequenceKind: "none" });
  });
});

describe("describeCaptureStatus (6.14)", () => {
  it("words the Paused_State and the Stopped_State differently", () => {
    const paused = describeCaptureStatus(describeCameraStatus("active", null), "active", "paused");
    const stopped = describeCaptureStatus(describeCameraStatus("stopped", null), "stopped", "idle");
    expect(paused.stateLabel).toBe(PAUSED_STATE_LABEL);
    expect(paused.message).toBe(PAUSED_STATE_MESSAGE);
    expect(paused.message).toContain("camera stays on");
    expect(paused.canStop).toBe(true);
    expect(stopped.stateLabel).toBe("Stopped");
    expect(stopped.message).toContain("camera is stopped");
    expect(stopped.message).not.toBe(paused.message);
  });

  it("describes tracking per loop phase and model status", () => {
    const base = { activeEffect: "spell", models: "ready", tracked: false } as const;
    expect(describeTracking({ ...base, phase: "idle" })).toBeNull();
    expect(describeTracking({ ...base, phase: "paused" })).toBe("Tracking paused.");
    expect(describeTracking({ ...base, phase: "running" })).toBe("No hand detected.");
    expect(describeTracking({ ...base, phase: "running", tracked: true })).toBe("Hand tracked.");
    expect(describeTracking({ ...base, phase: "running", models: "error" })).toContain("could not be loaded");
  });

  it("leaves the camera view unchanged outside the Paused_State", () => {
    const active = describeCameraStatus("active", null);
    expect(describeCaptureStatus(active, "active", "running")).toBe(active);
  });
});

describe("effect switch resets the previous Effect (7.3, 8.9, 9.12, 10.6)", () => {
  it("Spell → Ghost returns Fireball to idle and lowers the Shield; held poses start nothing", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    hands = [{ handId: 1, points: handPoints(OPEN_PALM, 0.3) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    hands = [{ handId: 1, points: handPoints(FIST, 0.3) }, { handId: 2, points: handPoints(SHIELD_POSE, 0.7) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("charging");
    expect(s.orchestrator.getEffects().shield.state).toBe("raised");

    s.orchestrator.setActiveEffect("ghost");
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "idle", sequenceKind: "none", lockedHandId: null });
    expect(s.orchestrator.getEffects().shield.state).toBe("lowered");
    expect(s.orchestrator.getSnapshot().activeEffect).toBe("ghost");

    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().ghost.state).toBe("neutral");
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");
  });

  it("Ghost → Spell resets a transformed Ghost to neutral, and a held victory needs a fresh hold after switching back", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands, activeEffect: "ghost" });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    hands = [{ handId: 1, points: handPoints(VICTORY) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().ghost.state).toBe("transformed");

    s.orchestrator.setActiveEffect("spell");
    expect(s.orchestrator.getEffects().ghost.state).toBe("neutral");
    s.frame();
    s.orchestrator.setActiveEffect("ghost");
    s.frame();
    s.frame();
    expect(s.orchestrator.getEffects().ghost.state).toBe("neutral");
  });
});

describe("large clock jumps (6.11-6.13, 17.15)", () => {
  const TEN_MINUTES_MS = 10 * 60_000;

  it("a 10-minute hidden interval yields a zero first delta, continuous effect time, no gesture-start and no quality change", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    const tier = s.orchestrator.getSnapshot().qualityTier;
    const tierCalls = s.render.tiers.length;
    // An Open_Palm pending for less than the minimum hold before the pause.
    hands = [{ handId: 1, points: handPoints(OPEN_PALM) }];
    s.frame();
    s.frame();
    s.frame();
    const before = s.render.renders.at(-1)!.nowMs;

    s.setHidden(true);
    s.advanceClock(TEN_MINUTES_MS);
    s.setHidden(false);
    s.frame(33);
    s.frame(33);

    const [first, second] = s.render.renders.slice(-2);
    expect(first).toEqual({ nowMs: before + 33, deltaMs: 0 });
    expect(second).toEqual({ nowMs: before + 66, deltaMs: 33 });
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "idle", sequenceKind: "none" });
    expect(s.orchestrator.getSnapshot().qualityTier).toBe(tier);
    expect(s.render.tiers.length).toBe(tierCalls);
  });

  it("the Quality_Controller never sees the 10-minute paused gap: slow time before and after does not add up to a degrade", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    const tier = s.orchestrator.getSnapshot().qualityTier;
    const tierCalls = s.render.tiers.length;
    // 10 FPS, below the degrade threshold, for just under one degrade window on each side of the pause.
    const slowFrames = Math.floor((QUALITY.DEGRADE_WINDOW_MS - 500) / 100);
    for (let i = 0; i < slowFrames; i++) s.frame(100);

    s.setHidden(true);
    s.advanceClock(TEN_MINUTES_MS);
    s.setHidden(false);
    for (let i = 0; i < slowFrames; i++) s.frame(100);

    expect(s.orchestrator.getSnapshot().qualityTier).toBe(tier);
    expect(s.render.tiers.length).toBe(tierCalls);
    // Every delta after resume is a frame gap, never the paused interval.
    expect(Math.max(...s.render.renders.map((r) => r.deltaMs))).toBeLessThanOrEqual(100);
  });

  it("a 10-minute stall without a visibility event (blocked main thread) clamps the delta and causes no quality change", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    const tier = s.orchestrator.getSnapshot().qualityTier;
    const tierCalls = s.render.tiers.length;
    // Healthy 30 FPS for more than one FPS window.
    for (let i = 0; i < 60; i++) s.frame(33);

    s.frame(TEN_MINUTES_MS);
    expect(s.render.renders.at(-1)!.deltaMs).toBe(RENDER_TIMING.MAX_DELTA_MS);
    expect(s.orchestrator.getSnapshot().phase).toBe("running");

    // One near-zero FPS sample is not a sustained degrade window; healthy frames clear it.
    for (let i = 0; i < (QUALITY.DEGRADE_WINDOW_MS + 2000) / 33; i++) s.frame(33);
    expect(s.render.renders.at(-1)!.deltaMs).toBe(33);
    expect(s.orchestrator.getSnapshot().qualityTier).toBe(tier);
    expect(s.render.tiers.length).toBe(tierCalls);
  });

  it("after a 10-minute stall without a visibility event, a pose first shown after the stall still needs a full hold", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.frame();
    s.frame();

    s.frame(TEN_MINUTES_MS);
    hands = [{ handId: 1, points: handPoints(OPEN_PALM) }];
    s.frame();
    s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");

    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "summoned", lockedHandId: 1 });
  });
});

describe("dispatchFallback (9.22, 11.2, 11.5, 11.7)", () => {
  it("rejects without a camera loop and for another Effect's control", () => {
    const s = setup();
    expect(s.orchestrator.dispatchFallback("fireball.summon")).toBe(false);
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");
    s.orchestrator.start(s.video.element);
    expect(s.orchestrator.dispatchFallback("ghost.toggle")).toBe(false);
    expect(s.orchestrator.getEffects().ghost.state).toBe("neutral");
  });

  it("applies the same reducer transition as a direct reduce at the current effect time", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.frame();
    const before = s.orchestrator.getEffects().fireball;
    const nowMs = s.render.renders.at(-1)!.nowMs;
    expect(s.orchestrator.dispatchFallback("fireball.summon")).toBe(true);
    expect(s.orchestrator.getEffects().fireball).toEqual(
      reduceFireball(before, { type: "fallback", action: "summon", now: nowMs }).context,
    );
    // An invalid action is rejected and changes nothing.
    const summoned = s.orchestrator.getEffects();
    expect(s.orchestrator.dispatchFallback("fireball.release")).toBe(false);
    expect(s.orchestrator.getEffects()).toBe(summoned);
  });

  it("publishes state names and validity only when they change", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.frame();
    const snapshots: unknown[] = [];
    s.orchestrator.subscribe((snap) => snapshots.push(snap));
    s.frame();
    s.frame();
    expect(snapshots).toHaveLength(0);

    s.orchestrator.dispatchFallback("fireball.summon");
    const snap = s.orchestrator.getSnapshot();
    expect(snapshots).toHaveLength(1);
    expect(snap.effectStates.fireball).toBe("summoned");
    expect(Object.fromEntries(snap.fallback.map((f) => [f.id, f.valid]))).toEqual({
      "fireball.summon": false,
      "fireball.charge": true,
      "fireball.release": false,
      "fireball.cancel": true,
      "shield.toggle": true,
    });
    s.frame();
    expect(s.orchestrator.getSnapshot()).toBe(snap);
  });

  it("re-enables the Ghost toggle once its cooldown passes, without an action", () => {
    const s = setup({ activeEffect: "ghost" });
    s.orchestrator.start(s.video.element);
    s.frame();
    expect(s.orchestrator.dispatchFallback("ghost.toggle")).toBe(true);
    const toggle = () => s.orchestrator.getSnapshot().fallback.find((f) => f.id === "ghost.toggle")!;
    expect(toggle().valid).toBe(false);
    s.frame(GHOST.TOGGLE_COOLDOWN_MS + 1);
    expect(toggle().valid).toBe(true);
    expect(s.orchestrator.dispatchFallback("ghost.returnToNeutral")).toBe(true);
    expect(s.orchestrator.getSnapshot().effectStates.ghost).toBe("neutral");
  });

  it("runs a full Manual_Sequence while the tracking models failed to load", async () => {
    const s = setup({ failLoad: true });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    expect(s.orchestrator.getSnapshot().models).toBe("error");
    s.frame();
    expect(s.orchestrator.dispatchFallback("fireball.summon")).toBe(true);
    expect(s.orchestrator.dispatchFallback("fireball.charge")).toBe(true);
    expect(s.orchestrator.dispatchFallback("fireball.release")).toBe(true);
    expect(s.orchestrator.getEffects().fireball.state).toBe("released");
    s.frame(FIREBALL.FLIGHT_DURATION_MS);
    expect(s.orchestrator.getEffects().fireball.state).toBe("cooldown");
    s.frame(FIREBALL.COOLDOWN_MS);
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");
    expect(s.orchestrator.dispatchFallback("shield.toggle")).toBe(true);
    expect(s.orchestrator.getEffects().shield).toMatchObject({ state: "raised", raisedBy: "manual" });
  });

  it("converts a Gesture_Driven_Sequence to a Manual_Sequence that survives hand loss", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    hands = [{ handId: 1, points: handPoints(OPEN_PALM) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "summoned", sequenceKind: "gesture", lockedHandId: 1 });

    expect(s.orchestrator.dispatchFallback("fireball.charge")).toBe(true);
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "charging", sequenceKind: "manual", lockedHandId: null });

    // The formerly locked hand's gestures no longer drive the sequence.
    hands = [{ handId: 1, points: handPoints(FIST) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    hands = [{ handId: 1, points: handPoints(OPEN_PALM) }];
    for (let i = 0; i < HOLD_FRAMES; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("charging");

    // Hand loss well beyond the loss grace period does not cancel it.
    hands = [];
    const lossFrames = Math.ceil((GESTURE.LOSS_GRACE_MS * 3) / 33);
    for (let i = 0; i < lossFrames; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "charging", sequenceKind: "manual" });

    expect(s.orchestrator.dispatchFallback("fireball.release")).toBe(true);
    expect(s.orchestrator.getEffects().fireball.state).toBe("released");
  });
});

describe("diagnostics collection (12.1, 12.2, 12.4, 6.11, 6.14)", () => {
  it("records every tick without publishing, and measures after a full window", async () => {
    const s = setup();
    const published: unknown[] = [];
    s.orchestrator.subscribe((snap) => published.push(snap));
    expect(s.orchestrator.diagnostics.getSnapshot().captureState).toBe("idle");
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.frame(20);
    const publishedAfterFirstFrame = published.length;
    for (let i = 0; i < 60; i++) s.frame(20);
    // Per-frame measurements never go through subscribe.
    expect(published.length).toBe(publishedAfterFirstFrame);

    const d = s.orchestrator.diagnostics.getSnapshot();
    expect(d.captureState).toBe("active");
    expect(d.renderFps).toBe(50);
    expect(d.tickRate).toBe(50);
    // M4.3: the fake video has no requestVideoFrameCallback, so the camera rate is "not measured".
    expect(d.cameraFps).toBeNull();
    expect(d.hand.required).toBe(true);
    expect(d.hand.trackingHz).not.toBeNull();
    expect(d.face.required).toBe(false);
    expect(d.cameraResolution).toEqual({ width: 640, height: 480 });
    expect(d.qualityTier).toBe(s.orchestrator.getSnapshot().qualityTier);
    expect(s.orchestrator.diagnostics.getQualityTierHistory()).toHaveLength(1);
  });

  it("reports Paused, then resets every window on resume so paused time is excluded", async () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    await flushPromises();
    for (let i = 0; i < 60; i++) s.frame(20);
    expect(s.orchestrator.diagnostics.getSnapshot().renderFps).toBe(50);

    s.setHidden(true);
    expect(s.orchestrator.diagnostics.getSnapshot().captureState).toBe("paused");
    s.advanceClock(10_000);
    s.setHidden(false);
    let d = s.orchestrator.diagnostics.getSnapshot();
    expect(d.captureState).toBe("active");
    expect(d.renderFps).toBeNull();

    for (let i = 0; i < 51; i++) s.frame(20);
    d = s.orchestrator.diagnostics.getSnapshot();
    expect(d.renderFps).toBe(50);
  });

  it("reports Stopped after a stop and forgets the camera", async () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.orchestrator.setCameraSettings({ width: 1280, height: 720, frameRate: 30 });
    await flushPromises();
    s.frame(20);
    s.orchestrator.stop();
    const d = s.orchestrator.diagnostics.getSnapshot();
    expect(d.captureState).toBe("stopped");
    expect(d.cameraSettings).toBeNull();
    expect(d.cameraResolution).toBeNull();
    expect(d.renderFps).toBeNull();
  });

  it("reports error after a failing tick", () => {
    const s = setup({ throwOnRender: () => true });
    s.orchestrator.start(s.video.element);
    s.frame(20);
    expect(s.orchestrator.diagnostics.getSnapshot().captureState).toBe("error");
  });
});
describe("device-struggling notice (13.6)", () => {
  it("mirrors the Quality_Controller flag on transitions only and keeps a dismissal until the condition recurs", () => {
    const s = setup();
    const published: { deviceStruggling: boolean; strugglingNotice: boolean }[] = [];
    s.orchestrator.subscribe((snap) => published.push({ deviceStruggling: snap.deviceStruggling, strugglingNotice: snap.strugglingNotice }));
    s.orchestrator.start(s.video.element);
    const slowUntilStruggling = () => {
      for (let i = 0; i < 400 && !s.orchestrator.getSnapshot().deviceStruggling; i++) s.frame(100);
    };
    // 10 FPS until every stage is exhausted and a full slow window passes at the lowest tier.
    slowUntilStruggling();
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "low", deviceStruggling: true, strugglingNotice: true });
    // Exactly one false -> true transition was published, and further slow frames publish nothing.
    const flips = published.filter((p, i) => p.deviceStruggling !== (published[i - 1]?.deviceStruggling ?? false));
    expect(flips).toEqual([{ deviceStruggling: true, strugglingNotice: true }]);
    const before = published.length;
    for (let i = 0; i < 20; i++) s.frame(100);
    expect(published.length).toBe(before);

    s.orchestrator.dismissStrugglingNotice();
    expect(s.orchestrator.getSnapshot()).toMatchObject({ deviceStruggling: true, strugglingNotice: false });
    for (let i = 0; i < 20; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot().strugglingNotice).toBe(false);

    // Condition ends (fast frames for less than the recover window), then recurs.
    for (let i = 0; i < 120; i++) s.frame(16);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "low", deviceStruggling: false, strugglingNotice: false });
    slowUntilStruggling();
    expect(s.orchestrator.getSnapshot()).toMatchObject({ deviceStruggling: true, strugglingNotice: true });

    // Stop clears it.
    s.orchestrator.stop();
    expect(s.orchestrator.getSnapshot()).toMatchObject({ deviceStruggling: false, strugglingNotice: false });
  });
});
describe("manual quality selection (13.5, 13.7)", () => {
  it("holds the selected tier against slow frames, resumes on Automatic and records both in the history", async () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    await flushPromises();
    const pauses = s.tracking.pause;
    const loads = s.tracking.cancelPendingLoads;

    s.orchestrator.setQualitySelection("reducedResolution");
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "running", models: "ready", qualityTier: "reducedResolution", qualityMode: "manual" });
    for (let i = 0; i < 200; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "reducedResolution", qualityMode: "manual", deviceStruggling: false });

    s.orchestrator.setQualitySelection("auto");
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "reducedResolution", qualityMode: "auto" });
    for (let i = 0; i < 200; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot().qualityTier).toBe("low");

    // The camera loop and tracking were never interrupted.
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "running", models: "ready" });
    expect(s.tracking.pause).toBe(pauses);
    expect(s.tracking.cancelPendingLoads).toBe(loads);

    const history = s.orchestrator.diagnostics.getQualityTierHistory().map(({ tier, mode }) => ({ tier, mode }));
    expect(history.slice(0, 3)).toEqual([
      { tier: "high", mode: "auto" },
      { tier: "reducedResolution", mode: "manual" },
      { tier: "reducedResolution", mode: "auto" },
    ]);
    expect(s.orchestrator.diagnostics.getSnapshot()).toMatchObject({ qualityTier: "low", qualityMode: "auto" });
  });
});
describe("struggling notice and manual tiers (13.6, 13.7; task 34.4)", () => {
  it("flags struggling only at the lowest tier while automatic degradation runs", () => {
    const s = setup();
    const published: { tier: string; struggling: boolean; notice: boolean }[] = [];
    s.orchestrator.subscribe((snap) =>
      published.push({ tier: snap.qualityTier, struggling: snap.deviceStruggling, notice: snap.strugglingNotice }),
    );
    s.orchestrator.start(s.video.element);
    for (let i = 0; i < 400 && !s.orchestrator.getSnapshot().deviceStruggling; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "low", deviceStruggling: true });
    // Every intermediate tier was passed through without the flag.
    const tiersSeen = new Set(published.map((p) => p.tier));
    expect([...tiersSeen]).toEqual(["high", "reducedCadence", "reducedResolution", "reducedEffects", "low"]);
    for (const p of published) if (p.struggling || p.notice) expect(p.tier).toBe("low");
  });

  it("a manual Low holds against fast frames, still shows the notice when slow, and a higher manual tier clears it", async () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    await flushPromises();

    s.orchestrator.setQualitySelection("low");
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "low", qualityMode: "manual", deviceStruggling: false });
    // 60 FPS for 30 s would recover several stages in automatic mode.
    for (let i = 0; i < 1800; i++) s.frame(16);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "low", qualityMode: "manual", deviceStruggling: false });

    for (let i = 0; i < 400 && !s.orchestrator.getSnapshot().deviceStruggling; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot()).toMatchObject({
      qualityTier: "low",
      qualityMode: "manual",
      deviceStruggling: true,
      strugglingNotice: true,
    });

    // A higher manual tier ends the condition at once and never brings it back.
    s.orchestrator.setQualitySelection("high");
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "high", deviceStruggling: false, strugglingNotice: false });
    for (let i = 0; i < 200; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "high", qualityMode: "manual", deviceStruggling: false });
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "running", models: "ready" });
  });

  it("keeps the manual selection across camera stop and start", async () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.orchestrator.setQualitySelection("reducedEffects");
    s.orchestrator.stop();
    s.orchestrator.start(s.video.element);
    await flushPromises();
    for (let i = 0; i < 200; i++) s.frame(100);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ qualityTier: "reducedEffects", qualityMode: "manual" });
  });
});

describe("Gesture_Mode (M3.2)", () => {
  /** Release hook stand-in: records calls and returns the scripted send result. */
  function comboHook(sent: boolean) {
    const hook = { releases: 0, isBlocked: false };
    const combo: ComboHook = {
      release: () => {
        hook.releases += 1;
        return sent;
      },
      blocked: () => hook.isBlocked,
    };
    return { hook, combo };
  }
  const hold = (s: ReturnType<typeof setup>, frames = HOLD_FRAMES) => {
    for (let i = 0; i < frames; i++) s.frame();
  };
  /** Frames until the Gesture_Engine reports a hand gone for longer than the loss grace. */
  const LOSS_FRAMES = Math.ceil(GESTURE.LOSS_GRACE_MS / 33) + 3;

  async function performCombo(sent: boolean) {
    let hands: ScriptedHand[] = [];
    const { hook, combo } = comboHook(sent);
    const s = setup({ activeEffect: "gesture", hands: () => hands, combo });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    hands = [{ handId: 1, points: handPoints(OPEN_PALM) }];
    hold(s);
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "summoned", lockedHandId: 1 });
    hands = [{ handId: 1, points: handPoints(FIST) }];
    hold(s);
    expect(s.orchestrator.getEffects().fireball.state).toBe("charging");
    hands = [{ handId: 1, points: handPoints(OPEN_PALM) }];
    for (let i = 0; i < HOLD_FRAMES && s.orchestrator.getEffects().fireball.state !== "released"; i++) s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("released");
    return { s, hook };
  }

  it("calls combo.release once; a sent throw hides the in-canvas projectile while released", async () => {
    const { s, hook } = await performCombo(true);
    expect(hook.releases).toBe(1);
    expect(s.render.fireballs.at(-1)).toBeNull();
    s.frame();
    expect(s.orchestrator.getEffects().fireball.state).toBe("released");
    expect(s.render.fireballs.at(-1)).toBeNull();
    // The held palm and the remaining flight call nothing again.
    s.frame(FIREBALL.FLIGHT_DURATION_MS);
    expect(s.orchestrator.getEffects().fireball.state).toBe("cooldown");
    expect(s.render.fireballs.at(-1)).toMatchObject({ state: "cooldown" });
    expect(hook.releases).toBe(1);
  });

  it("keeps the local projectile when combo.release reports no send", async () => {
    const { s, hook } = await performCombo(false);
    expect(hook.releases).toBe(1);
    expect(s.render.fireballs.at(-1)).toMatchObject({ state: "released" });
  });

  it("ignores Victory mid-combo, resets on hand loss and on resetCombo, and drops a summon while blocked", async () => {
    let hands: ScriptedHand[] = [];
    const { hook, combo } = comboHook(false);
    const s = setup({ activeEffect: "gesture", hands: () => hands, combo });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    const palm = { handId: 1, points: handPoints(OPEN_PALM, 0.3) };
    const victory = { handId: 2, points: handPoints(VICTORY, 0.7) };

    hands = [palm];
    hold(s);
    expect(s.orchestrator.getEffects().fireball.state).toBe("summoned");
    hands = [palm, victory];
    hold(s);
    expect(s.orchestrator.getEffects().ghost).toMatchObject({ state: "neutral", victoryHands: [] });

    // Combo_Reset on loss of the Locked_Hand.
    hands = [victory];
    hold(s, LOSS_FRAMES);
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "idle", lockedHandId: null });

    // Combo_Reset through resetCombo (Match change).
    hands = [];
    hold(s, LOSS_FRAMES);
    hands = [palm];
    hold(s);
    expect(s.orchestrator.getEffects().fireball.state).toBe("summoned");
    s.orchestrator.resetCombo();
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "idle", sequenceKind: "none" });
    expect(s.orchestrator.getSnapshot().effectStates.fireball).toBe("idle");

    // summonBlocked (Outgoing_Throw playing) drops a new summon.
    hands = [];
    hold(s, LOSS_FRAMES);
    hook.isBlocked = true;
    hands = [palm];
    hold(s);
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");
    expect(hook.releases).toBe(0);
  });

  it("warms the Face_Model on the first Ghost transform, keeps it while neutral and runs no face inference then", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ activeEffect: "gesture", hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    expect(s.loadedModels()).toEqual(["hand"]);

    hands = [{ handId: 1, points: handPoints(VICTORY) }];
    hold(s);
    expect(s.orchestrator.getEffects().ghost.state).toBe("transformed");
    await flushPromises();
    expect(s.loadedModels()).toEqual(["face", "hand"]);
    s.frame(100);
    expect(s.tracking.processFrame).toContain("face");

    // Release, wait out the toggle cooldown, toggle back to neutral.
    hands = [];
    hold(s, Math.ceil(GHOST.TOGGLE_COOLDOWN_MS / 33) + 2);
    hands = [{ handId: 1, points: handPoints(VICTORY) }];
    hold(s);
    expect(s.orchestrator.getEffects().ghost.state).toBe("neutral");
    await flushPromises();

    s.tracking.processFrame.length = 0;
    for (let i = 0; i < 10; i++) s.frame(100);
    expect(s.loadedModels()).toEqual(["face", "hand"]);
    expect(s.tracking.processFrame.length).toBeGreaterThan(0);
    expect(s.tracking.processFrame).not.toContain("face");
  });

  it("closes a Face_Model load that resolves after tracking was turned off", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ activeEffect: "gesture", hands: () => hands, deferLoads: true });
    s.orchestrator.start(s.video.element);
    s.resolveLoads();
    await flushPromises();
    expect(s.loadedModels()).toEqual(["hand"]);

    hands = [{ handId: 1, points: handPoints(VICTORY) }];
    hold(s);
    expect(s.orchestrator.getEffects().ghost.state).toBe("transformed");
    expect(s.tracking.setActiveModels.at(-1)).toEqual(["face", "hand"]);

    s.orchestrator.setTrackingEnabled(false);
    expect(s.tracking.setActiveModels.at(-1)).toEqual([]);
    s.resolveLoads();
    await flushPromises();
    expect(s.loadedModels()).toEqual([]);
    expect(s.tracking.closed).toContain("face");
    expect(s.orchestrator.getSnapshot()).toMatchObject({ trackingEnabled: false, models: "idle" });
    expect(s.orchestrator.getEffects().ghost.state).toBe("neutral");
  });

  it("with tracking off releases every model, runs no inference and loads nothing on any load path", async () => {
    let hands: ScriptedHand[] = [];
    const s = setup({ activeEffect: "gesture", hands: () => hands });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.frame();
    expect(s.loadedModels()).toEqual(["hand"]);

    s.orchestrator.setTrackingEnabled(false);
    expect(s.tracking.setActiveModels.at(-1)).toEqual([]);
    const calls = s.tracking.setActiveModels.length;
    const inferences = s.tracking.processFrame.length;

    expect(s.orchestrator.retryTracking()).toBe(false);
    s.orchestrator.setActiveEffect("spell");
    s.orchestrator.setActiveEffect("gesture");
    hands = [{ handId: 1, points: handPoints(VICTORY) }];
    hold(s);
    expect(s.orchestrator.getEffects().ghost.state).toBe("neutral");
    s.orchestrator.stop();
    s.orchestrator.start(s.video.element);
    await flushPromises();
    hold(s);

    expect(s.tracking.setActiveModels.slice(calls).every((models) => models.length === 0)).toBe(true);
    expect(s.loadedModels()).toEqual([]);
    expect(s.tracking.processFrame).toHaveLength(inferences);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "running", trackingEnabled: false, models: "idle" });
  });

  it("loads nothing before start, whatever the setting", async () => {
    const off = setup({ activeEffect: "gesture", trackingEnabled: false });
    off.orchestrator.setTrackingEnabled(true);
    const on = setup({ activeEffect: "gesture" });
    on.orchestrator.setActiveEffect("ghost");
    on.orchestrator.setTrackingEnabled(false);
    on.orchestrator.setTrackingEnabled(true);
    await flushPromises();
    for (const s of [off, on]) {
      // Only releases (`[]`) may happen; no model is requested.
      expect(s.tracking.setActiveModels.every((models) => models.length === 0)).toBe(true);
      expect(s.loadedModels()).toEqual([]);
    }
    expect(off.orchestrator.getSnapshot()).toMatchObject({ trackingEnabled: true, models: "idle" });
  });
});


/** Injected Video_Frame_Clock: `present` delivers one camera frame with the given Frame_Time. */
function createFakeFrameClock() {
  const info: { -readonly [K in keyof VideoFrameInfo]: VideoFrameInfo[K] } = {
    frameId: 0,
    presentedFrames: 0,
    captureTimeMs: null,
    presentationTimeMs: Number.NaN,
    frameTimeMs: Number.NaN,
    frameTimeOrigin: null,
  };
  const calls = { start: 0, stop: 0 };
  let supported = false;
  const clock: VideoFrameClock = {
    get supported() {
      return supported;
    },
    start() {
      calls.start += 1;
      supported = true;
    },
    stop() {
      calls.stop += 1;
      supported = false;
      info.frameId = 0;
      info.frameTimeOrigin = null;
    },
    latest: () => info,
  };
  return {
    clock,
    calls,
    present(frameTimeMs: number) {
      info.frameId += 1;
      info.presentedFrames += 1;
      info.captureTimeMs = null;
      info.presentationTimeMs = frameTimeMs;
      info.frameTimeMs = frameTimeMs;
      info.frameTimeOrigin = "presentation";
    },
  };
}

describe("M4.3 frame identity and timings", () => {
  it("starts the clock with the loop, stops it on pause, stop and dispose, and restarts it on resume", async () => {
    const fake = createFakeFrameClock();
    const s = setup({ videoFrameClock: fake.clock });
    s.orchestrator.start(s.video.element);
    expect(fake.calls.start).toBe(1);
    s.setHidden(true);
    expect(fake.calls.stop).toBe(1);
    s.setHidden(false);
    expect(fake.calls.start).toBe(2);
    s.orchestrator.stop();
    expect(fake.calls.stop).toBe(2);
    s.orchestrator.dispose();
    expect(fake.calls.stop).toBe(3);
    await flushPromises();
  });

  it("does not start the clock while the page is hidden at start", () => {
    const fake = createFakeFrameClock();
    const s = setup({ videoFrameClock: fake.clock, hidden: true });
    s.orchestrator.start(s.video.element);
    expect(s.orchestrator.getSnapshot().phase).toBe("paused");
    expect(fake.calls.start).toBe(0);
  });

  it("measures camera FPS from Video_Frames and latency from the Frame_Time", async () => {
    const fake = createFakeFrameClock();
    const s = setup({ videoFrameClock: fake.clock });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    // 50 Hz ticks and a 10 FPS camera: a frame every fifth tick, presented 10 ms before that tick.
    for (let i = 0; i < 110; i++) {
      if (i % 5 === 0) fake.present(s.now() + 20 - 10);
      s.frame(20);
    }
    const d = s.orchestrator.diagnostics.getSnapshot();
    expect(d.tickRate).toBe(50);
    expect(d.cameraFps).toBe(10);
    expect(d.unobservedFrames).toBe(0);
    expect(d.frameTimeOrigin).toBe("presentation");
    expect(d.pipelineLatencyMeanMs).not.toBeNull();
    // The fake clock does not advance inside a tick: latency is 10 ms plus 20 ms per tick since the frame.
    expect(d.pipelineLatencyMaxMs).toBeLessThanOrEqual(90);
    expect(d.tickMeanMs).toBe(0);
    // M4.3 O1: the hand runs at most once per Video_Frame, although currentTime changes every tick.
    expect(d.hand.redundantInference).toBe(0);
    expect(d.hand.usefulTrackingHz).toBe(10);
    expect(d.hand.trackingHz).toBe(10);
  });

  it("keeps the Quality_Controller on the tick rate when the Render_Engine draws nothing", async () => {
    const s = setup({ renderResult: () => false });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    for (let i = 0; i < 400; i++) s.frame(20);
    const d = s.orchestrator.diagnostics.getSnapshot();
    expect(d.renderFps).toBe(0);
    expect(d.tickRate).toBe(50);
    expect(s.orchestrator.getSnapshot().qualityTier).toBe("high");
  });
});

describe("M4.3 frame tap", () => {
  it("calls the tap once per tick with one reused sample, and stops after removal", async () => {
    const s = setup();
    const samples: FrameTapSample[] = [];
    const nows: number[] = [];
    s.orchestrator.setFrameTap({
      onTick(sample) {
        samples.push(sample);
        nows.push(sample.tick.now);
      },
    });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.frame(20);
    s.frame(20);
    expect(samples).toHaveLength(2);
    expect(samples[0]).toBe(samples[1]);
    expect(nows[1]! - nows[0]!).toBe(20);
    expect(samples[0]!.frame).toBeNull();
    expect(samples[0]!.activeEffect).toBe(s.orchestrator.getSnapshot().activeEffect);
    s.orchestrator.setFrameTap(null);
    s.frame(20);
    expect(samples).toHaveLength(2);
  });

  it("removes a throwing tap without entering an error phase", async () => {
    const s = setup();
    let removedWith: unknown = null;
    let calls = 0;
    s.orchestrator.setFrameTap({
      onTick() {
        calls += 1;
        throw new Error("tap failed");
      },
      onRemoved(cause) {
        removedWith = cause;
      },
    });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.frame(20);
    s.frame(20);
    expect(calls).toBe(1);
    expect(removedWith).toBeInstanceOf(Error);
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
    expect(s.orchestrator.getSnapshot().error).toBeNull();
    expect(s.frames.pendingCount).toBe(1);
  });

  it("ignores a tap set after dispose", () => {
    const s = setup();
    s.orchestrator.dispose();
    let calls = 0;
    s.orchestrator.setFrameTap({ onTick: () => void (calls += 1) });
    s.frame(20);
    expect(calls).toBe(0);
  });
});


describe("M5.1 face filters", () => {
  function filterVisuals() {
    const activations: FaceFilterId[] = [];
    let disposed = 0;
    return {
      host: {
        activate: (filter: FaceFilterId) => activations.push(filter),
        dispose: () => {
          disposed += 1;
        },
      },
      activations,
      get disposed() {
        return disposed;
      },
    };
  }

  /** Models of the last `setActiveModels` call and the models inferred on the next frames. */
  async function modelsFor(options: Parameters<typeof setup>[0], act?: (s: ReturnType<typeof setup>) => void) {
    const s = setup(options);
    s.orchestrator.start(s.video.element);
    await flushPromises();
    act?.(s);
    await flushPromises();
    s.tracking.processFrame.length = 0;
    for (let i = 0; i < 6; i++) s.frame(70);
    return {
      s,
      loaded: [...(s.tracking.setActiveModels.at(-1) ?? [])].sort(),
      inferred: [...new Set(s.tracking.processFrame)].sort(),
    };
  }

  it("leaves today's model lists unchanged while the filter is Off", async () => {
    const gesture = await modelsFor({ activeEffect: "gesture" });
    expect(gesture.loaded).toEqual(["hand"]);
    expect(gesture.inferred).toEqual(["hand"]);
    const none = await modelsFor({ activeEffect: "none" });
    expect(none.loaded).toEqual([]);
    expect(none.inferred).toEqual([]);
  });

  it("adds only the face model for an active filter, for every effect and with gesture tracking off", async () => {
    const cases: [Parameters<typeof setup>[0], string[]][] = [
      [{ activeEffect: "gesture" }, ["face", "hand"]],
      [{ activeEffect: "spell" }, ["face", "hand"]],
      [{ activeEffect: "ghost" }, ["face", "hand"]],
      [{ activeEffect: "none" }, ["face"]],
      [{ activeEffect: "gesture", trackingEnabled: false }, ["face"]],
    ];
    for (const [options, expected] of cases) {
      const r = await modelsFor({ ...options, faceFilter: "sunglasses" });
      expect(r.loaded, JSON.stringify(options)).toEqual(expected);
      expect(r.inferred, JSON.stringify(options)).toEqual(expected);
    }
  });

  it("switching the filter at runtime loads and releases the face model, never the hand", async () => {
    const on = await modelsFor({ activeEffect: "none" }, (s) => s.orchestrator.setFaceFilter("sunglasses"));
    expect(on.loaded).toEqual(["face"]);
    expect(on.s.orchestrator.getSnapshot().faceFilter).toBe("sunglasses");
    on.s.orchestrator.setFaceFilter("off");
    await flushPromises();
    expect(on.s.tracking.setActiveModels.at(-1)).toEqual([]);
    on.s.tracking.processFrame.length = 0;
    for (let i = 0; i < 4; i++) on.s.frame(70);
    expect(on.s.tracking.processFrame).toEqual([]);
    // Same as effect None without a filter: an empty model set reports ready.
    expect(on.s.orchestrator.getSnapshot().models).toBe("ready");

    const off = await modelsFor({ activeEffect: "gesture", trackingEnabled: false, faceFilter: "sunglasses" }, (s) => s.orchestrator.setFaceFilter("off"));
    expect(off.loaded).toEqual([]);
    expect(off.inferred).toEqual([]);
  });

  it("keeps face tracking for the filter when gesture tracking is turned off", async () => {
    const r = await modelsFor({ activeEffect: "gesture", faceFilter: "sunglasses" }, (s) => s.orchestrator.setTrackingEnabled(false));
    expect(r.loaded).toEqual(["face"]);
    expect(r.inferred).toEqual(["face"]);
    expect(r.s.orchestrator.getSnapshot().models).toBe("ready");
  });

  it("passes the filter to the Render_Engine every frame", async () => {
    const s = setup({ faceFilter: "sunglasses" });
    s.orchestrator.start(s.video.element);
    s.frame(20);
    s.orchestrator.setFaceFilter("off");
    s.frame(20);
    expect(s.render.faceFilters).toEqual(["sunglasses", null]);
  });

  it("releases the filter visuals on camera stop and restores the selection on restart", async () => {
    const visuals = filterVisuals();
    const s = setup({ faceFilter: "sunglasses", filterVisuals: visuals.host });
    // No camera loop yet: nothing is registered.
    s.orchestrator.setFaceFilter("off");
    s.orchestrator.setFaceFilter("sunglasses");
    expect(visuals.activations).toEqual([]);
    s.orchestrator.start(s.video.element);
    expect(visuals.activations).toEqual(["sunglasses"]);
    s.orchestrator.stop();
    expect(visuals.activations).toEqual(["sunglasses", "off"]);
    s.orchestrator.start(s.video.element);
    expect(visuals.activations).toEqual(["sunglasses", "off", "sunglasses"]);
    s.orchestrator.dispose();
    expect(visuals.disposed).toBe(1);
  });

  it("switches during a running loop without touching the loop or the Render_Engine lifecycle", async () => {
    const visuals = filterVisuals();
    const s = setup({ filterVisuals: visuals.host });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    const before = { pause: s.render.pause, resume: s.render.resume, requested: s.frames.requested, cancelled: s.frames.cancelled };
    s.orchestrator.setFaceFilter("sunglasses");
    s.frame(20);
    s.orchestrator.setFaceFilter("off");
    s.frame(20);
    // `start` registered the current selection (Off) first.
    expect(visuals.activations).toEqual(["off", "sunglasses", "off"]);
    expect(s.render.pause).toBe(before.pause);
    expect(s.render.resume).toBe(before.resume);
    expect(s.frames.cancelled).toBe(before.cancelled);
    expect(s.frames.pendingCount).toBe(1);
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
  });

  it("isolates a filter failure, and retries with the same filter id", async () => {
    const visuals = filterVisuals();
    const s = setup({ faceFilter: "sunglasses", filterVisuals: visuals.host });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.orchestrator.reportFaceFilterError(new Error("visual failed"));
    expect(s.orchestrator.getSnapshot()).toMatchObject({ faceFilterError: true, phase: "running", error: null });
    s.frame(20);
    expect(s.frames.pendingCount).toBe(1);
    expect(s.orchestrator.retryFaceFilter()).toBe(true);
    expect(s.orchestrator.getSnapshot().faceFilterError).toBe(false);
    expect(visuals.activations).toEqual(["sunglasses", "off", "sunglasses"]);
    // Re-selecting the same id after a failure is a retry too.
    s.orchestrator.reportFaceFilterError(new Error("again"));
    s.orchestrator.setFaceFilter("sunglasses");
    expect(s.orchestrator.getSnapshot().faceFilterError).toBe(false);
    expect(visuals.activations).toEqual(["sunglasses", "off", "sunglasses", "off", "sunglasses"]);
    // Re-selecting without a failure changes nothing.
    s.orchestrator.setFaceFilter("sunglasses");
    expect(visuals.activations).toHaveLength(5);
  });

  it("ignores a filter error while the filter is Off, and retrying Off does nothing", () => {
    const s = setup();
    s.orchestrator.start(s.video.element);
    s.orchestrator.reportFaceFilterError(new Error("late"));
    expect(s.orchestrator.getSnapshot().faceFilterError).toBe(false);
    expect(s.orchestrator.retryFaceFilter()).toBe(false);
  });

  it("retries a failed face-model load for the filter, also with gesture tracking off", async () => {
    let fail = true;
    const s = setup({ activeEffect: "none", trackingEnabled: false, faceFilter: "sunglasses", failLoad: () => fail });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    expect(s.orchestrator.getSnapshot()).toMatchObject({ models: "error", phase: "running" });
    fail = false;
    expect(s.orchestrator.retryFaceFilter()).toBe(true);
    await flushPromises();
    expect(s.orchestrator.getSnapshot().models).toBe("ready");
    expect(s.loadedModels()).toEqual(["face"]);
  });
});

describe("M5.1 face filter regressions", () => {
  it("cancels a pending face-model load when the filter turns Off with gesture tracking off", async () => {
    const s = setup({ activeEffect: "gesture", trackingEnabled: false, deferLoads: true });
    s.orchestrator.start(s.video.element);
    await flushPromises();
    s.orchestrator.setFaceFilter("sunglasses");
    expect(s.tracking.setActiveModels.at(-1)).toEqual(["face"]);
    const cancelledBefore = s.tracking.cancelPendingLoads;
    s.orchestrator.setFaceFilter("off");
    expect(s.tracking.cancelPendingLoads).toBeGreaterThan(cancelledBefore);
    s.resolveLoads();
    await flushPromises();
    // The stale instance is closed, never registered, and nothing runs inference.
    expect(s.loadedModels()).toEqual([]);
    expect(s.tracking.closed).toContain("face");
    s.tracking.processFrame.length = 0;
    for (let i = 0; i < 4; i++) s.frame(70);
    expect(s.tracking.processFrame).toEqual([]);
    expect(s.orchestrator.getSnapshot().models).toBe("idle");
  });

  it("loads no model before the camera starts when gesture tracking is turned off with a filter selected", async () => {
    const s = setup({ activeEffect: "gesture" });
    s.orchestrator.setFaceFilter("sunglasses");
    s.orchestrator.setTrackingEnabled(false);
    await flushPromises();
    expect(s.tracking.setActiveModels.every((models) => models.length === 0)).toBe(true);
    expect(s.loadedModels()).toEqual([]);
    s.orchestrator.start(s.video.element);
    await flushPromises();
    expect(s.loadedModels()).toEqual(["face"]);
  });

  it("keeps a synchronous filter failure from setFaceFilter, with its retry", () => {
    const activations: FaceFilterId[] = [];
    let orchestrator: ReturnType<typeof setup>["orchestrator"] | null = null;
    const s = setup({
      filterVisuals: {
        activate(filter) {
          activations.push(filter);
          // Like the isolated switcher when the visual's `init` throws.
          if (filter === "sunglasses") orchestrator?.reportFaceFilterError(new Error("init failed"));
        },
      },
    });
    orchestrator = s.orchestrator;
    s.orchestrator.start(s.video.element);
    s.orchestrator.setFaceFilter("sunglasses");
    expect(s.orchestrator.getSnapshot()).toMatchObject({ faceFilter: "sunglasses", faceFilterError: true, phase: "running" });
    expect(describeFaceFilterStatus(s.orchestrator.getSnapshot())?.kind).toBe("error");
    expect(s.orchestrator.retryFaceFilter()).toBe(true);
    // The retry fails the same way and keeps the error.
    expect(s.orchestrator.getSnapshot().faceFilterError).toBe(true);
    expect(activations).toEqual(["off", "sunglasses", "off", "sunglasses"]);
  });
});
