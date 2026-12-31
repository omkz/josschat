import { BufferGeometry, Matrix4, Mesh, MeshBasicMaterial, MeshPhongMaterial, OrthographicCamera, Scene, type Material } from "three";
import { describe, expect, it } from "vitest";
import { INITIAL_GHOST_CONTEXT } from "../../effects/ghost";
import type { EffectVisualContext, RenderInput, RenderLandmark } from "../effectVisual";
import { FACE_TOPOLOGY, loadFaceTopologySource } from "./ghostTopology";
import { computeHeadPose, createHeadPoseInfo } from "./sunglassesPose";
import {
  SUNGLASSES_RENDER,
  buildOccluderTopology,
  createSunglassesVisual,
  orderRing,
  type OccluderTopology,
} from "./sunglassesVisual";

// No WebGL in Node: these tests drive the CPU side (scene graph, buffers,
// materials, visibility) with the real MediaPipe connection lists. How the
// glasses look, and occlusion on a real face, are manual checks.

function makeContext(): EffectVisualContext {
  return {
    scene: new Scene(),
    camera: new OrthographicCamera(0, 640, 480, 0, -1000, 1000),
    compositeSize: { width: 640, height: 480 },
    qualityTier: "high",
    effectQuality: { emberCount: 128, auraRibbons: 3, noiseOctaves: 3 },
  };
}

/** A plausible 478-point face with the pose landmarks placed explicitly. */
function makeFace(offsetX = 0): RenderLandmark[] {
  const points: RenderLandmark[] = Array.from({ length: FACE_TOPOLOGY.VERTEX_COUNT }, (_, i) => {
    const angle = i * 2.399963;
    const radius = Math.sqrt((i + 0.5) / FACE_TOPOLOGY.VERTEX_COUNT);
    return { x: 0.5 + offsetX + 0.12 * radius * Math.cos(angle), y: 0.5 + 0.16 * radius * Math.sin(angle), z: -0.02 * (1 - radius) };
  });
  const set = (i: number, x: number, y: number) => {
    points[i] = { x: x + offsetX, y, z: 0 };
  };
  set(10, 0.5, 0.33);
  set(152, 0.5, 0.67);
  set(33, 0.43, 0.45);
  set(263, 0.57, 0.45);
  return points;
}

function input(face: RenderLandmark[] | null, overrides: Partial<RenderInput> = {}): RenderInput {
  return {
    nowMs: 0,
    activeEffect: "gesture",
    reducedMotion: false,
    face,
    hands: [],
    ghost: INITIAL_GHOST_CONTEXT,
    fireball: null,
    shield: null,
    faceFilter: "sunglasses",
    ...overrides,
  };
}

let realTopology: Promise<OccluderTopology> | null = null;
function topology(): Promise<OccluderTopology> {
  realTopology ??= loadFaceTopologySource().then(buildOccluderTopology);
  return realTopology;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function readyVisual() {
  const loaded = await topology();
  const visual = createSunglassesVisual({ loadTopology: () => Promise.resolve(loaded) });
  const context = makeContext();
  visual.init(context);
  await flush();
  return { visual, context, loaded };
}

describe("occluder topology", () => {
  it("orders the face oval into one closed ring and adds two skirt triangles per segment", async () => {
    const loaded = await topology();
    expect(loaded.ring.length).toBeGreaterThan(20);
    expect(new Set(loaded.ring).size).toBe(loaded.ring.length);
    expect(loaded.index.length % 3).toBe(0);
    const maxIndex = Math.max(...loaded.index);
    expect(maxIndex).toBe(FACE_TOPOLOGY.VERTEX_COUNT + loaded.ring.length - 1);
  });

  it("rejects connections that are not a single loop", () => {
    expect(orderRing([{ start: 0, end: 1 }, { start: 1, end: 2 }])).toBeNull();
    expect(orderRing([{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 0 }, { start: 3, end: 4 }, { start: 4, end: 5 }, { start: 5, end: 3 }])).toBeNull();
    expect(Array.from(orderRing([{ start: 0, end: 1 }, { start: 1, end: 2 }, { start: 2, end: 0 }])!)).toHaveLength(3);
  });
});

describe("sunglasses visual (M5.1 Requirements 2, 5, 7)", () => {
  it("adds glasses, occluder and its own lights to the scene, hidden until a face is tracked", async () => {
    const { visual, context } = await readyVisual();
    const objects = visual.objects()!;
    expect(context.scene.children).toEqual(expect.arrayContaining([objects.glasses, objects.occluder, ...objects.lights]));
    visual.update(input(null), 16, context);
    expect(objects.glasses.visible).toBe(false);
    expect(objects.occluder.visible).toBe(false);
  });

  it("draws at the head pose with a tracked face, and applies a new pose directly after reacquisition", async () => {
    const { visual, context } = await readyVisual();
    const objects = visual.objects()!;
    const expected = new Matrix4();
    visual.update(input(makeFace()), 16, context);
    computeHeadPose(makeFace(), context.compositeSize, expected, createHeadPoseInfo());
    expect(objects.glasses.visible).toBe(true);
    expect(objects.occluder.visible).toBe(true);
    expect(objects.glasses.matrix.equals(expected)).toBe(true);
    visual.update(input(null), 16, context);
    expect(visual.snapshot().visible).toBe(false);
    // Reacquired far to the right: no interpolation from the old pose.
    visual.update(input(makeFace(0.25)), 16, context);
    computeHeadPose(makeFace(0.25), context.compositeSize, expected, createHeadPoseInfo());
    expect(objects.glasses.matrix.equals(expected)).toBe(true);
  });

  it("stays hidden with the filter off, while Ghost is transformed, and for degenerate faces", async () => {
    const { visual, context } = await readyVisual();
    const hidden = (i: RenderInput) => {
      visual.update(i, 16, context);
      return !visual.objects()!.glasses.visible && !visual.objects()!.occluder.visible;
    };
    expect(hidden(input(makeFace(), { faceFilter: null }))).toBe(true);
    expect(hidden(input(makeFace(), { ghost: { ...INITIAL_GHOST_CONTEXT, state: "transformed" } }))).toBe(true);
    const nan = makeFace();
    nan[33] = { x: Number.NaN, y: 0.4 };
    expect(hidden(input(nan))).toBe(true);
    const collapsed = makeFace();
    collapsed[263] = collapsed[33]!;
    expect(hidden(input(collapsed))).toBe(true);
    expect(hidden(input(makeFace().slice(0, 300)))).toBe(true);
    // A valid face afterwards shows them again with a finite matrix.
    visual.update(input(makeFace()), 16, context);
    expect(visual.objects()!.glasses.visible).toBe(true);
    expect(visual.objects()!.glasses.matrix.elements.every(Number.isFinite)).toBe(true);
  });

  it("is never drawn before the occluder topology is ready", async () => {
    let resolve!: (t: OccluderTopology) => void;
    const visual = createSunglassesVisual({ loadTopology: () => new Promise((r) => (resolve = r)) });
    const context = makeContext();
    visual.init(context);
    visual.update(input(makeFace()), 16, context);
    expect(visual.snapshot()).toMatchObject({ visible: false, topologyStatus: "loading" });
    resolve(await topology());
    await flush();
    visual.update(input(makeFace()), 16, context);
    expect(visual.snapshot()).toMatchObject({ visible: true, topologyStatus: "ready" });
  });

  it("ignores a topology load that resolves after dispose", async () => {
    let resolve!: (t: OccluderTopology) => void;
    let loads = 0;
    const visual = createSunglassesVisual({
      loadTopology: () => {
        loads += 1;
        return new Promise((r) => (resolve = r));
      },
    });
    const context = makeContext();
    visual.init(context);
    const stale = resolve;
    visual.dispose();
    stale(await topology());
    await flush();
    expect(visual.objects()).toBeNull();
    // Re-initialized after the stale load: it loads again and only that load applies.
    visual.init(context);
    expect(loads).toBe(2);
    const occluder = visual.objects()!.occluder;
    expect(occluder.geometry.index).toBeNull();
    resolve(await topology());
    await flush();
    expect(occluder.geometry.index).not.toBeNull();
  });

  it("throws on the next update after a failed topology load, so the filter guard reports it", async () => {
    const visual = createSunglassesVisual({ loadTopology: () => Promise.reject(new Error("chunk failed")) });
    const context = makeContext();
    visual.init(context);
    await flush();
    expect(() => visual.update(input(makeFace()), 16, context)).toThrow("chunk failed");
    expect(visual.objects()!.glasses.visible).toBe(false);
  });

  it("orders the depth-only occluder before the glasses and makes the glasses test depth", async () => {
    const { visual } = await readyVisual();
    const { glasses, occluder } = visual.objects()!;
    const occluderMaterial = occluder.material as MeshBasicMaterial;
    expect(occluderMaterial.colorWrite).toBe(false);
    expect(occluderMaterial.depthWrite).toBe(true);
    const meshes: Mesh[] = [];
    glasses.traverse((o) => {
      if (o instanceof Mesh) meshes.push(o);
    });
    expect(meshes.length).toBeGreaterThanOrEqual(7);
    for (const m of meshes) {
      expect(m.renderOrder).toBeGreaterThan(occluder.renderOrder);
      expect((m.material as Material).depthTest).toBe(true);
      // Same transparent pass as the occluder, so the order holds.
      expect((m.material as Material).transparent).toBe(true);
      expect(m.material).toBeInstanceOf(MeshPhongMaterial);
    }
    // Every other visual draws later (Ghost 10+, Fireball 20+, Shield 30).
    expect(SUNGLASSES_RENDER.RENDER_ORDER.LENS).toBeLessThan(10);
  });

  it("pushes the skirt back behind the face along the head's −Z", async () => {
    const { visual, context, loaded } = await readyVisual();
    visual.update(input(makeFace()), 16, context);
    const positions = visual.objects()!.occluder.geometry.getAttribute("position").array as Float32Array;
    for (let i = 0; i < loaded.ring.length; i++) {
      const front = positions[loaded.ring[i]! * 3 + 2]!;
      const back = positions[(FACE_TOPOLOGY.VERTEX_COUNT + i) * 3 + 2]!;
      expect(back).toBeLessThan(front);
    }
  });

  it("reuses its buffers and matrix every tick", async () => {
    const { visual, context } = await readyVisual();
    const { glasses, occluder } = visual.objects()!;
    const array = occluder.geometry.getAttribute("position").array;
    const matrix = glasses.matrix;
    for (let i = 0; i < 5; i++) visual.update(input(makeFace(i * 0.01)), 16, context);
    expect(occluder.geometry.getAttribute("position").array).toBe(array);
    expect(glasses.matrix).toBe(matrix);
  });

  it("dispose removes every object and releases every geometry and material once", async () => {
    const { visual, context } = await readyVisual();
    const { glasses, occluder } = visual.objects()!;
    const geometries = new Set<BufferGeometry>([occluder.geometry]);
    const materials = new Set<Material>([occluder.material as Material]);
    glasses.traverse((o) => {
      if (o instanceof Mesh) {
        geometries.add(o.geometry);
        materials.add(o.material as Material);
      }
    });
    let disposed = 0;
    for (const item of [...geometries, ...materials]) item.addEventListener("dispose", () => (disposed += 1));
    visual.dispose();
    visual.dispose();
    expect(context.scene.children).toHaveLength(0);
    expect(disposed).toBe(geometries.size + materials.size);
    expect(visual.objects()).toBeNull();
  });
});
