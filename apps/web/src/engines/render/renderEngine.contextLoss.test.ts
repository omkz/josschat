/**
 * Render_Engine core behavior with a MOCK renderer and a MOCK canvas.
 *
 * Node has no WebGL. These tests inject a recording fake in place of
 * `WebGLRenderer` (through the `createRenderer` option) and a fake canvas
 * whose `getContext("webgl2")` returns a placeholder object. They verify the
 * engine's own state handling, GL-call gating and resource bookkeeping for
 * context loss and restore (Requirement 6.8) and for composite sizing
 * (Requirements 3.6, 6.5, 13.11). They do NOT verify real GPU behavior:
 * whether a browser actually restores the context, or whether Three.js
 * re-uploads resources correctly, is covered only by manual browser tests.
 */
import { BufferAttribute, BufferGeometry, Mesh, MeshBasicMaterial, type Scene } from "three";
import { describe, expect, it } from "vitest";
import type { EffectVisual, EffectVisualContext, RenderInput } from "./effectVisual";
import {
  computeCompositeSize,
  createRenderEngine,
  type CompositeRenderer,
  type RenderEngineTimers,
} from "./renderEngine";
import { RENDER_TIMING } from "./renderTiming";

/** MOCK renderer: records every call the engine makes. */
class MockRenderer {
  outputColorSpace = "";
  readonly calls: string[] = [];
  readonly sizes: { width: number; height: number; updateStyle: boolean | undefined }[] = [];
  readonly pixelRatios: number[] = [];
  renderCount = 0;
  disposed = false;
  setClearColor(): void {
    this.calls.push("setClearColor");
  }
  setPixelRatio(ratio: number): void {
    this.pixelRatios.push(ratio);
  }
  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push({ width, height, updateStyle });
  }
  render(): void {
    this.renderCount += 1;
  }
  dispose(): void {
    this.disposed = true;
  }
}

/** MOCK canvas: an EventTarget with a placeholder WebGL 2 context and CSS fields. */
class MockCanvas extends EventTarget {
  readonly style: Record<string, string> = {};
  clientWidth = 800;
  clientHeight = 600;
  readonly listeners = new Map<string, number>();
  readonly context = { isContextLost: () => false };
  getContext(id: string): unknown {
    return id === "webgl2" ? this.context : null;
  }
  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    this.listeners.set(type, (this.listeners.get(type) ?? 0) + 1);
    super.addEventListener(type, listener);
  }
  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    this.listeners.set(type, (this.listeners.get(type) ?? 0) - 1);
    super.removeEventListener(type, listener);
  }
  /** Dispatches a cancelable WebGL context event and returns it. */
  fire(type: "webglcontextlost" | "webglcontextrestored"): Event {
    const event = new Event(type, { cancelable: true });
    this.dispatchEvent(event);
    return event;
  }
}

/** MOCK timers: callbacks run only when the test calls `runAll`. */
class ManualTimers implements RenderEngineTimers {
  private next = 1;
  readonly pending = new Map<number, { callback: () => void; ms: number }>();
  setTimeout(callback: () => void, ms: number): unknown {
    const handle = this.next++;
    this.pending.set(handle, { callback, ms });
    return handle;
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }
  runAll(): void {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const timer of due) timer.callback();
  }
}

/** MOCK Effect visual that keeps a real Three.js geometry as its CPU-side description. */
function meshVisual(id: string) {
  const calls: string[] = [];
  const positions = new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  const material = new MeshBasicMaterial();
  const mesh = new Mesh(geometry, material);
  let geometryDisposed = false;
  geometry.addEventListener("dispose", () => {
    geometryDisposed = true;
  });
  const contexts: EffectVisualContext[] = [];
  const visual: EffectVisual = {
    id,
    init: (context) => {
      calls.push("init");
      contexts.push(context);
      context.scene.add(mesh);
    },
    update: () => calls.push("update"),
    recreate: (context) => {
      calls.push("recreate");
      contexts.push(context);
    },
    dispose: () => {
      calls.push("dispose");
      mesh.removeFromParent();
      geometry.dispose();
      material.dispose();
    },
  };
  return { visual, calls, mesh, geometry, positions, contexts, isGeometryDisposed: () => geometryDisposed };
}

const input: RenderInput = {
  nowMs: 0,
  activeEffect: null,
  reducedMotion: false,
  face: null,
  hands: [],
  ghost: null,
  fireball: null,
  shield: null,
};

function setup(videoSize = { videoWidth: 1280, videoHeight: 720 }) {
  const renderer = new MockRenderer();
  const timers = new ManualTimers();
  const canvas = new MockCanvas();
  const video = { ...videoSize };
  const engine = createRenderEngine({
    timers,
    createRenderer: () => renderer as unknown as CompositeRenderer,
  });
  const states: string[] = [];
  engine.onStateChange((state, error) => states.push(`${state}:${error?.reason ?? "none"}`));
  const init = () => engine.init(canvas as unknown as HTMLCanvasElement, video as unknown as HTMLVideoElement);
  return { renderer, timers, canvas, video, engine, states, init };
}

describe("Render_Engine with a mock renderer: composite size (3.6, 6.5, 13.11)", () => {
  it("sizes the drawing buffer from frame size and Render_Scale with pixel ratio 1 and no CSS update", () => {
    const { renderer, engine, init } = setup();
    engine.setRenderScale(0.75);
    init();
    expect(engine.state).toBe("ready");
    expect(engine.getCompositeSize()).toEqual({ width: 960, height: 540 });
    expect(renderer.sizes.at(-1)).toEqual({ width: 960, height: 540, updateStyle: false });
    expect(renderer.pixelRatios.every((ratio) => ratio === 1)).toBe(true);
  });

  it("ignores devicePixelRatio and container size changes", () => {
    const globals = globalThis as { devicePixelRatio?: number };
    const original = globals.devicePixelRatio;
    try {
      globals.devicePixelRatio = 1;
      const { renderer, canvas, engine, init } = setup();
      init();
      const before = engine.getCompositeSize();
      const sizeCalls = renderer.sizes.length;

      // Container resize (CSS display size) and a devicePixelRatio change.
      canvas.clientWidth = 320;
      canvas.clientHeight = 900;
      canvas.style["width"] = "320px";
      globals.devicePixelRatio = 3;
      engine.render(input, 16);
      expect(engine.syncFrameSize()).toBe(false);

      expect(engine.getCompositeSize()).toEqual(before);
      expect(renderer.sizes.length).toBe(sizeCalls);
      expect(renderer.pixelRatios.every((ratio) => ratio === 1)).toBe(true);
      // The engine never writes CSS display dimensions.
      expect(canvas.style).toEqual({ width: "320px" });
    } finally {
      if (original === undefined) delete globals.devicePixelRatio;
      else globals.devicePixelRatio = original;
    }
  });

  it("resizes only when frame size or Render_Scale changes", () => {
    const { renderer, video, engine, init } = setup();
    init();
    engine.setRenderScale(0.5);
    expect(engine.getCompositeSize()).toEqual({ width: 640, height: 360 });
    expect(renderer.sizes.at(-1)).toEqual({ width: 640, height: 360, updateStyle: false });

    // Camera switch to a portrait 480x640 frame.
    video.videoWidth = 480;
    video.videoHeight = 640;
    expect(engine.syncFrameSize()).toBe(true);
    expect(engine.getCompositeSize()).toEqual(computeCompositeSize({ width: 480, height: 640 }, 0.5));
    const sizeCalls = renderer.sizes.length;
    engine.setRenderScale(0.5);
    expect(renderer.sizes.length).toBe(sizeCalls);
  });
});

describe("Render_Engine with a mock renderer: context loss and restore (6.8)", () => {
  it("prevents default, enters context-lost and makes no draw calls", () => {
    const { renderer, engine, states, init } = setup();
    const { visual, calls } = meshVisual("ghost");
    engine.addEffectVisual(visual);
    init();
    engine.render(input, 16);
    expect(renderer.renderCount).toBe(1);

    const event = (engine.canvas as unknown as MockCanvas).fire("webglcontextlost");
    expect(event.defaultPrevented).toBe(true);
    expect(engine.state).toBe("context-lost");
    expect(states).toEqual(["ready:none", "context-lost:none"]);

    const sizeCalls = renderer.sizes.length;
    engine.render(input, 16);
    engine.render(input, 16);
    engine.setRenderScale(0.5);
    expect(renderer.renderCount).toBe(1);
    expect(renderer.sizes.length).toBe(sizeCalls);
    expect(calls).toEqual(["init", "update"]);
  });

  it("keeps CPU-side descriptions while lost and resumes after restore", () => {
    const { renderer, canvas, timers, engine, states, init } = setup();
    const ghost = meshVisual("ghost");
    engine.addEffectVisual(ghost.visual);
    init();
    canvas.fire("webglcontextlost");
    engine.setRenderScale(0.5);

    // Nothing was disposed or detached: geometry data and scene membership survive.
    expect(ghost.calls).not.toContain("dispose");
    expect(ghost.isGeometryDisposed()).toBe(false);
    expect(ghost.geometry.getAttribute("position").array).toBe(ghost.positions);
    expect(ghost.mesh.parent).toBe(ghost.contexts[0]?.scene);
    expect(renderer.disposed).toBe(false);

    canvas.fire("webglcontextrestored");
    expect(engine.state).toBe("ready");
    expect(states).toEqual(["ready:none", "context-lost:none", "ready:none"]);
    expect(timers.pending.size).toBe(0);
    expect(ghost.calls).toEqual(["init", "recreate"]);
    // Recreate gets the same scene, with the size stored while lost.
    expect(ghost.contexts[1]?.scene).toBe(ghost.contexts[0]?.scene);
    expect(ghost.contexts[1]?.compositeSize).toEqual({ width: 640, height: 360 });
    expect(renderer.sizes.at(-1)).toEqual({ width: 640, height: 360, updateStyle: false });

    engine.render(input, 16);
    expect(renderer.renderCount).toBe(1);
    expect(ghost.calls.at(-1)).toBe("update");
  });

  it("enters error context-lost when no restore arrives before the timeout", () => {
    const { renderer, canvas, timers, engine, states, init } = setup();
    init();
    canvas.fire("webglcontextlost");
    expect([...timers.pending.values()].map((timer) => timer.ms)).toEqual([
      RENDER_TIMING.CONTEXT_RESTORE_TIMEOUT_MS,
    ]);
    timers.runAll();
    expect(engine.state).toBe("error");
    expect(engine.error?.reason).toBe("context-lost");
    expect(states.at(-1)).toBe("error:context-lost");
    engine.render(input, 16);
    expect(renderer.renderCount).toBe(0);
  });

  it("enters error context-lost when a visual's recreate throws", () => {
    const { canvas, engine, init } = setup();
    const broken = meshVisual("spell");
    engine.addEffectVisual({
      ...broken.visual,
      recreate: () => {
        throw new Error("shader compile failed");
      },
    });
    init();
    canvas.fire("webglcontextlost");
    canvas.fire("webglcontextrestored");
    expect(engine.state).toBe("error");
    expect(engine.error?.reason).toBe("context-lost");
  });

  it("dispose removes listeners, clears the restore timer and disposes visuals and renderer", () => {
    const { renderer, canvas, timers, engine, init } = setup();
    const ghost = meshVisual("ghost");
    engine.addEffectVisual(ghost.visual);
    init();
    expect(canvas.listeners.get("webglcontextlost")).toBe(1);
    expect(canvas.listeners.get("webglcontextrestored")).toBe(1);
    canvas.fire("webglcontextlost");
    engine.dispose();

    expect(canvas.listeners.get("webglcontextlost")).toBe(0);
    expect(canvas.listeners.get("webglcontextrestored")).toBe(0);
    expect(timers.pending.size).toBe(0);
    expect(ghost.calls.at(-1)).toBe("dispose");
    expect(ghost.isGeometryDisposed()).toBe(true);
    expect(renderer.disposed).toBe(true);
    expect(engine.state).toBe("disposed");
    // Events after dispose reach no engine listener.
    expect(canvas.fire("webglcontextlost").defaultPrevented).toBe(false);
  });
});

describe("Render_Engine with a mock renderer: M4.3 render result and stats", () => {
  it("reports drawn frames and no frame while the context is lost", () => {
    const { engine, canvas, init } = setup();
    expect(engine.render(input, 16)).toBe(false);
    init();
    expect(engine.render(input, 16)).toBe(true);
    canvas.fire("webglcontextlost");
    expect(engine.render(input, 16)).toBe(false);
  });

  it("counts VideoTexture uploads through onUpdate and reports GPU counts from renderer.info", () => {
    const { renderer, engine, init } = setup();
    init();
    expect(engine.getStats()).toMatchObject({ videoTextureUploads: 0, geometries: null, textures: null, programs: null });
    // Like WebGLTextures: the renderer calls `texture.onUpdate` after each upload.
    renderer.render = function (this: MockRenderer, scene?: Scene) {
      this.renderCount += 1;
      scene?.traverse((object) => {
        const map = (object as Mesh).material instanceof MeshBasicMaterial ? ((object as Mesh).material as MeshBasicMaterial).map : null;
        map?.onUpdate?.(map);
      });
    } as MockRenderer["render"];
    engine.render(input, 16);
    engine.render(input, 16);
    expect(engine.getStats().videoTextureUploads).toBe(2);
    (renderer as unknown as { info: unknown }).info = { memory: { geometries: 3, textures: 2 }, programs: [{}, {}] };
    const stats = engine.getStats();
    expect(stats).toMatchObject({ geometries: 3, textures: 2, programs: 2 });
    expect(engine.getStats()).toBe(stats);
  });
});
