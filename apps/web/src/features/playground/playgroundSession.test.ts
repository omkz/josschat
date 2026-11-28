import { describe, expect, it } from "vitest";
import { createCameraController, type CameraError, type CameraState } from "../../engines/camera/cameraController";
import type { EffectVisual } from "../../engines/render/effectVisual";
import type { RenderEngineStateListener } from "../../engines/render/renderEngine";
import type { RenderErrorReason } from "../../engines/render/webgl";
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

/** MOCK MediaPipe: creates resolve immediately with tasks that count `close()`. */
function mockVision() {
  const tasks: { model: TrackingModel; closed: number }[] = [];
  const create = (model: TrackingModel) => {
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
  return { vision, tasks };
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

/** MOCK Render_Engine: counts init, dispose, state listeners and registered visuals. */
function mockRender(log: string[]) {
  const stateListeners = new Set<RenderEngineStateListener>();
  const visuals = new Map<string, EffectVisual>();
  const counts = { init: 0, dispose: 0, renders: 0, reducedMotion: [] as boolean[] };
  const render = {
    error: null,
    counts,
    stateListeners,
    visuals,
    init() {
      counts.init += 1;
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
  const view: PlaygroundSessionView = {
    onCamera: (state: CameraState, _error: CameraError | null) => camera.push(state),
    onLoop: (snapshot) => loops.push(snapshot),
    onRenderError: (reason) => renderErrors.push(reason),
  };
  return { view, camera, loops, renderErrors };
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
    { ghost: [visualFactory("ghost")], spell: [visualFactory("fireball"), visualFactory("shield")] },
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
  const canvas = {} as HTMLCanvasElement;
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

describe("camera stop and restart (15.5)", () => {
  it("stop releases the camera and the frame but keeps task instances and GPU objects warm", async () => {
    const s = setup();
    s.session.connect();
    const first = await startActive(s);
    s.frame();

    s.session.stopCamera();
    expect(s.camera.state).toBe("stopped");
    expect(first.track.stopped).toBe(1);
    expect(first.track.listeners.size).toBe(0);
    expect(s.video.srcObject).toBeNull();
    expect(s.pendingFrames()).toBe(0);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "idle", models: "idle", tracked: false });
    expectNeutral(s);
    // Warm: nothing closed or disposed, no teardown step ran.
    expect(s.mp.tasks.every((t) => t.closed === 0)).toBe(true);
    expect(s.tracking.getLoadedModels()).toEqual(["hand"]);
    expect(s.render.visuals.size).toBe(2);
    expect(s.log).toEqual([]);
    // The view keeps its listeners for the restart.
    expect(s.doc.counts().live).toBe(1);
    expect(s.motionQuery.counts().live).toBe(1);
  });

  it("restart reaches active with a new stream, neutral effects and no model reload", async () => {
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
    expect(s.mp.tasks.length).toBe(1);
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
