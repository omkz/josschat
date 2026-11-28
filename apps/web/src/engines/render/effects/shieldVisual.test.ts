import { OrthographicCamera, Scene, ShaderMaterial } from "three";
import { describe, expect, it } from "vitest";
import type { ShieldContext } from "../../effects/shield";
import { QUALITY_TIERS } from "../../quality/qualityController";
import { maxAnchorStepPx } from "../anchorTransition";
import type { EffectVisualContext, RenderHand, RenderInput } from "../effectVisual";
import { SHIELD_VISUAL } from "./shieldLogic";
import { createShieldVisual } from "./shieldVisual";

const SIZE = { width: 640, height: 480 };
const DIAGONAL = Math.hypot(SIZE.width, SIZE.height);

function makeContext(noiseOctaves = 3): EffectVisualContext {
  const tier = QUALITY_TIERS[0];
  return {
    scene: new Scene(),
    camera: new OrthographicCamera(0, SIZE.width, SIZE.height, 0, -1000, 1000),
    compositeSize: SIZE,
    qualityTier: tier.name,
    effectQuality: { emberCount: tier.emberCount, auraRibbons: tier.auraRibbons, noiseOctaves },
  };
}

function hand(id: number, x: number, y: number): RenderHand {
  return { id, landmarks: Array.from({ length: 21 }, () => ({ x, y, z: 0 })) };
}

const lowered: ShieldContext = { state: "lowered", raisedBy: null, raisedByHandId: null, enteredAt: 0 };
const raisedBy = (handId: number): ShieldContext => ({ state: "raised", raisedBy: "gesture", raisedByHandId: handId, enteredAt: 0 });

function input(shield: ShieldContext, hands: RenderHand[] = [], reducedMotion = false): RenderInput {
  return { nowMs: 0, activeEffect: "spell", reducedMotion, face: null, hands, ghost: null, fireball: null, shield };
}

describe("createShieldVisual", () => {
  it("creates one hidden mesh on init and reuses it", () => {
    const visual = createShieldVisual();
    const ctx = makeContext();
    visual.init(ctx);
    const mesh = visual.mesh();
    expect(mesh).not.toBeNull();
    expect(mesh?.visible).toBe(false);
    expect(ctx.scene.children).toContain(mesh);
    visual.update(input(raisedBy(1), [hand(1, 0.25, 0.25)]), 16, ctx);
    expect(visual.mesh()).toBe(mesh);
  });

  it("raises at the originating palm and dissolves in place when lowered", () => {
    const visual = createShieldVisual();
    const ctx = makeContext();
    visual.init(ctx);
    visual.update(input(raisedBy(1), [hand(1, 0.25, 0.25)]), 16, ctx);
    const snap = visual.snapshot();
    expect(snap.visible).toBe(true);
    expect(snap.anchorSource).toBe("landmark");
    expect(snap.anchorX).toBeCloseTo(160);
    expect(snap.anchorY).toBeCloseTo(120);
    // Scene space is y-up.
    expect(visual.mesh()?.position.y).toBeCloseTo(480 - 120);

    for (let i = 0; i < 30; i += 1) visual.update(input(raisedBy(1), [hand(1, 0.25, 0.25)]), 16, ctx);
    expect(snap.activation).toBe(1);

    visual.update(input(lowered, [hand(1, 0.9, 0.9)]), SHIELD_VISUAL.LOWER_MS / 2, ctx);
    expect(snap.visible).toBe(true);
    expect(snap.activation).toBeCloseTo(0.5);
    expect(snap.anchorX).toBeCloseTo(160);
    expect(snap.anchorY).toBeCloseTo(120);

    visual.update(input(lowered), SHIELD_VISUAL.LOWER_MS, ctx);
    expect(snap.visible).toBe(false);
    expect(visual.mesh()?.visible).toBe(false);
  });

  it("moves toward the Fallback_Anchor with a capped step when the Shield hand disappears", () => {
    const visual = createShieldVisual();
    const ctx = makeContext();
    visual.init(ctx);
    visual.update(input(raisedBy(1), [hand(1, 0.1, 0.1)]), 16, ctx);
    const snap = visual.snapshot();
    const startX = snap.anchorX;
    const startY = snap.anchorY;
    visual.update(input(raisedBy(1), []), 16, ctx);
    expect(snap.anchorSource).toBe("fallback");
    const moved = Math.hypot(snap.anchorX - startX, snap.anchorY - startY);
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThanOrEqual(maxAnchorStepPx(SHIELD_VISUAL.ANCHOR_TRANSITION_MS, DIAGONAL, 16) + 1e-9);
    for (let i = 0; i < 20; i += 1) visual.update(input(raisedBy(1), []), 16, ctx);
    expect(snap.anchorX).toBeCloseTo(SIZE.width * SHIELD_VISUAL.FALLBACK_ANCHOR.x);
    expect(snap.anchorY).toBeCloseTo(SIZE.height * SHIELD_VISUAL.FALLBACK_ANCHOR.y);
  });

  it("caps every anchor step across source switches in both directions, varied deltas and a resize mid-transition", () => {
    const visual = createShieldVisual();
    const ctx: EffectVisualContext & { compositeSize: { width: number; height: number } } = {
      ...makeContext(),
      compositeSize: { ...SIZE },
    };
    visual.init(ctx);
    const snap = visual.snapshot();
    const deltas = [16, 8, 33, 50, 100, 5, 24, 16, 70];
    const handAt = (tick: number): [number, number] | null => {
      if (tick < 8) return [0.1, 0.1];
      if (tick < 10) return null; // landmark -> fallback, interrupted
      if (tick < 13) return [0.95, 0.9]; // fallback -> landmark mid-transition
      if (tick < 25) return null; // resize happens in here
      if (tick < 28) return [0.05, 0.95];
      return null;
    };
    let lastW = ctx.compositeSize.width;
    let lastH = ctx.compositeSize.height;
    let lastSource = snap.anchorSource;
    let switches = 0;
    let capped = 0;
    for (let tick = 0; tick < 40; tick++) {
      const dt = deltas[tick % deltas.length] ?? 16;
      if (tick === 16) ctx.compositeSize = { width: 480, height: 360 };
      const pos = handAt(tick);
      const before = { x: snap.anchorX, y: snap.anchorY, initialized: snap.anchorSource !== null };
      visual.update(input(raisedBy(1), pos ? [hand(1, pos[0], pos[1])] : []), dt, ctx);
      expect(snap.visible).toBe(true);
      if (before.initialized) {
        const sx = ctx.compositeSize.width / lastW;
        const sy = ctx.compositeSize.height / lastH;
        const cap = maxAnchorStepPx(SHIELD_VISUAL.ANCHOR_TRANSITION_MS, Math.hypot(ctx.compositeSize.width, ctx.compositeSize.height), dt);
        const moved = Math.hypot(snap.anchorX - before.x * sx, snap.anchorY - before.y * sy);
        expect(moved).toBeLessThanOrEqual(cap + 1e-6);
        if (moved > cap * 0.99) capped++;
      }
      if (lastSource !== null && snap.anchorSource !== lastSource) switches++;
      lastSource = snap.anchorSource;
      lastW = ctx.compositeSize.width;
      lastH = ctx.compositeSize.height;
    }
    expect(switches).toBeGreaterThanOrEqual(4);
    expect(capped).toBeGreaterThanOrEqual(4);
    expect(snap.anchorSource).toBe("fallback");
    expect(snap.anchorX).toBeCloseTo(480 * SHIELD_VISUAL.FALLBACK_ANCHOR.x);
    expect(snap.anchorY).toBeCloseTo(360 * SHIELD_VISUAL.FALLBACK_ANCHOR.y);
  });

  it("reuses its geometry and material across all five quality tiers and repeated raise/lower cycles", () => {
    const visual = createShieldVisual();
    const base = makeContext();
    const effectQuality = { ...base.effectQuality };
    const ctx: EffectVisualContext & { qualityTier: EffectVisualContext["qualityTier"] } = { ...base, effectQuality };
    visual.init(ctx);
    const mesh = visual.mesh();
    if (!mesh) throw new Error("not initialized");
    const geometry = mesh.geometry;
    const material = mesh.material as ShaderMaterial;
    const position = geometry.getAttribute("position");
    const positionArray = position.array;
    for (const tierIndex of [0, 1, 2, 3, 4, 3, 2, 1, 0]) {
      const tier = QUALITY_TIERS[tierIndex];
      if (!tier) throw new Error("missing tier");
      ctx.qualityTier = tier.name;
      effectQuality.noiseOctaves = tier.noiseOctaves;
      effectQuality.emberCount = tier.emberCount;
      effectQuality.auraRibbons = tier.auraRibbons;
      for (let i = 0; i < 30; i += 1) visual.update(input(raisedBy(1), [hand(1, 0.3 + i * 0.01, 0.4)]), 16, ctx);
      expect(material.uniforms["uOctaves"]?.value).toBe(tier.noiseOctaves);
      for (let i = 0; i < 30; i += 1) visual.update(input(lowered), 16, ctx);
      expect(visual.snapshot().visible).toBe(false);
      expect(visual.mesh()).toBe(mesh);
      expect(mesh.geometry).toBe(geometry);
      expect(mesh.material).toBe(material);
      expect(geometry.getAttribute("position")).toBe(position);
      expect(geometry.getAttribute("position").array).toBe(positionArray);
      expect(ctx.scene.children).toHaveLength(1);
    }
  });

  it("drives shader uniforms from quality tier and Reduced_Motion", () => {
    const visual = createShieldVisual();
    const ctx = makeContext(1);
    visual.init(ctx);
    visual.update(input(raisedBy(1), [hand(1, 0.5, 0.5)], true), 16, ctx);
    const material = visual.mesh()?.material as ShaderMaterial;
    expect(material.uniforms["uOctaves"]?.value).toBe(1);
    expect(material.uniforms["uDissolve"]?.value).toBe(0);
    expect(material.uniforms["uActivation"]?.value).toBeGreaterThan(0);
  });

  it("disposes idempotently and can be re-initialized", () => {
    const visual = createShieldVisual();
    const ctx = makeContext();
    visual.init(ctx);
    visual.dispose();
    visual.dispose();
    expect(visual.mesh()).toBeNull();
    expect(ctx.scene.children).toHaveLength(0);
    const ctx2 = makeContext();
    visual.init(ctx2);
    expect(ctx2.scene.children).toHaveLength(1);
    visual.dispose();
  });
});
