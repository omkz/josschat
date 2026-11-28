import { BufferGeometry, Group, Mesh, MeshBasicMaterial, Scene, Texture } from "three";
import { describe, expect, it } from "vitest";
import type { EffectVisual, RenderInput } from "./effectVisual";
import {
  RENDER_SCENE,
  computeCompositeSize,
  createRenderEngine,
  disposeSceneGraph,
  initialFrameSize,
} from "./renderEngine";
import {
  RenderEngineError,
  WEBGL_CONTEXT_ATTRIBUTES,
  acquireWebGL2Context,
  isWebGLUnsupported,
} from "./webgl";

// Node has no WebGL. These canvas objects only model `getContext` returning
// "no context" or throwing, which is what a browser without WebGL 2 does.
function canvasWithoutWebGL(): HTMLCanvasElement {
  return { getContext: () => null } as unknown as HTMLCanvasElement;
}
const videoWithoutMetadata = { videoWidth: 0, videoHeight: 0 } as HTMLVideoElement;

describe("acquireWebGL2Context", () => {
  it("requests a webgl2 context with the composite attributes", () => {
    const calls: unknown[][] = [];
    const context = { kind: "gl" };
    const result = acquireWebGL2Context({
      getContext: (...args: unknown[]) => {
        calls.push(args);
        return context;
      },
    });
    expect(result).toBe(context);
    expect(calls).toEqual([["webgl2", WEBGL_CONTEXT_ATTRIBUTES]]);
  });

  it("reports webgl-unsupported when no context is returned", () => {
    expect(() => acquireWebGL2Context({ getContext: () => null })).toThrow(RenderEngineError);
    try {
      acquireWebGL2Context({ getContext: () => null });
    } catch (error) {
      expect(isWebGLUnsupported(error)).toBe(true);
    }
  });

  it("reports webgl-unsupported when getContext throws", () => {
    const cause = new Error("blocked");
    try {
      acquireWebGL2Context({
        getContext: () => {
          throw cause;
        },
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(RenderEngineError);
      expect((error as RenderEngineError).reason).toBe("webgl-unsupported");
      expect((error as RenderEngineError).cause).toBe(cause);
    }
  });
});

describe("initialFrameSize", () => {
  it("uses the video frame size when known", () => {
    expect(initialFrameSize({ videoWidth: 1280, videoHeight: 720 })).toEqual({ width: 1280, height: 720 });
  });

  it("falls back to 640x480 before metadata loads", () => {
    expect(initialFrameSize({ videoWidth: 0, videoHeight: 0 })).toEqual({ width: 640, height: 480 });
  });
});

describe("computeCompositeSize", () => {
  it("is the camera frame size times Render_Scale", () => {
    expect(computeCompositeSize({ width: 640, height: 480 }, 1)).toEqual({ width: 640, height: 480 });
    expect(computeCompositeSize({ width: 640, height: 480 }, 0.75)).toEqual({ width: 480, height: 360 });
    expect(computeCompositeSize({ width: 1280, height: 720 }, 0.5)).toEqual({ width: 640, height: 360 });
  });

  it("rounds to integers and keeps the camera aspect ratio", () => {
    const size = computeCompositeSize({ width: 1920, height: 1080 }, 0.33);
    expect(size).toEqual({ width: 634, height: 356 });
    expect(Math.abs(size.width / size.height - 1920 / 1080)).toBeLessThan(0.01);
  });

  it("keeps portrait frames portrait", () => {
    expect(computeCompositeSize({ width: 480, height: 640 }, 0.5)).toEqual({ width: 240, height: 320 });
  });

  it("never upsamples beyond the camera frame", () => {
    expect(computeCompositeSize({ width: 640, height: 480 }, 2)).toEqual({ width: 640, height: 480 });
  });

  it("raises tiny scales uniformly to the minimum dimension", () => {
    const min = RENDER_SCENE.MIN_COMPOSITE_DIMENSION;
    expect(computeCompositeSize({ width: 640, height: 480 }, 0.001)).toEqual({
      width: Math.round((640 * min) / 480),
      height: min,
    });
    expect(computeCompositeSize({ width: 8, height: 6 }, 0.5)).toEqual({ width: 8, height: 6 });
  });

  it("does not depend on devicePixelRatio or any container size", () => {
    const before = computeCompositeSize({ width: 1280, height: 720 }, 0.75);
    const globals = globalThis as { devicePixelRatio?: number };
    const original = globals.devicePixelRatio;
    try {
      globals.devicePixelRatio = 3;
      expect(computeCompositeSize({ width: 1280, height: 720 }, 0.75)).toEqual(before);
    } finally {
      if (original === undefined) delete globals.devicePixelRatio;
      else globals.devicePixelRatio = original;
    }
  });

  it("keeps the frame aspect ratio within half a pixel per axis for common frames and tier scales", () => {
    const frames = [
      { width: 640, height: 480 },
      { width: 1280, height: 720 },
      { width: 1920, height: 1080 },
      { width: 720, height: 1280 },
      { width: 1080, height: 1080 },
    ];
    for (const frame of frames) {
      for (const scale of [1, 0.85, 0.75, 0.6, 0.5]) {
        const size = computeCompositeSize(frame, scale);
        // Same effective scale on both axes, so each axis is within rounding of it.
        const effective = size.width / frame.width;
        expect(Math.abs(size.height - frame.height * effective)).toBeLessThanOrEqual(1);
        expect(Math.abs(size.width - frame.width * scale)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(size.height - frame.height * scale)).toBeLessThanOrEqual(0.5);
      }
    }
  });

  it("shrinks monotonically as Render_Scale decreases", () => {
    const frame = { width: 1280, height: 720 };
    const sizes = [1, 0.85, 0.75, 0.6, 0.5].map((scale) => computeCompositeSize(frame, scale));
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]!.width).toBeLessThan(sizes[i - 1]!.width);
      expect(sizes[i]!.height).toBeLessThan(sizes[i - 1]!.height);
    }
  });

  it("returns the same size for the same inputs regardless of call order", () => {
    const a = computeCompositeSize({ width: 1280, height: 720 }, 0.6);
    computeCompositeSize({ width: 480, height: 640 }, 0.5);
    expect(computeCompositeSize({ width: 1280, height: 720 }, 0.6)).toEqual(a);
  });

  it("rejects invalid frame sizes and scales", () => {
    expect(() => computeCompositeSize({ width: 0, height: 480 }, 1)).toThrow(RangeError);
    expect(() => computeCompositeSize({ width: 640, height: Number.NaN }, 1)).toThrow(RangeError);
    expect(() => computeCompositeSize({ width: 640, height: 480 }, 0)).toThrow(RangeError);
    expect(() => computeCompositeSize({ width: 640, height: 480 }, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe("createRenderEngine", () => {
  it("applies Render_Scale before init and reports the resulting size", () => {
    const engine = createRenderEngine();
    expect(engine.getCompositeSize()).toEqual({ width: 640, height: 480 });
    engine.setRenderScale(0.5);
    expect(engine.getRenderScale()).toBe(0.5);
    expect(engine.getCompositeSize()).toEqual({ width: 320, height: 240 });
    expect(() => engine.setRenderScale(-1)).toThrow(RangeError);
    expect(engine.getRenderScale()).toBe(0.5);
  });

  it("stores the effect-quality fields of the selected tier", () => {
    const engine = createRenderEngine();
    expect(engine.getQualityTier()).toBe("high");
    engine.setQualityTier("low");
    expect(engine.getQualityTier()).toBe("low");
    expect(engine.getEffectQuality()).toEqual({ emberCount: 24, auraRibbons: 1, noiseOctaves: 1 });
    // Effect quality and Render_Scale are separate axes.
    expect(engine.getRenderScale()).toBe(1);
  });

  it("does not sync frame size before init", () => {
    expect(createRenderEngine().syncFrameSize()).toBe(false);
  });

  it("starts uninitialized with no canvas", () => {
    const engine = createRenderEngine();
    expect(engine.state).toBe("uninitialized");
    expect(engine.canvas).toBeNull();
    expect(engine.error).toBeNull();
  });

  it("enters a distinguishable webgl-unsupported error state when WebGL is unavailable", () => {
    const engine = createRenderEngine();
    expect(() => engine.init(canvasWithoutWebGL(), videoWithoutMetadata)).toThrow(RenderEngineError);
    expect(engine.state).toBe("error");
    expect(engine.error?.reason).toBe("webgl-unsupported");
    expect(engine.canvas).toBeNull();
  });

  it("ignores init after dispose", () => {
    const engine = createRenderEngine();
    engine.dispose();
    engine.init(canvasWithoutWebGL(), videoWithoutMetadata);
    expect(engine.state).toBe("disposed");
    expect(engine.error).toBeNull();
  });

  it("can be disposed from the error state", () => {
    const engine = createRenderEngine();
    expect(() => engine.init(canvasWithoutWebGL(), videoWithoutMetadata)).toThrow();
    engine.dispose();
    expect(engine.state).toBe("disposed");
  });
});

describe("createRenderEngine lifecycle without WebGL", () => {
  function recordingVisual(id: string) {
    const calls: string[] = [];
    const visual: EffectVisual = {
      id,
      init: () => calls.push("init"),
      update: () => calls.push("update"),
      recreate: () => calls.push("recreate"),
      dispose: () => calls.push("dispose"),
    };
    return { visual, calls };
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

  it("makes render a no-op before init and after an init failure", () => {
    const engine = createRenderEngine();
    const { visual, calls } = recordingVisual("ghost");
    engine.addEffectVisual(visual);
    engine.render(input, 16);
    expect(() => engine.init(canvasWithoutWebGL(), videoWithoutMetadata)).toThrow(RenderEngineError);
    engine.render(input, 16);
    // No scene yet, so the visual was neither initialized nor updated.
    expect(calls).toEqual([]);
  });

  it("rejects duplicate effect visual ids", () => {
    const engine = createRenderEngine();
    engine.addEffectVisual(recordingVisual("spell").visual);
    expect(() => engine.addEffectVisual(recordingVisual("spell").visual)).toThrow();
    expect(engine.removeEffectVisual("spell")).toBe(true);
    expect(engine.removeEffectVisual("spell")).toBe(false);
  });

  it("notifies state listeners and disposes idempotently", () => {
    const engine = createRenderEngine();
    const seen: string[] = [];
    engine.onStateChange((state, error) => seen.push(`${state}:${error?.reason ?? "none"}`));
    expect(() => engine.init(canvasWithoutWebGL(), videoWithoutMetadata)).toThrow();
    engine.dispose();
    engine.dispose();
    expect(seen).toEqual(["error:webgl-unsupported", "disposed:none"]);
    expect(engine.error).toBeNull();
  });

  it("isolates a throwing state listener", () => {
    const engine = createRenderEngine();
    engine.onStateChange(() => {
      throw new Error("listener bug");
    });
    expect(() => engine.dispose()).not.toThrow();
    expect(engine.state).toBe("disposed");
  });

  it("ignores effect visuals registered after dispose", () => {
    const engine = createRenderEngine();
    engine.dispose();
    const { visual, calls } = recordingVisual("ghost");
    engine.addEffectVisual(visual);
    expect(engine.removeEffectVisual("ghost")).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("disposeSceneGraph", () => {
  it("disposes geometries, materials and material textures and empties the scene", () => {
    const scene = new Scene();
    const geometry = new BufferGeometry();
    const texture = new Texture();
    const material = new MeshBasicMaterial({ map: texture });
    const disposed: string[] = [];
    geometry.addEventListener("dispose", () => disposed.push("geometry"));
    material.addEventListener("dispose", () => disposed.push("material"));
    texture.addEventListener("dispose", () => disposed.push("texture"));
    const group = new Group();
    group.add(new Mesh(geometry, material));
    scene.add(group);
    disposeSceneGraph(scene);
    expect(disposed.sort()).toEqual(["geometry", "material", "texture"]);
    expect(scene.children).toHaveLength(0);
  });
});
