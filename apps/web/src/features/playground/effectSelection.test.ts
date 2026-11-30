import type { FaceLandmarkerOptions, HandLandmarkerOptions } from "@mediapipe/tasks-vision";
import { describe, expect, it } from "vitest";
import type { EffectVisual } from "../../engines/render/effectVisual";
import type { MediaPipeVision } from "../../engines/tracking/mediapipeVision";
import { createTrackingEngine, type TrackingModel } from "../../engines/tracking/trackingEngine";
import { createEffectVisualSwitcher } from "./effectVisuals";
import {
  EFFECT_DEFINITIONS,
  EFFECT_IDS,
  HOME_DEFAULT_EFFECT,
  HOME_EFFECT_IDS,
  isActiveEffectId,
  type ActiveEffectId,
} from "./effects";
import { describeEffectStates, FALLBACK_CONTROLS } from "./fallbackAvailability";
import {
  createPlaygroundOrchestrator,
  type OrchestratorRender,
  type OrchestratorSnapshot,
} from "./orchestrator";

// These tests drive the real Tracking_Engine. Everything below that stands in
// for `@mediapipe/tasks-vision`, the animation frame host and the
// Render_Engine is a MOCK: they check the Playground's effect-switch wiring,
// not MediaPipe or WebGL behavior.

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
const flushPromises = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** MOCK task instance. `detectForVideo` returns empty results. */
interface MockTask {
  readonly model: TrackingModel;
  closed: number;
  detectCalls: number;
  detectForVideo(video: HTMLVideoElement, timestampMs: number): never;
  close(): void;
}
function mockTask(model: TrackingModel): MockTask {
  return {
    model,
    closed: 0,
    detectCalls: 0,
    detectForVideo() {
      this.detectCalls += 1;
      const empty = model === "hand" ? { landmarks: [], worldLandmarks: [], handedness: [], handednesses: [] } : { faceLandmarks: [] };
      return empty as never;
    },
    close() {
      this.closed += 1;
    },
  };
}

/** MOCK MediaPipe: each create stays pending until `settle` or `settleAll`. */
function mockVision() {
  const creates: { model: TrackingModel; result: Deferred<MockTask>; task: MockTask | null }[] = [];
  const record = (model: TrackingModel, _options: HandLandmarkerOptions | FaceLandmarkerOptions) => {
    const result = deferred<MockTask>();
    creates.push({ model, result, task: null });
    return result.promise;
  };
  const vision: MediaPipeVision = {
    loadFileset: () => Promise.resolve({ wasmLoaderPath: "/models/wasm/x.js", wasmBinaryPath: "/models/wasm/x.wasm" }),
    createHandLandmarker: (_fileset, options) => record("hand", options) as never,
    createFaceLandmarker: (_fileset, options) => record("face", options) as never,
  };
  return {
    vision,
    creates,
    createCount: (model: TrackingModel) => creates.filter((c) => c.model === model).length,
    tasks: (model: TrackingModel) => creates.filter((c) => c.model === model && c.task).map((c) => c.task!),
    /** Resolves every pending create with a fresh MOCK task. */
    settleAll() {
      for (const c of creates) {
        if (c.task) continue;
        c.task = mockTask(c.model);
        c.result.resolve(c.task);
      }
    },
  };
}

/** MOCK Render_Engine: records the RenderInput effect fields it receives. */
function mockRender() {
  const inputs: { activeEffect: string | null; ghost: unknown; fireball: unknown; shield: unknown }[] = [];
  const render: OrchestratorRender = {
    render(input) {
      inputs.push({ activeEffect: input.activeEffect, ghost: input.ghost, fireball: input.fireball, shield: input.shield });
    },
    pause() {},
    resume() {},
    setRenderScale() {},
    setQualityTier() {},
  };
  return { render, inputs };
}

function setup(initial: ActiveEffectId = "ghost") {
  let time = 1000;
  const mock = mockVision();
  const tracking = createTrackingEngine({ vision: mock.vision });
  const r = mockRender();
  const pending = new Map<number, () => void>();
  let handle = 0;
  const order: string[] = [];
  const orchestrator = createPlaygroundOrchestrator({
    tracking,
    render: r.render,
    frames: {
      request(cb) {
        pending.set(++handle, () => cb(time));
        return handle;
      },
      cancel(h) {
        pending.delete(h);
      },
    },
    now: () => time,
    isPageHidden: () => false,
    activeEffect: initial,
    visuals: {
      activate(effect) {
        // The reducers of the previous Effect must already be neutral here.
        const e = orchestrator.getEffects();
        order.push(`visuals:${effect}:${e.ghost.state}/${e.fireball.state}/${e.shield.state}`);
      },
    },
  });
  const v = { currentTime: 0, readyState: 4, videoWidth: 640, videoHeight: 480 };
  const video = v as unknown as HTMLVideoElement;
  const snapshots: OrchestratorSnapshot[] = [];
  orchestrator.subscribe((s) => snapshots.push(s));
  return {
    mock,
    tracking,
    orchestrator,
    render: r.inputs,
    order,
    snapshots,
    video,
    frame(ms = 40) {
      time += ms;
      v.currentTime += 1 / 30;
      const callbacks = [...pending.values()];
      pending.clear();
      for (const cb of callbacks) cb();
    },
  };
}

/** Starts the camera loop and loads the initial Effect's models. */
async function startLoaded(s: ReturnType<typeof setup>): Promise<void> {
  s.orchestrator.start(s.video);
  await flushPromises();
  s.mock.settleAll();
  await flushPromises();
  expect(s.orchestrator.getSnapshot().models).toBe("ready");
}

describe("effect definitions (7.1, 7.5)", () => {
  it("lists Ghost and Spell as small typed objects with their required models and gesture hints", () => {
    expect(EFFECT_IDS).toEqual(["ghost", "spell"]);
    expect(EFFECT_DEFINITIONS.ghost.models).toEqual(["face", "hand"]);
    expect(EFFECT_DEFINITIONS.spell.models).toEqual(["hand"]);
    for (const id of EFFECT_IDS) {
      const def = EFFECT_DEFINITIONS[id];
      expect(def.id).toBe(id);
      expect(def.label.length).toBeGreaterThan(0);
      expect(def.gestures.length).toBeGreaterThan(0);
      for (const g of def.gestures) expect(g.fallbackControl.length).toBeGreaterThan(0);
      expect(Object.isFrozen(def)).toBe(true);
    }
    expect(isActiveEffectId("spell")).toBe(true);
    expect(isActiveEffectId("none")).toBe(false);
  });
});

describe("Gesture_Mode effect (M3.2 1.1, 1.4, 1.6)", () => {
  it("is the Home default, offered on Home only, with the hand model and no instructions", () => {
    expect(HOME_DEFAULT_EFFECT).toBe("gesture");
    expect(HOME_EFFECT_IDS[0]).toBe("gesture");
    expect(EFFECT_IDS).toEqual(["ghost", "spell"]);
    expect(EFFECT_DEFINITIONS.gesture.models).toEqual(["hand"]);
    expect(EFFECT_DEFINITIONS.gesture.gestures).toEqual([]);
    expect(FALLBACK_CONTROLS.gesture).toEqual([]);
    expect(describeEffectStates("gesture", { ghost: "transformed", fireball: "charging", shield: "lowered" })).toBe(
      "Gestures on.",
    );
  });
});

describe("None effect (M2.5 8.2, 8.5)", () => {
  it("is offered on Home only, with no models and no gestures", () => {
    expect(HOME_EFFECT_IDS).toEqual(["gesture", "none", "ghost", "spell"]);
    expect(EFFECT_DEFINITIONS.none.models).toEqual([]);
    expect(EFFECT_DEFINITIONS.none.gestures).toEqual([]);
  });

  it("loads no model, renders with a null effect, and Spell → None releases the hand task", async () => {
    const s = setup("none");
    await startLoaded(s);
    s.frame();
    expect(s.mock.creates).toHaveLength(0);
    expect(s.tracking.getLoadedModels()).toEqual([]);
    expect(s.render.at(-1)).toEqual({ activeEffect: null, ghost: null, fireball: null, shield: null });

    s.orchestrator.setActiveEffect("spell");
    await flushPromises();
    s.mock.settleAll();
    await flushPromises();
    const [hand] = s.mock.tasks("hand");
    s.frame();
    expect(s.render.at(-1)!.activeEffect).toBe("spell");

    s.orchestrator.setActiveEffect("none");
    await flushPromises();
    s.frame();
    expect(hand!.closed).toBe(1);
    expect(s.tracking.getLoadedModels()).toEqual([]);
    expect(s.render.at(-1)).toEqual({ activeEffect: null, ghost: null, fireball: null, shield: null });
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "none", models: "ready", tracked: false });
  });
});

describe("effect selection with a running camera loop (4.3, 7.2, 7.3, 15.2)", () => {
  it("Ghost → Spell keeps the hand task without closing or recreating it and releases the face task", async () => {
    const s = setup("ghost");
    await startLoaded(s);
    const [hand] = s.mock.tasks("hand");
    const [face] = s.mock.tasks("face");
    s.frame();
    const handCallsBefore = hand!.detectCalls;

    s.orchestrator.setActiveEffect("spell");
    expect(s.tracking.getLoadedModels()).toEqual(["hand"]);
    expect(face!.closed).toBe(1);
    expect(hand!.closed).toBe(0);
    await flushPromises();
    expect(s.mock.createCount("hand")).toBe(1);
    expect(s.mock.createCount("face")).toBe(1);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "spell", models: "ready" });

    // The retained instance keeps running inference on the next ticks.
    s.frame();
    s.frame();
    expect(hand!.detectCalls).toBeGreaterThan(handCallsBefore);
    expect(face!.detectCalls).toBeLessThanOrEqual(1);
  });

  it("Spell → Ghost loads only the face model and keeps the hand task", async () => {
    const s = setup("spell");
    await startLoaded(s);
    const [hand] = s.mock.tasks("hand");
    expect(s.mock.createCount("face")).toBe(0);

    s.orchestrator.setActiveEffect("ghost");
    expect(s.orchestrator.getSnapshot().models).toBe("loading");
    await flushPromises();
    expect(s.mock.createCount("face")).toBe(1);
    expect(s.mock.createCount("hand")).toBe(1);
    s.mock.settleAll();
    await flushPromises();
    expect(s.tracking.getLoadedModels()).toEqual(["face", "hand"]);
    expect(hand!.closed).toBe(0);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "ghost", models: "ready" });
  });

  it("swaps visuals only after the previous Effect is neutral, and clears it from render input", async () => {
    const s = setup("spell");
    await startLoaded(s);
    s.orchestrator.setActiveEffect("ghost");
    s.frame();
    expect(s.render.at(-1)).toMatchObject({ activeEffect: "ghost", fireball: null, shield: null });
    expect(s.render.at(-1)!.ghost).not.toBeNull();

    s.orchestrator.setActiveEffect("spell");
    s.frame();
    expect(s.render.at(-1)).toMatchObject({ activeEffect: "spell", ghost: null });
    expect(s.order).toEqual(["visuals:ghost:neutral/idle/lowered", "visuals:spell:neutral/idle/lowered"]);
  });

  it("ignores selecting the current Effect", async () => {
    const s = setup("spell");
    await startLoaded(s);
    const effectsBefore = s.orchestrator.getEffects();
    const snapshotsBefore = s.snapshots.length;

    s.orchestrator.setActiveEffect("spell");
    await flushPromises();
    expect(s.order).toEqual([]);
    expect(s.orchestrator.getEffects()).toBe(effectsBefore);
    expect(s.snapshots.length).toBe(snapshotsBefore);
    expect(s.mock.createCount("hand")).toBe(1);
  });

  it("rapid Spell → Ghost → Spell closes the late face task and never registers it", async () => {
    const s = setup("spell");
    await startLoaded(s);
    s.orchestrator.setActiveEffect("ghost");
    await flushPromises();
    expect(s.mock.createCount("face")).toBe(1);
    s.orchestrator.setActiveEffect("spell");

    // The face create resolves after it was superseded.
    s.mock.settleAll();
    await flushPromises();
    const [face] = s.mock.tasks("face");
    expect(face!.closed).toBe(1);
    expect(s.tracking.getLoadedModels()).toEqual(["hand"]);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "spell", models: "ready" });
    s.frame();
    expect(face!.detectCalls).toBe(0);
  });

  it("rapid Ghost → Spell → Ghost ends with exactly one registered face task", async () => {
    const s = setup("ghost");
    await startLoaded(s);
    s.orchestrator.setActiveEffect("spell");
    s.orchestrator.setActiveEffect("ghost");
    await flushPromises();
    s.mock.settleAll();
    await flushPromises();
    const faces = s.mock.tasks("face");
    expect(faces).toHaveLength(2);
    expect(faces[0]!.closed).toBe(1); // released by the switch to Spell
    expect(faces[1]!.closed).toBe(0); // the current one
    expect(s.mock.tasks("hand")[0]!.closed).toBe(0);
    expect(s.tracking.getLoadedModels()).toEqual(["face", "hand"]);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "ghost", models: "ready" });
  });
});

describe("effect selection without a camera loop", () => {
  it("before start, switching loads nothing and start loads the selected Effect's models", async () => {
    const s = setup("spell");
    s.orchestrator.setActiveEffect("ghost");
    await flushPromises();
    expect(s.mock.creates).toHaveLength(0);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: "ghost", models: "idle" });

    await startLoaded(s);
    expect(s.tracking.getLoadedModels()).toEqual(["face", "hand"]);
  });

  it("after a camera stop no task instance is loaded, switching loads nothing and start loads the selected Effect's models", async () => {
    const s = setup("ghost");
    await startLoaded(s);
    const [hand] = s.mock.tasks("hand");
    const [face] = s.mock.tasks("face");
    s.orchestrator.stop();
    // Requirement 15.3: the stop itself closes every instance.
    expect(face!.closed).toBe(1);
    expect(hand!.closed).toBe(1);
    expect(s.tracking.getLoadedModels()).toEqual([]);

    s.orchestrator.setActiveEffect("spell");
    s.orchestrator.setActiveEffect("ghost");
    s.orchestrator.setActiveEffect("spell");
    await flushPromises();
    expect(s.mock.createCount("face")).toBe(1);
    expect(s.mock.createCount("hand")).toBe(1);

    await startLoaded(s);
    expect(s.tracking.getLoadedModels()).toEqual(["hand"]);
    expect(s.mock.createCount("face")).toBe(1);
    expect(s.mock.createCount("hand")).toBe(2);
  });

  it("is a no-op after dispose", () => {
    const s = setup("spell");
    s.orchestrator.dispose();
    s.orchestrator.setActiveEffect("ghost");
    expect(s.orchestrator.getSnapshot().activeEffect).toBe("spell");
    expect(s.order).toEqual([]);
  });
});

describe("effect visual switcher (7.3, 15.2)", () => {
  function mockVisual(id: string): EffectVisual {
    return { id, init() {}, update() {}, dispose() {} } as unknown as EffectVisual;
  }
  function mockHost() {
    const registered: string[] = [];
    const removed: string[] = [];
    return {
      registered,
      removed,
      host: {
        addEffectVisual(visual: EffectVisual) {
          if (visual.id === "broken") throw new Error("init failed");
          registered.push(visual.id);
        },
        removeEffectVisual(id: string) {
          removed.push(id);
          const i = registered.indexOf(id);
          if (i >= 0) registered.splice(i, 1);
          return i >= 0;
        },
      },
    };
  }

  it("registers only the Active_Effect's visuals and disposes the previous ones on a switch", () => {
    const h = mockHost();
    const errors: unknown[] = [];
    const switcher = createEffectVisualSwitcher(
      h.host,
      { none: [], ghost: [() => mockVisual("ghost")], spell: [() => mockVisual("fireball"), () => mockVisual("shield")], gesture: [] },
      (e) => errors.push(e),
    );
    switcher.activate("spell");
    expect(h.registered).toEqual(["fireball", "shield"]);
    switcher.activate("spell");
    expect(h.removed).toEqual([]);
    switcher.activate("ghost");
    expect(h.removed).toEqual(["fireball", "shield"]);
    expect(h.registered).toEqual(["ghost"]);
    switcher.dispose();
    expect(h.registered).toEqual([]);
    switcher.activate("spell");
    expect(h.registered).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("reports a visual that fails to register and still registers the others", () => {
    const h = mockHost();
    const errors: unknown[] = [];
    const switcher = createEffectVisualSwitcher(
      h.host,
      { none: [], ghost: [() => mockVisual("ghost")], spell: [() => mockVisual("broken"), () => mockVisual("shield")], gesture: [] },
      (e) => errors.push(e),
    );
    switcher.activate("spell");
    expect(h.registered).toEqual(["shield"]);
    expect(errors).toHaveLength(1);
  });
});

describe("model release rule across switches (4.3, 7.3, 15.2, 17.19)", () => {
  it("for every ordered pair of Effects, releases exactly the models the new Effect does not need and keeps shared instances", async () => {
    for (const from of EFFECT_IDS) {
      for (const to of EFFECT_IDS) {
        if (from === to) continue;
        const s = setup(from);
        await startLoaded(s);
        const before = new Map(EFFECT_DEFINITIONS[from].models.map((m) => [m, s.mock.tasks(m)[0]!]));

        s.orchestrator.setActiveEffect(to);
        await flushPromises();
        s.mock.settleAll();
        await flushPromises();

        const needed = EFFECT_DEFINITIONS[to].models;
        expect(s.tracking.getLoadedModels()).toEqual([...needed]);
        for (const [model, task] of before) {
          // Shared: same instance, not closed, not recreated. Unneeded: closed once.
          expect(task.closed).toBe(needed.includes(model) ? 0 : 1);
          if (needed.includes(model)) expect(s.mock.createCount(model)).toBe(1);
        }
        expect(s.orchestrator.getSnapshot()).toMatchObject({ activeEffect: to, models: "ready" });
      }
    }
  });

  it("never releases or reloads the hand model on a switch, because every M1 Effect needs it", async () => {
    // Ghost and Spell both require the hand model, so "release the hand model when the
    // new Effect does not need it" cannot trigger in M1. The release itself is covered by
    // trackingEngine.test.ts ("keeps a still-required model and releases models the new
    // effect does not need", "releasing the hand model clears hand state ...").
    for (const id of EFFECT_IDS) expect(EFFECT_DEFINITIONS[id].models).toContain("hand");

    // A camera stop closes it (Requirement 15.3); each camera session then
    // keeps one hand instance across every switch.
    const s = setup("spell");
    const sessions: (ActiveEffectId | "stop" | "start")[][] = [
      ["ghost", "spell", "ghost", "stop", "spell", "ghost"],
      ["start", "spell", "ghost", "stop", "ghost", "spell"],
      ["start", "ghost"],
    ];
    for (const [index, steps] of sessions.entries()) {
      if (index === 0) await startLoaded(s);
      let hand: { closed: number } | undefined;
      for (const step of steps) {
        if (step === "stop") s.orchestrator.stop();
        else if (step === "start") s.orchestrator.start(s.video);
        else s.orchestrator.setActiveEffect(step);
        await flushPromises();
        s.mock.settleAll();
        await flushPromises();
        s.frame();
        const running = s.orchestrator.getSnapshot().phase === "running";
        if (!running) {
          expect(s.tracking.getLoadedModels()).toEqual([]);
          expect(hand?.closed).toBe(1);
          continue;
        }
        hand ??= s.mock.tasks("hand")[index];
        expect(s.tracking.getLoadedModels()).toContain("hand");
        expect(hand!.closed).toBe(0);
      }
    }
    // One instance per camera session, never one per switch.
    expect(s.mock.createCount("hand")).toBe(3);
    expect(s.orchestrator.getSnapshot()).toMatchObject({ phase: "running", activeEffect: "ghost", models: "ready" });
  });
});
