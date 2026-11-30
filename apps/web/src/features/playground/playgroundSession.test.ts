import { describe, expect, it } from "vitest";
import { createCameraController, type CameraError, type CameraState } from "../../engines/camera/cameraController";
import type { EffectVisual } from "../../engines/render/effectVisual";
import type { RenderEngineState, RenderEngineStateListener } from "../../engines/render/renderEngine";
import { RenderEngineError, type RenderErrorReason } from "../../engines/render/webgl";
import type { MediaPipeVision } from "../../engines/tracking/mediapipeVision";
import { createTrackingEngine, type TrackingModel } from "../../engines/tracking/trackingEngine";
import { createEffectVisualSwitcher } from "./effectVisuals";
import { createPlaygroundOrchestrator, type OrchestratorSnapshot } from "./orchestrator";
import { createReducedMotionSource } from "./reducedMotion";
import {
  bindPageLifecycle,
  createPlaygroundSession,
  TEARDOWN_STEPS,
  type PlaygroundSessionEngines,
  type PlaygroundSessionView,
} from "./playgroundSession";

// These tests drive the real Camera_Controller, Tracking_Engine, orchestrator
// and Effect visual switcher. Everything standing in for the browser and
// libraries is a MOCK: `getUserMedia`, MediaStream tracks, MediaPipe tasks,
// the Render_Engine (Node has no WebGL), the animation frame host, `document`
// and `window`. They check the Playground's lifecycle wiring only.

const flushPromises = async (rounds = 3): Promise<void> => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** MOCK MediaStreamTrack: counts `stop()` and live `ended` listeners. */
function mockStream() {
  const listeners = new Set<unknown>();
  const track = {
    kind: "video",
    stopped: 0,
    listeners,
    addEventListener: (_type: string, listener: unknown) => listeners.add(listener),
    removeEventListener: (_type: string, listener: unknown) => listeners.delete(listener),
    stop() {
      this.stopped += 1;
    },
  };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

/** MOCK `getUserMedia`: every request stays pending until resolved by the test. */
function mockGetUserMedia() {
  const requests: Deferred<MediaStream>[] = [];
  return {
    requests,
    request: () => {
      const request = deferred<MediaStream>();
      requests.push(request);
      return request.promise;
    },
  };
}

/**
 * MOCK MediaPipe: creates resolve immediately with tasks that count `close()`.
 * While `failing.hand` is set, every hand task creation (GPU and CPU retry) rejects.
 */
function mockVision() {
  const tasks: { model: TrackingModel; closed: number }[] = [];
  const failing: Record<TrackingModel, boolean> = { hand: false, face: false };
  const create = (model: TrackingModel) => {
    if (failing[model]) return Promise.reject(new Error(`MOCK ${model} create failed`));
    const task = {
      model,
      closed: 0,
      detectForVideo: () =>
        (model === "hand" ? { landmarks: [], worldLandmarks: [], handedness: [], handednesses: [] } : { faceLandmarks: [] }) as never,
      close() {
        this.closed += 1;
      },
    };
    tasks.push(task);
    return Promise.resolve(task);
  };
  const vision: MediaPipeVision = {
    loadFileset: () => Promise.resolve({ wasmLoaderPath: "/models/wasm/x.js", wasmBinaryPath: "/models/wasm/x.wasm" }),
    createHandLandmarker: () => create("hand"),
    createFaceLandmarker: () => create("face"),
  };
  return { vision, tasks, failing };
}

/** MOCK EventTarget (`document` / `window`) that counts live listeners. */
function mockTarget<T extends object>(extra: T, log?: string[]) {
  const target = new EventTarget();
  let live = 0;
  let added = 0;
  let removed = 0;
  return Object.assign(extra, {
    addEventListener(type: string, listener: EventListener) {
      added += 1;
      live += 1;
      target.addEventListener(type, listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      removed += 1;
      live -= 1;
      log?.push("listeners");
      target.removeEventListener(type, listener);
    },
    dispatch(type: string, fields: Record<string, unknown> = {}) {
      target.dispatchEvent(Object.assign(new Event(type), fields));
    },
    counts: () => ({ live, added, removed }),
  });
}

/**
 * MOCK Render_Engine: counts init, dispose, state listeners and registered
 * visuals. `init` records its canvas and enters `ready` like the real engine
 * (notifying listeners on a change); `emit` plays a state change the real
 * engine would make on WebGL context loss, restore or restore timeout.
 */
function mockRender(log: string[]) {
  const stateListeners = new Set<RenderEngineStateListener>();
  const visuals = new Map<string, EffectVisual>();
  const counts = { init: 0, dispose: 0, renders: 0, reducedMotion: [] as boolean[], initCanvases: [] as HTMLCanvasElement[] };
  const render = {
    state: "uninitialized" as RenderEngineState,
    error: null as RenderEngineError | null,
    canvas: null as HTMLCanvasElement | null,
    counts,
    stateListeners,
    visuals,
    /** When set, the next `init` fails with this reason (the real engine enters `error` first). */
    failNextInit: null as RenderErrorReason | null,
    init(canvas: HTMLCanvasElement) {
      counts.init += 1;
      counts.initCanvases.push(canvas);
      render.canvas = canvas;
      if (render.failNextInit !== null) {
        const failure = new RenderEngineError(render.failNextInit);
        render.failNextInit = null;
        render.emit("error", failure);
        throw failure;
      }
      if (render.state !== "ready") render.emit("ready", null);
    },
    emit(state: RenderEngineState, error: RenderEngineError | null) {
      render.state = state;
      render.error = error;
      for (const listener of [...stateListeners]) listener(state, error);
    },
    onStateChange(listener: RenderEngineStateListener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    dispose() {
      log.push("render");
      counts.dispose += 1;
      for (const visual of visuals.values()) visual.dispose();
      visuals.clear();
      stateListeners.clear();
    },
    addEffectVisual(visual: EffectVisual) {
      visuals.set(visual.id, visual);
    },
    removeEffectVisual(id: string) {
      const visual = visuals.get(id);
      if (!visual) return false;
      visual.dispose();
      visuals.delete(id);
      return true;
    },
    render(input: { reducedMotion: boolean }) {
      counts.renders += 1;
      counts.reducedMotion.push(input.reducedMotion);
    },
    pause() {},
    resume() {},
    setRenderScale() {},
    setQualityTier() {},
  };
  return render;
}

function recordingView() {
  const camera: CameraState[] = [];
  const loops: OrchestratorSnapshot[] = [];
  const renderErrors: (RenderErrorReason | null)[] = [];
  const renderRecovering: boolean[] = [];
  const view: PlaygroundSessionView = {
    onCamera: (state: CameraState, _error: CameraError | null) => camera.push(state),
    onLoop: (snapshot) => loops.push(snapshot),
    onRenderError: (reason) => renderErrors.push(reason),
    onRenderRecovering: (recovering) => renderRecovering.push(recovering),
  };
  return { view, camera, loops, renderErrors, renderRecovering };
}

function setup() {
  let time = 1000;
  const log: string[] = [];
  const gum = mockGetUserMedia();
  const mp = mockVision();
  const camera = createCameraController({ getUserMedia: gum.request, isSecureContext: () => true });
  const tracking = createTrackingEngine({ vision: mp.vision });
  const render = mockRender(log);
  const createdVisuals: { id: string; disposed: number }[] = [];
  const visualFactory = (id: string) => (): EffectVisual => {
    const record = { id, disposed: 0 };
    createdVisuals.push(record);
    return {
      id,
      init() {},
      update() {},
      recreate() {},
      dispose() {
        record.disposed += 1;
      },
    };
  };
  const visuals = createEffectVisualSwitcher(
    render,
    { none: [], ghost: [visualFactory("ghost")], spell: [visualFactory("fireball"), visualFactory("shield")], gesture: [] },
    () => undefined,
  );
  const pending = new Map<number, () => void>();
  let handle = 0;
  const frames = {
    requested: 0,
    request(callback: (t: number) => void) {
      frames.requested += 1;
      pending.set(++handle, () => callback(time));
      return handle;
    },
    cancel(h: number) {
      pending.delete(h);
    },
  };
  const doc = mockTarget({ hidden: false }, log);
  // MOCK MediaQueryList for `(prefers-reduced-motion: reduce)`.
  const motionQuery = mockTarget({ matches: false });
  const reducedMotion = createReducedMotionSource(motionQuery);
  const orchestrator = createPlaygroundOrchestrator({
    tracking,
    render,
    frames,
    now: () => time,
    isPageHidden: () => doc.hidden,
    reducedMotion: () => reducedMotion.current,
    activeEffect: "spell",
    visuals,
  });

  // Record the teardown order without changing behavior.
  const logged = <T extends { dispose(): void }>(engine: T, name: string): T => {
    const original = engine.dispose.bind(engine);
    engine.dispose = () => {
      log.push(name);
      original();
    };
    return engine;
  };
  logged(orchestrator, "orchestrator");
  logged(camera, "camera");
  logged(tracking, "tracking");
  logged(visuals, "visuals");

  const v = { srcObject: null as MediaProvider | null, currentTime: 0, readyState: 4, videoWidth: 640, videoHeight: 480 };
  const video = v as unknown as HTMLVideoElement;
  // MOCK canvas elements; `swapCanvas` stands in for the view's {#key} re-creation.
  let canvas = {} as HTMLCanvasElement;
  const rec = recordingView();
  const teardownErrors: string[] = [];
  const engines: PlaygroundSessionEngines = { camera, tracking, render, visuals, orchestrator };
  const session = createPlaygroundSession({
    engines,
    view: rec.view,
    document: doc,
    getVideo: () => video,
    getCanvas: () => canvas,
    reducedMotion,
    onTeardownError: (step) => teardownErrors.push(step),
  });

  return {
    log,
    gum,
    mp,
    camera,
    tracking,
    render,
    createdVisuals,
    doc,
    motionQuery,
    orchestrator,
    session,
    video: v,
    rec,
    teardownErrors,
    pendingFrames: () => pending.size,
    canvas: () => canvas,
    swapCanvas() {
      canvas = {} as HTMLCanvasElement;
      return canvas;
    },
    frames,
    frame(ms = 40) {
      time += ms;
      v.currentTime += 1 / 30;
      const callbacks = [...pending.values()];
      pending.clear();
      for (const cb of callbacks) cb();
    },
  };
}

type Setup = ReturnType<typeof setup>;

/** Starts the camera, resolves `getUserMedia` with a new MOCK stream and waits for the models. */
async function startActive(s: Setup) {
  s.session.startCamera();
  const media = mockStream();
  s.gum.requests.at(-1)!.resolve(media.stream);
  await flushPromises();
  expect(s.camera.state).toBe("active");
  expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "running", models: "ready" });
  return media;
}

function expectNeutral(s: Setup): void {
  const effects = s.orchestrator.getEffects();
  expect(effects.fireball).toMatchObject({ state: "idle", sequenceKind: "none", lockedHandId: null });
  expect(effects.shield.state).toBe("lowered");
  expect(effects.ghost.state).toBe("neutral");
}

describe("playground session teardown (2.8, 15.1, 15.3)", () => {
  it("releases every acquired resource, in teardown order", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    s.frame();
    expect(s.render.counts.renders).toBe(1);

    // Everything is held before dispose.
    expect(s.doc.counts().live).toBe(1);
    expect(s.motionQuery.counts().live).toBe(1);
    expect(s.render.stateListeners.size).toBe(1);
    expect(media.track.listeners.size).toBe(1);
    expect(s.video.srcObject).toBe(media.stream);
    expect(s.pendingFrames()).toBe(1);
    expect(s.mp.tasks.map((t) => t.model)).toEqual(["hand"]);
    expect(s.render.visuals.size).toBe(2);

    s.session.dispose();

    expect(s.log).toEqual([...TEARDOWN_STEPS]);
    expect(s.session.disposed).toBe(true);
    // Listeners: every added one removed.
    expect(s.doc.counts()).toEqual({ live: 0, added: 1, removed: 1 });
    expect(s.motionQuery.counts()).toEqual({ live: 0, added: 1, removed: 1 });
    expect(s.render.stateListeners.size).toBe(0);
    // Animation frame.
    expect(s.pendingFrames()).toBe(0);
    expect(s.orchestrator.getSnapshot().phase).toBe("disposed");
    // Camera: tracks stopped, `ended` listener removed, srcObject cleared.
    expect(media.track.stopped).toBe(1);
    expect(media.track.listeners.size).toBe(0);
    expect(s.video.srcObject).toBeNull();
    expect(s.camera.getStream()).toBeNull();
    // MediaPipe tasks closed exactly once.
    expect(s.mp.tasks.every((t) => t.closed === 1)).toBe(true);
    expect(s.tracking.getLoadedModels()).toEqual([]);
    // GPU objects: every created visual disposed once, renderer disposed.
    expect(s.createdVisuals.every((v) => v.disposed === 1)).toBe(true);
    expect(s.render.visuals.size).toBe(0);
    expect(s.render.counts.dispose).toBe(1);
    expect(s.teardownErrors).toEqual([]);
  });

  it("is idempotent and turns later calls into no-ops", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    s.session.dispose();
    s.session.dispose();
    expect(s.log).toEqual([...TEARDOWN_STEPS]);
    expect(media.track.stopped).toBe(1);
    expect(s.mp.tasks.every((t) => t.closed === 1)).toBe(true);
    expect(s.createdVisuals.every((v) => v.disposed === 1)).toBe(true);

    const requests = s.gum.requests.length;
    s.session.startCamera();
    s.session.selectEffect("ghost");
    s.session.connect();
    s.doc.hidden = true;
    s.doc.dispatch("visibilitychange");
    expect(s.gum.requests.length).toBe(requests);
    expect(s.doc.counts().live).toBe(0);
    expect(s.motionQuery.counts()).toEqual({ live: 0, added: 1, removed: 1 });
    expect(s.frames.requested).toBe(1);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "disposed", activeEffect: "spell" });
  });

  it("releases a stream that arrives after dispose and never attaches it (15.7, 15.8)", async () => {
    const s = setup();
    s.session.connect();
    s.session.startCamera();
    expect(s.camera.state).toBe("requesting");
    s.session.dispose();

    const late = mockStream();
    s.gum.requests[0]!.resolve(late.stream);
    await flushPromises();

    expect(late.track.stopped).toBe(1);
    expect(late.track.listeners.size).toBe(0);
    expect(s.video.srcObject).toBeNull();
    expect(s.camera.getStream()).toBeNull();
    expect(s.rec.camera).not.toContain("active");
    expect(s.render.counts.init).toBe(0);
    expect(s.frames.requested).toBe(0);
    expect(s.mp.tasks).toEqual([]);
  });

  it("keeps running the remaining steps when one step throws", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    const original = s.tracking.dispose;
    s.tracking.dispose = () => {
      original();
      throw new Error("close failed");
    };
    s.session.dispose();
    expect(s.teardownErrors).toEqual(["tracking"]);
    expect(media.track.stopped).toBe(1);
    expect(s.createdVisuals.every((v) => v.disposed === 1)).toBe(true);
    expect(s.render.counts.dispose).toBe(1);
  });
});

describe("error paths through the session (4.9, 15.4)", () => {
  it("a hand model load failure names the model, keeps the Fallback_Controls operable and retries", async () => {
    const s = setup();
    s.session.connect();
    s.mp.failing.hand = true;
    s.session.startCamera();
    s.gum.requests[0]!.resolve(mockStream().stream);
    await flushPromises();

    expect(s.camera.state).toBe("active");
    expect(s.session.getSnapshot()).toMatchObject({ phase: "running", models: "error", failedModels: ["hand"] });
    expect(s.rec.loops.at(-1)).toMatchObject({ models: "error", failedModels: ["hand"] });
    expect(s.tracking.getLoadedModels()).toEqual([]);
    // The loop keeps rendering and the Fallback_Controls drive the reducers without a model.
    s.frame();
    expect(s.render.counts.renders).toBe(1);
    expect(s.session.dispatchFallback("fireball.summon")).toBe(true);
    expect(s.session.dispatchFallback("shield.toggle")).toBe(true);
    expect(s.orchestrator.getEffects().fireball).toMatchObject({ state: "summoned", sequenceKind: "manual" });
    expect(s.orchestrator.getEffects().shield.state).toBe("raised");

    s.mp.failing.hand = false;
    expect(s.session.retryTracking()).toBe(true);
    await flushPromises();
    expect(s.session.getSnapshot()).toMatchObject({ models: "ready", failedModels: [] });
    expect(s.tracking.getLoadedModels()).toEqual(["hand"]);
    // The manual sequence survived the retry.
    expect(s.orchestrator.getEffects().fireball.state).toBe("summoned");
  });

  it("a render-stage error stops the loop; effect picker, camera stop and restart keep working", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    s.frame();
    const original = s.render.render;
    s.render.render = () => {
      throw new Error("MOCK render failure");
    };

    expect(() => s.frame()).not.toThrow();
    expect(s.session.getSnapshot()).toMatchObject({
      phase: "error",
      tracked: false,
      error: { kind: "tick-failed", component: "render" },
    });
    expect(s.rec.loops.at(-1)?.phase).toBe("error");
    expect(s.pendingFrames()).toBe(0);
    // A stray flush schedules nothing: the loop stays stopped.
    s.frame();
    expect(s.pendingFrames()).toBe(0);
    // Every Fallback_Control depends on the render loop, so they are rejected rather than half-applied.
    expect(s.session.dispatchFallback("fireball.summon")).toBe(false);
    expect(s.orchestrator.getEffects().fireball.state).toBe("idle");

    // Unrelated controls: the effect picker swaps visuals and models without restarting the loop.
    expect(() => s.session.selectEffect("ghost")).not.toThrow();
    await flushPromises();
    expect(s.session.getSnapshot()).toMatchObject({ activeEffect: "ghost", phase: "error" });
    expect([...s.render.visuals.keys()]).toEqual(["ghost"]);
    expect(s.tracking.getLoadedModels()).toEqual(["face", "hand"]);
    expect(s.pendingFrames()).toBe(0);

    // Camera stop still releases the camera and clears the error.
    s.session.stopCamera();
    expect(s.camera.state).toBe("stopped");
    expect(media.track.stopped).toBe(1);
    expect(s.video.srcObject).toBeNull();
    expect(s.session.getSnapshot()).toMatchObject({ phase: "idle", error: null });
    expect(s.pendingFrames()).toBe(0);

    // Restart after the fault is fixed runs the loop again.
    s.render.render = original;
    s.session.startCamera();
    s.gum.requests.at(-1)!.resolve(mockStream().stream);
    await flushPromises();
    expect(s.session.getSnapshot()).toMatchObject({ phase: "running", error: null, models: "ready" });
    const renders = s.render.counts.renders;
    s.frame();
    expect(s.render.counts.renders).toBe(renders + 1);
    expect(s.pendingFrames()).toBe(1);
    expect(s.teardownErrors).toEqual([]);
  });
});

describe("render recovery after WebGL context loss (6.8; task 34.4)", () => {
  // Context loss, restore and the restore timeout are played by the MOCK
  // Render_Engine's `emit`; the real engine's own transitions are covered in
  // renderEngine tests. These check what the session publishes and that the
  // camera and the loop are left alone.
  const lost = () => new RenderEngineError("context-lost");

  it("publishes recovering on loss and clears it on restore, with the camera and loop untouched", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    expect(s.rec.renderRecovering).toEqual([false]);

    s.render.emit("context-lost", null);
    expect(s.rec.renderRecovering).toEqual([false, true]);
    // The loop keeps ticking; the camera stays live.
    const renders = s.render.counts.renders;
    s.frame();
    expect(s.render.counts.renders).toBe(renders + 1);
    expect(s.pendingFrames()).toBe(1);
    expect(s.camera.state).toBe("active");
    expect(media.track.stopped).toBe(0);

    s.render.emit("ready", null);
    expect(s.rec.renderRecovering).toEqual([false, true, false]);
    expect(s.rec.renderErrors.at(-1)).toBeNull();
    expect(s.gum.requests).toHaveLength(1);
  });

  it("falls through to the context-lost error on timeout; retry needs a fresh canvas and keeps the camera", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    const firstCanvas = s.canvas();

    s.render.emit("context-lost", null);
    s.render.emit("error", lost());
    expect(s.rec.renderRecovering).toEqual([false, true, false]);
    expect(s.rec.renderErrors.at(-1)).toBe("context-lost");

    // Same canvas: its context stayed lost, so the retry is refused.
    expect(s.session.retryRender()).toBe(false);
    expect(s.render.counts.initCanvases.at(-1)).toBe(firstCanvas);

    const fresh = s.swapCanvas();
    const inits = s.render.counts.init;
    expect(s.session.retryRender()).toBe(true);
    expect(s.render.counts.init).toBe(inits + 1);
    expect(s.render.counts.initCanvases.at(-1)).toBe(fresh);
    expect(s.rec.renderErrors.at(-1)).toBeNull();
    // No camera restart: same request, same live track, loop still running.
    expect(s.gum.requests).toHaveLength(1);
    expect(media.track.stopped).toBe(0);
    expect(s.camera.state).toBe("active");
    expect(s.session.getSnapshot().phase).toBe("running");
    expect(s.pendingFrames()).toBe(1);
  });

  it("a late restore after the timeout error clears the error", async () => {
    const s = setup();
    s.session.connect();
    await startActive(s);
    s.render.emit("context-lost", null);
    s.render.emit("error", lost());
    expect(s.rec.renderErrors.at(-1)).toBe("context-lost");
    s.render.emit("ready", null);
    expect(s.rec.renderErrors.at(-1)).toBeNull();
    expect(s.rec.renderRecovering.at(-1)).toBe(false);
  });

  it("a failed retry publishes the new error and returns false", async () => {
    const s = setup();
    s.session.connect();
    await startActive(s);
    s.render.emit("context-lost", null);
    s.render.emit("error", lost());
    s.swapCanvas();
    s.render.failNextInit = "renderer-init-failed";
    expect(s.session.retryRender()).toBe(false);
    expect(s.rec.renderErrors.at(-1)).toBe("renderer-init-failed");
    // Not a context-lost error any more, so no further retry is offered.
    s.swapCanvas();
    expect(s.session.retryRender()).toBe(false);
  });

  it("refuses a retry without a context-lost error, before connect and after dispose", async () => {
    const s = setup();
    expect(s.session.retryRender()).toBe(false);
    s.session.connect();
    await startActive(s);
    s.swapCanvas();
    // Ready: nothing to retry.
    expect(s.session.retryRender()).toBe(false);
    // Recovering: the restore is still pending.
    s.render.emit("context-lost", null);
    expect(s.session.retryRender()).toBe(false);
    // An error with another reason.
    s.render.emit("error", new RenderEngineError("renderer-init-failed"));
    expect(s.session.retryRender()).toBe(false);
    s.render.emit("error", lost());
    s.session.dispose();
    expect(s.session.retryRender()).toBe(false);
  });

  it("publishes a pending recovery on connect", () => {
    const s = setup();
    s.render.emit("context-lost", null);
    s.session.connect();
    expect(s.rec.renderRecovering).toEqual([true]);
    s.render.emit("ready", null);
    expect(s.rec.renderRecovering).toEqual([true, false]);
    expect(s.rec.renderErrors.at(-1)).toBeNull();
  });
});

describe("quality selection through the session (13.5, 13.7; task 34.4)", () => {
  it("forwards a manual tier and Automatic without a camera restart, and ignores both after dispose", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    s.session.selectQuality("reducedCadence");
    expect(s.rec.loops.at(-1)).toMatchObject({ qualityTier: "reducedCadence", qualityMode: "manual" });
    s.session.selectQuality("auto");
    expect(s.rec.loops.at(-1)).toMatchObject({ qualityTier: "reducedCadence", qualityMode: "auto" });
    expect(s.gum.requests).toHaveLength(1);
    expect(media.track.stopped).toBe(0);
    expect(s.session.getSnapshot()).toMatchObject({ phase: "running", models: "ready" });

    const loops = s.rec.loops.length;
    s.session.dispose();
    s.session.selectQuality("low");
    s.session.dismissStrugglingNotice();
    expect(s.rec.loops).toHaveLength(loops);
  });
});

describe("Gesture_Tracking_Setting through the session (M3.2 7.2)", () => {
  it("forwards tracking off to the loop, releases the models and ignores calls after dispose", async () => {
    const s = setup();
    s.session.connect();
    await startActive(s);
    expect(s.session.getSnapshot()).toMatchObject({ trackingEnabled: true, models: "ready" });
    s.session.setTrackingEnabled(false);
    expect(s.rec.loops.at(-1)).toMatchObject({ trackingEnabled: false, models: "idle" });

    const loops = s.rec.loops.length;
    s.session.dispose();
    s.session.setTrackingEnabled(true);
    s.session.resetCombo();
    expect(s.rec.loops).toHaveLength(loops);
  });
});

describe("camera stop and restart (15.5)", () => {
  it("stop leaves no live track, animation frame or MediaPipe task instance and keeps GPU objects (15.3)", async () => {
    const s = setup();
    s.session.connect();
    const first = await startActive(s);
    s.session.selectEffect("ghost");
    await flushPromises();
    s.frame();
    expect(s.mp.tasks.map((t) => t.model).sort()).toEqual(["face", "hand"]);

    s.session.stopCamera();
    expect(s.camera.state).toBe("stopped");
    expect(first.track.stopped).toBe(1);
    expect(first.track.listeners.size).toBe(0);
    expect(s.video.srcObject).toBeNull();
    expect(s.camera.getStream()).toBeNull();
    expect(s.pendingFrames()).toBe(0);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "idle", models: "idle", tracked: false });
    expectNeutral(s);
    // Every task instance closed exactly once, synchronously with the stop.
    expect(s.mp.tasks.every((t) => t.closed === 1)).toBe(true);
    expect(s.tracking.getLoadedModels()).toEqual([]);
    // A stray frame flush after stop schedules nothing.
    s.frame();
    expect(s.pendingFrames()).toBe(0);
    await flushPromises();
    expect(s.mp.tasks).toHaveLength(2);
    // GPU objects stay for the restart; no teardown step ran.
    expect(s.render.visuals.size).toBe(1);
    expect(s.render.counts.dispose).toBe(0);
    expect(s.log).toEqual([]);
    // The view keeps its listeners for the restart.
    expect(s.doc.counts().live).toBe(1);
    expect(s.motionQuery.counts().live).toBe(1);
  });

  it("a camera lost through a track `ended` event releases the frame and every task instance (15.3)", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    s.frame();
    for (const listener of [...media.track.listeners]) (listener as () => void)();
    expect(s.camera.state).toBe("lost");
    expect(media.track.stopped).toBe(1);
    expect(s.pendingFrames()).toBe(0);
    expect(s.mp.tasks.every((t) => t.closed === 1)).toBe(true);
    expect(s.tracking.getLoadedModels()).toEqual([]);
  });

  it("restart reaches active with a new stream, neutral effects and fresh task instances", async () => {
    const s = setup();
    s.session.connect();
    const first = await startActive(s);
    s.frame();
    s.session.stopCamera();

    const second = await startActive(s);
    expect(s.gum.requests.length).toBe(2);
    expect(s.video.srcObject).toBe(second.stream);
    expect(second.track.stopped).toBe(0);
    expect(first.track.stopped).toBe(1);
    // The stopped session's instance stays closed; the restart created a new one.
    expect(s.mp.tasks.map((t) => [t.model, t.closed])).toEqual([
      ["hand", 1],
      ["hand", 0],
    ]);
    expect(s.tracking.getLoadedModels()).toEqual(["hand"]);
    expect(s.render.counts.dispose).toBe(0);
    expect(s.createdVisuals.length).toBe(2);
    expectNeutral(s);

    const renders = s.render.counts.renders;
    s.frame();
    expect(s.render.counts.renders).toBe(renders + 1);
    expect(s.pendingFrames()).toBe(1);
    expect(s.rec.camera).toEqual(["idle", "requesting", "active", "stopped", "requesting", "active"]);
  });

  it("forwards visibility changes to the loop without touching the camera", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    s.doc.hidden = true;
    s.doc.dispatch("visibilitychange");
    expect(s.orchestrator.getSnapshot().phase).toBe("paused");
    expect(s.camera.state).toBe("active");
    expect(media.track.stopped).toBe(0);
    s.doc.hidden = false;
    s.doc.dispatch("visibilitychange");
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
  });
});

describe("Reduced_Motion (14.6)", () => {
  it("propagates a live OS setting change into RenderInput on the next frame without restarting the camera", async () => {
    const s = setup();
    s.session.connect();
    const media = await startActive(s);
    s.frame();
    expect(s.render.counts.reducedMotion.at(-1)).toBe(false);

    s.motionQuery.matches = true;
    s.motionQuery.dispatch("change");
    s.frame();
    expect(s.render.counts.reducedMotion.at(-1)).toBe(true);

    s.motionQuery.matches = false;
    s.motionQuery.dispatch("change");
    s.frame();
    expect(s.render.counts.reducedMotion.at(-1)).toBe(false);
    // Same stream, one camera request, loop still running.
    expect(s.gum.requests.length).toBe(1);
    expect(media.track.stopped).toBe(0);
    expect(s.orchestrator.getSnapshot().phase).toBe("running");
  });
});

describe("page lifecycle (2.8)", () => {
  it("calls onLeave on every pagehide and onRestore only for a back/forward-cache pageshow", () => {
    const win = mockTarget({});
    const calls: string[] = [];
    const unbind = bindPageLifecycle(win, { onLeave: () => calls.push("leave"), onRestore: () => calls.push("restore") });
    win.dispatch("pagehide", { persisted: true });
    win.dispatch("pagehide", { persisted: false });
    win.dispatch("pageshow", { persisted: false });
    win.dispatch("pageshow", { persisted: true });
    expect(calls).toEqual(["leave", "leave", "restore"]);

    unbind();
    expect(win.counts()).toEqual({ live: 0, added: 2, removed: 2 });
    win.dispatch("pagehide");
    expect(calls).toHaveLength(3);
  });

  it("a replacement session after a cache restore starts idle while the old one stays released", async () => {
    const before = setup();
    before.session.connect();
    const media = await startActive(before);
    before.session.dispose(); // pagehide

    const after = setup(); // pageshow persisted: fresh engines
    after.session.connect();
    expect(after.rec.camera).toEqual(["idle"]);
    expect(after.rec.loops.at(-1)).toMatchObject({ phase: "idle", models: "idle" });
    expect(after.rec.renderErrors).toEqual([null]);
    expect(after.video.srcObject).toBeNull();
    expect(media.track.stopped).toBe(1);

    await startActive(after);
    expectNeutral(after);
  });
});
