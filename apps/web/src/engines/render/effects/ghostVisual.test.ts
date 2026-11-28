import { OrthographicCamera, Scene, type ShaderMaterial } from "three";
import { describe, expect, it } from "vitest";
import { INITIAL_GHOST_CONTEXT, type GhostContext } from "../../effects/ghost";
import { QUALITY_TIERS } from "../../quality/qualityController";
import type { EffectVisualContext, RenderInput, RenderLandmark } from "../effectVisual";
import type { EffectQuality } from "../renderEngine";
import { GHOST_VISUAL } from "./ghostLogic";
import { loadFaceTopologySource, type FaceTopologySource } from "./ghostTopology";
import { createGhostVisual } from "./ghostVisual";

// No WebGL in Node: these tests drive the visual's CPU side (buffers,
// uniforms, visibility) against a real Three.js scene graph and the real
// MediaPipe connection lists. They do not check how anything looks.

const transformed: GhostContext = { ...INITIAL_GHOST_CONTEXT, state: "transformed" };

function quality(name: "high" | "low"): EffectQuality {
  const tier = QUALITY_TIERS.find((t) => t.name === name);
  if (!tier) throw new Error(name);
  return { emberCount: tier.emberCount, auraRibbons: tier.auraRibbons, noiseOctaves: tier.noiseOctaves };
}

function makeContext(): EffectVisualContext & { compositeSize: { width: number; height: number }; effectQuality: EffectQuality } {
  return {
    scene: new Scene(),
    camera: new OrthographicCamera(0, 640, 480, 0, -1000, 1000),
    compositeSize: { width: 640, height: 480 },
    qualityTier: "high",
    effectQuality: quality("high"),
  };
}

/** A plausible 478-point face: points spread inside an ellipse, key landmarks placed explicitly. */
function makeFace(offsetX = 0): RenderLandmark[] {
  const points: RenderLandmark[] = Array.from({ length: 478 }, (_, i) => {
    const angle = i * 2.399963;
    const radius = Math.sqrt((i + 0.5) / 478);
    return { x: 0.5 + offsetX + 0.12 * radius * Math.cos(angle), y: 0.5 + 0.16 * radius * Math.sin(angle), z: 0.01 * radius };
  });
  const set = (i: number, x: number, y: number) => {
    points[i] = { x: x + offsetX, y, z: 0 };
  };
  set(10, 0.5, 0.33);
  set(152, 0.5, 0.67);
  set(234, 0.38, 0.5);
  set(454, 0.62, 0.5);
  set(33, 0.43, 0.45);
  set(263, 0.57, 0.45);
  return points;
}

function input(nowMs: number, face: RenderLandmark[] | null, overrides: Partial<RenderInput> = {}): RenderInput {
  return {
    nowMs,
    activeEffect: "ghost",
    reducedMotion: false,
    face,
    hands: [],
    ghost: transformed,
    fireball: null,
    shield: null,
    ...overrides,
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

let cachedSource: FaceTopologySource | null = null;
async function realSource(): Promise<FaceTopologySource> {
  cachedSource ??= await loadFaceTopologySource();
  return cachedSource;
}

async function readyVisual() {
  const source = await realSource();
  const visual = createGhostVisual({ loadTopologySource: () => Promise.resolve(source) });
  const context = makeContext();
  visual.init(context);
  visual.update(input(0, makeFace()), 16, context);
  await flush();
  return { visual, context };
}

function uniform(material: unknown, name: string): unknown {
  return (material as ShaderMaterial).uniforms[name]?.value;
}

describe("Ghost visual", () => {
  it("adds its objects once and draws nothing while neutral", async () => {
    const source = await realSource();
    let loads = 0;
    const visual = createGhostVisual({
      loadTopologySource: () => {
        loads++;
        return Promise.resolve(source);
      },
    });
    const context = makeContext();
    visual.init(context);
    visual.init(context);
    expect(context.scene.children).toHaveLength(8);
    visual.update(input(0, makeFace(), { ghost: INITIAL_GHOST_CONTEXT }), 16, context);
    expect(context.scene.children.every((child) => !child.visible)).toBe(true);
    // Topology data is only requested once Ghost transforms.
    expect(loads).toBe(0);
    expect(visual.snapshot().topologyStatus).toBe("idle");
  });

  it("anchors the face mesh and aura to the tracked face once transformed", async () => {
    const { visual, context } = await readyVisual();
    const objects = visual.objects();
    expect(objects?.faceGeometry.index?.count).toBe((852 + 32) * 3);
    expect(objects?.wireGeometry.index?.count).toBe(1322 * 2);

    let now = 16;
    for (; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    const snap = visual.snapshot();
    expect(snap.transition).toBe(1);
    expect(snap.faceVisibility).toBe(1);
    expect(snap.faceMeshVisible).toBe(true);
    expect(snap.visibleAuraRibbons).toBe(3);
    expect(snap.fallbackActive).toBe(false);
    // Head centre is between landmarks 10 and 152, in scene units (y up).
    const ribbon = objects?.ribbons[0];
    expect(ribbon?.position.x).toBeCloseTo(320);
    expect(ribbon?.position.y).toBeGreaterThan(240);
  });

  it("fades face-anchored parts out on face loss, keeps the fallback grade animating and never moves the held pose", async () => {
    const { visual, context } = await readyVisual();
    let now = 16;
    for (; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    const lastFaceAt = now - 16;
    const positions = visual.objects()?.faceGeometry.getAttribute("position").array as Float32Array;
    const held = Float32Array.from(positions);
    const grade = visual.objects()?.grade.material;
    const timeBefore = uniform(grade, "uTime") as number;

    const deadline = lastFaceAt + GHOST_VISUAL.FACE_HOLD_MS + GHOST_VISUAL.FACE_FADE_OUT_MS;
    for (; now <= deadline; now += 16) {
      visual.update(input(now, null), 16, context);
      // Face-anchored geometry is drawn only from the last real face result.
      if (visual.snapshot().faceMeshVisible) {
        expect(visual.snapshot().poseFromMs).toBe(lastFaceAt);
        expect(Array.from(positions)).toEqual(Array.from(held));
      }
    }
    visual.update(input(now, null), 16, context);
    const snap = visual.snapshot();
    expect(snap.faceMeshVisible).toBe(false);
    expect(snap.visibleAuraRibbons).toBe(0);
    expect(snap.poseFromMs).toBeNull();
    expect(snap.fallbackActive).toBe(true);
    expect(snap.frameLayersVisible).toBe(true);
    expect(snap.frameGradeLevel).toBeCloseTo(GHOST_VISUAL.FALLBACK_FRAME_GRADE);
    expect(uniform(grade, "uTime") as number).toBeGreaterThan(timeBefore);
  });

  it("fades back in from zero at the new position when the face returns after a gap", async () => {
    const { visual, context } = await readyVisual();
    let now = 16;
    for (; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    for (const end = now + 600; now <= end; now += 16) visual.update(input(now, null), 16, context);
    expect(visual.snapshot().faceVisibility).toBe(0);
    visual.update(input(now, makeFace(0.2)), 16, context);
    const snap = visual.snapshot();
    expect(snap.poseFromMs).toBe(now);
    expect(snap.faceVisibility).toBeGreaterThan(0);
    expect(snap.faceVisibility).toBeLessThan(0.1);
    expect(visual.objects()?.ribbons[0]?.position.x).toBeCloseTo(0.7 * 640);
  });

  it("drops a held pose at once when the composite size changes", async () => {
    const { visual, context } = await readyVisual();
    let now = 16;
    for (; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    visual.update(input(now, null), 16, context);
    expect(visual.snapshot().faceMeshVisible).toBe(true);
    context.compositeSize = { width: 480, height: 360 };
    visual.update(input(now + 16, null), 16, context);
    expect(visual.snapshot().faceMeshVisible).toBe(false);
    expect(visual.snapshot().poseFromMs).toBeNull();
  });

  it("shows only the Ghost_Fallback_Grade when the topology cannot load", async () => {
    const visual = createGhostVisual({ loadTopologySource: () => Promise.reject(new Error("offline")) });
    const context = makeContext();
    visual.init(context);
    visual.update(input(0, makeFace()), 16, context);
    await flush();
    for (let now = 16; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    const snap = visual.snapshot();
    expect(snap.topologyStatus).toBe("failed");
    expect(snap.faceMeshVisible).toBe(false);
    expect(snap.frameLayersVisible).toBe(true);
    expect(snap.fallbackActive).toBe(true);
  });

  it("reduces ribbons on a low tier and keeps every buffer", async () => {
    const { visual, context } = await readyVisual();
    const objects = visual.objects();
    const position = objects?.faceGeometry.getAttribute("position");
    const index = objects?.faceGeometry.index;
    context.effectQuality = quality("low");
    let now = 16;
    for (; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    expect(visual.snapshot().visibleAuraRibbons).toBe(1);
    expect(uniform(objects?.glow.material, "uOctaves")).toBe(1);
    expect(objects?.faceGeometry.getAttribute("position")).toBe(position);
    expect(objects?.faceGeometry.index).toBe(index);
  });

  it("draws no face-anchored geometry while no face result has ever arrived (face model not loaded) and still animates the fallback grade", async () => {
    const source = await realSource();
    const visual = createGhostVisual({ loadTopologySource: () => Promise.resolve(source) });
    const context = makeContext();
    visual.init(context);
    visual.update(input(0, null), 16, context);
    await flush();
    const objects = visual.objects();
    const positions = objects?.faceGeometry.getAttribute("position").array as Float32Array;
    const grade = objects?.grade.material;
    let lastTime = uniform(grade, "uTime") as number;
    for (let now = 16; now <= 1000; now += 16) {
      visual.update(input(now, null), 16, context);
      const snap = visual.snapshot();
      expect(snap.faceMeshVisible).toBe(false);
      expect(snap.poseFromMs).toBeNull();
      expect([objects?.pallor, objects?.glow, objects?.wire, ...(objects?.ribbons ?? [])].some((o) => o?.visible)).toBe(false);
      const time = uniform(grade, "uTime") as number;
      expect(time).toBeGreaterThan(lastTime);
      lastTime = time;
    }
    const snap = visual.snapshot();
    expect(snap.topologyStatus).toBe("ready");
    expect(snap.fallbackActive).toBe(true);
    expect(objects?.grade.visible).toBe(true);
    expect(snap.frameGradeLevel).toBeCloseTo(GHOST_VISUAL.FALLBACK_FRAME_GRADE);
    // Positions were never written from anything.
    expect(positions.every((v) => v === 0)).toBe(true);
  });

  it("restarts the face fade from zero at the new position when the face jumps on reacquire inside the hold", async () => {
    const { visual, context } = await readyVisual();
    let now = 16;
    for (; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    const positions = visual.objects()?.faceGeometry.getAttribute("position").array as Float32Array;
    // Miss a few results, staying inside FACE_HOLD_MS: the held pose stays at full visibility.
    for (const end = now + GHOST_VISUAL.FACE_HOLD_MS - 32; now <= end; now += 16) visual.update(input(now, null), 16, context);
    expect(visual.snapshot().faceVisibility).toBe(1);
    visual.update(input(now, makeFace(0.2)), 16, context);
    const snap = visual.snapshot();
    expect(snap.poseFromMs).toBe(now);
    expect(snap.faceVisibility).toBeGreaterThan(0);
    expect(snap.faceVisibility).toBeLessThan(0.1);
    // Forehead landmark 10 and the aura are at the new face, not the held one.
    expect(positions[10 * 3]).toBeCloseTo(0.7 * 640);
    expect(visual.objects()?.ribbons[0]?.position.x).toBeCloseTo(0.7 * 640);
  });

  it("hides face-anchored layers at once on a degenerate face result and keeps the fallback grade animating", async () => {
    const { visual, context } = await readyVisual();
    let now = 16;
    for (; now <= 1000; now += 16) visual.update(input(now, makeFace()), 16, context);
    expect(visual.snapshot().faceMeshVisible).toBe(true);
    const grade = visual.objects()?.grade.material;
    const timeBefore = uniform(grade, "uTime") as number;
    const collapsed = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
    visual.update(input(now, collapsed), 16, context);
    const snap = visual.snapshot();
    expect(snap.faceMeshVisible).toBe(false);
    expect(snap.visibleAuraRibbons).toBe(0);
    expect(snap.poseFromMs).toBeNull();
    expect(snap.frameLayersVisible).toBe(true);
    expect(uniform(grade, "uTime") as number).toBeGreaterThan(timeBefore);
  });

  it("keeps every geometry, attribute and material across all five quality tiers; only the ribbon count changes", async () => {
    const { visual, context } = await readyVisual();
    const objects = visual.objects();
    if (!objects) throw new Error("not initialized");
    const attributes = ["position", "normal", "aMask"].map((name) => objects.faceGeometry.getAttribute(name));
    const arrays = attributes.map((a) => a.array);
    const indices = [objects.faceGeometry.index, objects.wireGeometry.index];
    const meshes = [objects.grade, objects.mist, objects.pallor, objects.glow, objects.wire, ...objects.ribbons];
    const geometries = meshes.map((m) => m.geometry);
    const materials = meshes.map((m) => m.material);
    let now = 16;
    for (const tierIndex of [0, 1, 2, 3, 4, 3, 2, 1, 0]) {
      const tier = QUALITY_TIERS[tierIndex];
      if (!tier) throw new Error("missing tier");
      context.effectQuality = { emberCount: tier.emberCount, auraRibbons: tier.auraRibbons, noiseOctaves: tier.noiseOctaves };
      for (const end = now + 400; now <= end; now += 16) visual.update(input(now, makeFace((now % 160) / 4000)), 16, context);
      expect(visual.snapshot().visibleAuraRibbons).toBe(tier.auraRibbons);
      expect(visual.objects()).toBe(objects);
      ["position", "normal", "aMask"].forEach((name, i) => {
        expect(objects.faceGeometry.getAttribute(name)).toBe(attributes[i]);
        expect(objects.faceGeometry.getAttribute(name).array).toBe(arrays[i]);
      });
      expect(objects.faceGeometry.index).toBe(indices[0]);
      expect(objects.wireGeometry.index).toBe(indices[1]);
      meshes.forEach((m, i) => {
        expect(m.geometry).toBe(geometries[i]);
        expect(m.material).toBe(materials[i]);
      });
      expect(context.scene.children).toHaveLength(8);
    }
  });

  it("uses a plain opacity change under Reduced_Motion", async () => {
    const { visual, context } = await readyVisual();
    visual.update(input(16, makeFace(), { reducedMotion: true }), 100, context);
    const glow = visual.objects()?.glow.material;
    expect(uniform(glow, "uDissolve")).toBe(0);
    expect(uniform(glow, "uFlicker")).toBe(0);
    expect(visual.snapshot().transition).toBeCloseTo(16 / GHOST_VISUAL.TRANSITION_IN_MS + 100 / GHOST_VISUAL.REDUCED_MOTION_FADE_MS);
  });

  it("disposes idempotently and reuses the cached topology on a later init", async () => {
    const { visual, context } = await readyVisual();
    visual.dispose();
    visual.dispose();
    expect(context.scene.children).toHaveLength(0);
    expect(visual.objects()).toBeNull();
    const next = makeContext();
    visual.init(next);
    expect(next.scene.children).toHaveLength(8);
    expect(visual.objects()?.faceGeometry.index?.count).toBe((852 + 32) * 3);
  });
});
