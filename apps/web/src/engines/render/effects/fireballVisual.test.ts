import { OrthographicCamera, Scene, type ShaderMaterial } from "three";
import { describe, expect, it } from "vitest";
import { FIREBALL, type FireballContext } from "../../effects/fireball";
import { QUALITY_TIERS } from "../../quality/qualityController";
import { maxAnchorStepPx } from "../anchorTransition";
import type { EffectVisualContext, RenderEffectId, RenderHand, RenderInput } from "../effectVisual";
import { FIREBALL_VISUAL, activeTrailSamples } from "./fireballMotion";
import { createFireballVisual } from "./fireballVisual";

const SIZE = { width: 640, height: 480 };
const DIAGONAL = Math.hypot(SIZE.width, SIZE.height);

function makeContext(tierIndex = 0): EffectVisualContext {
  const tier = QUALITY_TIERS[tierIndex];
  if (!tier) throw new Error("missing tier");
  return {
    scene: new Scene(),
    camera: new OrthographicCamera(0, SIZE.width, SIZE.height, 0, -1000, 1000),
    compositeSize: SIZE,
    qualityTier: tier.name,
    effectQuality: { emberCount: tier.emberCount, auraRibbons: tier.auraRibbons, noiseOctaves: tier.noiseOctaves },
  };
}

function hand(id: number, x: number, y: number): RenderHand {
  return { id, landmarks: Array.from({ length: 21 }, () => ({ x, y, z: 0 })) };
}

const fb = (partial: Partial<FireballContext>): FireballContext => ({
  state: "idle",
  lockedHandId: null,
  sequenceKind: "none",
  enteredAt: 0,
  ...partial,
});

function input(
  fireball: FireballContext | null,
  nowMs: number,
  hands: RenderHand[] = [],
  activeEffect: RenderEffectId | null = "spell",
  reducedMotion = false,
): RenderInput {
  return { nowMs, activeEffect, reducedMotion, face: null, hands, ghost: null, fireball, shield: null };
}

describe("createFireballVisual", () => {
  it("creates core, embers and trail once on init, hidden, and reuses them", () => {
    const visual = createFireballVisual();
    const ctx = makeContext();
    visual.init(ctx);
    const objects = visual.objects();
    expect(objects).not.toBeNull();
    expect(ctx.scene.children).toHaveLength(3);
    expect(objects?.core.visible).toBe(false);
    const emberBuffer = objects?.embers.geometry.getAttribute("position").array;
    expect(emberBuffer?.length).toBe(FIREBALL_VISUAL.MAX_EMBERS * 3);
    const gesture = fb({ state: "summoned", sequenceKind: "gesture", lockedHandId: 1, enteredAt: 0 });
    for (let t = 16; t < 400; t += 16) visual.update(input(gesture, t, [hand(1, 0.25, 0.5)]), 16, ctx);
    expect(visual.objects()).toBe(objects);
    expect(objects?.embers.geometry.getAttribute("position").array).toBe(emberBuffer);
    expect(visual.snapshot().aliveEmbers).toBeGreaterThan(0);
  });

  it("anchors to the Locked_Hand palm and moves to the Fallback_Anchor within the per-frame cap", () => {
    const visual = createFireballVisual();
    const ctx = makeContext();
    visual.init(ctx);
    const gesture = fb({ state: "summoned", sequenceKind: "gesture", lockedHandId: 1 });
    visual.update(input(gesture, 16, [hand(1, 0.25, 0.25)]), 16, ctx);
    const snap = visual.snapshot();
    expect(snap.anchorSource).toBe("landmark");
    expect(snap.anchorX).toBeCloseTo(160);
    expect(snap.anchorY).toBeCloseTo(120);
    expect(visual.objects()?.core.position.y).toBeCloseTo(480 - 120);

    const cap = maxAnchorStepPx(FIREBALL.ANCHOR_TRANSITION_MS, DIAGONAL, 16);
    const fx = FIREBALL.FALLBACK_ANCHOR.x * SIZE.width;
    const fy = FIREBALL.FALLBACK_ANCHOR.y * SIZE.height;
    // Hand lost from view: source switches to fallback without a jump.
    for (let i = 0; i < 40; i++) {
      const px = snap.anchorX;
      const py = snap.anchorY;
      visual.update(input(gesture, 32 + i * 16, []), 16, ctx);
      expect(Math.hypot(snap.anchorX - px, snap.anchorY - py)).toBeLessThanOrEqual(cap + 1e-6);
    }
    expect(snap.anchorSource).toBe("fallback");
    expect(snap.anchorX).toBeCloseTo(fx);
    expect(snap.anchorY).toBeCloseTo(fy);
  });

  it("grows while charging and flies toward the upper centre on release", () => {
    const visual = createFireballVisual();
    const ctx = makeContext();
    visual.init(ctx);
    const snap = visual.snapshot();
    visual.update(input(fb({ state: "summoned", sequenceKind: "manual", enteredAt: 0 }), 16), 16, ctx);
    const startRadius = snap.coreRadiusPx;
    const charging = fb({ state: "charging", sequenceKind: "manual", enteredAt: 100 });
    for (let t = 116; t <= 100 + FIREBALL.CHARGE_MAX_MS + 100; t += 16) visual.update(input(charging, t), 16, ctx);
    expect(snap.phase).toBe("charging");
    expect(snap.coreRadiusPx).toBeGreaterThan(startRadius);
    const chargedRadius = snap.coreRadiusPx;
    const startY = snap.coreY;

    const releasedAt = 2000;
    const released = fb({ state: "released", sequenceKind: "manual", enteredAt: releasedAt });
    visual.update(input(released, releasedAt), 16, ctx);
    expect(snap.coreY).toBeCloseTo(startY);
    let prevY = snap.coreY;
    for (let t = releasedAt + 16; t <= releasedAt + FIREBALL.FLIGHT_DURATION_MS / 2; t += 16) {
      visual.update(input(released, t), 16, ctx);
      expect(snap.coreY).toBeLessThan(prevY);
      prevY = snap.coreY;
    }
    expect(snap.phase).toBe("released");
    expect(snap.coreRadiusPx).toBeLessThan(chargedRadius);
    expect(snap.trailSamples).toBeGreaterThan(1);
    expect(visual.objects()?.trail.visible).toBe(true);
    for (let t = releasedAt + 320; t <= releasedAt + FIREBALL.FLIGHT_DURATION_MS; t += 16) visual.update(input(released, t), 16, ctx);
    visual.update(input(released, releasedAt + FIREBALL.FLIGHT_DURATION_MS), 8, ctx);
    expect(snap.coreY).toBeCloseTo(FIREBALL_VISUAL.FLIGHT_TARGET.y * SIZE.height, 0);
    expect(snap.opacity).toBe(0);
  });

  it("fades out in place on cancel and clears immediately when the Spell is not active", () => {
    const visual = createFireballVisual();
    const ctx = makeContext();
    visual.init(ctx);
    const snap = visual.snapshot();
    const gesture = fb({ state: "summoned", sequenceKind: "gesture", lockedHandId: 1 });
    for (let t = 16; t < 300; t += 16) visual.update(input(gesture, t, [hand(1, 0.3, 0.6)]), 16, ctx);
    expect(snap.opacity).toBe(1);
    const x = snap.coreX;
    visual.update(input(fb({ state: "idle", enteredAt: 300 }), 316), 16, ctx);
    expect(snap.phase).toBe("fading");
    expect(snap.opacity).toBeGreaterThan(0);
    expect(snap.opacity).toBeLessThan(1);
    expect(snap.coreX).toBeCloseTo(x);
    for (let t = 332; t < 332 + FIREBALL_VISUAL.FADE_OUT_MS; t += 16) visual.update(input(fb({ state: "idle", enteredAt: 300 }), t), 16, ctx);
    expect(snap.opacity).toBe(0);
    expect(visual.objects()?.core.visible).toBe(false);

    for (let t = 16; t < 300; t += 16) visual.update(input(gesture, 1000 + t, [hand(1, 0.3, 0.6)]), 16, ctx);
    visual.update(input(gesture, 1400, [], "ghost"), 16, ctx);
    expect(snap.phase).toBe("hidden");
    expect(snap.aliveEmbers).toBe(0);
    const objects = visual.objects();
    expect(objects?.core.visible || objects?.embers.visible || objects?.trail.visible).toBe(false);
  });

  it("changes only the active ember slots with the quality tier", () => {
    const visual = createFireballVisual();
    const quality = { emberCount: 128, auraRibbons: 3, noiseOctaves: 3 };
    const ctx: EffectVisualContext = { ...makeContext(), effectQuality: quality };
    visual.init(ctx);
    const summoned = fb({ state: "summoned", sequenceKind: "manual" });
    visual.update(input(summoned, 16), 16, ctx);
    expect(visual.snapshot().activeEmberSlots).toBe(128);
    const buffer = visual.objects()?.embers.geometry.getAttribute("position").array;
    const low = QUALITY_TIERS[QUALITY_TIERS.length - 1];
    if (!low) throw new Error("missing tier");
    quality.emberCount = low.emberCount;
    for (let t = 32; t < 600; t += 16) visual.update(input(summoned, t), 16, ctx);
    expect(visual.snapshot().activeEmberSlots).toBe(low.emberCount);
    expect(visual.snapshot().aliveEmbers).toBeLessThanOrEqual(low.emberCount);
    expect(visual.objects()?.embers.geometry.drawRange.count).toBe(low.emberCount);
    expect(visual.objects()?.embers.geometry.getAttribute("position").array).toBe(buffer);
  });

  it("caps every anchor step across source switches in both directions, varied deltas, a release and a resize mid-transition", () => {
    const visual = createFireballVisual();
    const ctx: EffectVisualContext & { compositeSize: { width: number; height: number } } = {
      ...makeContext(),
      compositeSize: { ...SIZE },
    };
    visual.init(ctx);
    const snap = visual.snapshot();
    const deltas = [16, 8, 33, 50, 100, 5, 24, 16, 70];
    // Hand position per tick, or null when the Locked_Hand is not tracked.
    const handAt = (tick: number): [number, number] | null => {
      if (tick < 10) return [0.1, 0.1];
      if (tick < 13) return null; // landmark -> fallback, interrupted
      if (tick < 16) return [0.9, 0.15]; // fallback -> landmark mid-transition
      if (tick < 30) return null; // resize happens in here
      if (tick < 34) return [0.05, 0.95];
      return null;
    };
    const summoned = fb({ state: "summoned", sequenceKind: "gesture", lockedHandId: 1, enteredAt: 0 });
    let now = 0;
    let switches = 0;
    let capped = 0;
    let lastSource = snap.anchorSource;
    const releaseTick = 36;
    let released = summoned;
    let lastW = ctx.compositeSize.width;
    let lastH = ctx.compositeSize.height;
    for (let tick = 0; tick < 50; tick++) {
      const dt = deltas[tick % deltas.length] ?? 16;
      now += dt;
      if (tick === 20) ctx.compositeSize = { width: 480, height: 360 };
      if (tick === releaseTick) released = fb({ state: "released", sequenceKind: "gesture", lockedHandId: 1, enteredAt: now });
      const pos = handAt(tick);
      const hands = pos ? [hand(1, pos[0], pos[1])] : [];
      const before = { x: snap.anchorX, y: snap.anchorY, initialized: snap.anchorSource !== null };
      visual.update(input(tick >= releaseTick ? released : summoned, now, hands), dt, ctx);
      if (before.initialized) {
        // A Render_Scale change rescales the held anchor; the cap applies to movement on top of that.
        const sx = ctx.compositeSize.width / lastW;
        const sy = ctx.compositeSize.height / lastH;
        const cap = maxAnchorStepPx(FIREBALL.ANCHOR_TRANSITION_MS, Math.hypot(ctx.compositeSize.width, ctx.compositeSize.height), dt);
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
    // The cap was actually binding, so the transition was exercised rather than skipped.
    expect(capped).toBeGreaterThanOrEqual(4);
    // After the resize, the anchor ends on the Fallback_Anchor of the new size.
    expect(snap.anchorSource).toBe("fallback");
    expect(snap.anchorX).toBeCloseTo(FIREBALL.FALLBACK_ANCHOR.x * 480);
    expect(snap.anchorY).toBeCloseTo(FIREBALL.FALLBACK_ANCHOR.y * 360);
  });

  it("keeps every ember and trail buffer across all five quality tiers; only active slots and draw ranges change", () => {
    const visual = createFireballVisual();
    const base = makeContext();
    const effectQuality = { ...base.effectQuality };
    const ctx: EffectVisualContext & { qualityTier: EffectVisualContext["qualityTier"] } = { ...base, effectQuality };
    visual.init(ctx);
    const objects = visual.objects();
    if (!objects) throw new Error("not initialized");
    const emberGeometry = objects.embers.geometry;
    const trailGeometry = objects.trail.geometry;
    const tracked = [
      ...["position", "aAlpha", "aSize"].map((name) => emberGeometry.getAttribute(name)),
      ...["position", "aAlpha", "aSide"].map((name) => trailGeometry.getAttribute(name)),
      trailGeometry.index,
    ];
    const arrays = tracked.map((attribute) => attribute?.array);
    const lengths = arrays.map((array) => array?.length);
    const materials = [objects.core.material, objects.embers.material, objects.trail.material];
    const coreGeometry = objects.core.geometry;
    const children = [...ctx.scene.children];
    expect(lengths.slice(0, 3)).toEqual([FIREBALL_VISUAL.MAX_EMBERS * 3, FIREBALL_VISUAL.MAX_EMBERS, FIREBALL_VISUAL.MAX_EMBERS]);
    expect(lengths[3]).toBe(FIREBALL_VISUAL.TRAIL_CAPACITY * 2 * 3);

    const order = [0, 1, 2, 3, 4, 3, 2, 1, 0];
    let now = 0;
    for (const tierIndex of order) {
      const tier = QUALITY_TIERS[tierIndex];
      if (!tier) throw new Error("missing tier");
      ctx.qualityTier = tier.name;
      effectQuality.emberCount = tier.emberCount;
      effectQuality.auraRibbons = tier.auraRibbons;
      effectQuality.noiseOctaves = tier.noiseOctaves;

      const summoned = fb({ state: "summoned", sequenceKind: "manual", enteredAt: now });
      for (const end = now + 600; now < end; now += 16) visual.update(input(summoned, now), 16, ctx);
      const snap = visual.snapshot();
      expect(snap.activeEmberSlots).toBe(tier.emberCount);
      expect(emberGeometry.drawRange.count).toBe(tier.emberCount);
      expect(snap.aliveEmbers).toBeGreaterThan(0);
      expect(snap.aliveEmbers).toBeLessThanOrEqual(tier.emberCount);

      const released = fb({ state: "released", sequenceKind: "manual", enteredAt: now });
      for (const end = now + 420; now < end; now += 16) visual.update(input(released, now), 16, ctx);
      const samples = activeTrailSamples(effectQuality, FIREBALL_VISUAL.TRAIL_CAPACITY);
      expect(snap.trailSamples).toBe(samples);
      expect(trailGeometry.drawRange.count).toBe((samples - 1) * 6);

      const idle = fb({ state: "idle", enteredAt: now });
      // Long enough for the slowest ember (EMBER_LIFE_MAX_MS) to die.
      for (const end = now + 1200; now < end; now += 16) visual.update(input(idle, now), 16, ctx);
      expect(snap.phase).toBe("hidden");

      expect(visual.objects()).toBe(objects);
      expect(objects.embers.geometry).toBe(emberGeometry);
      expect(objects.trail.geometry).toBe(trailGeometry);
      expect(objects.core.geometry).toBe(coreGeometry);
      [objects.core.material, objects.embers.material, objects.trail.material].forEach((material, i) => {
        expect(material).toBe(materials[i]);
      });
      const nowTracked = [
        ...["position", "aAlpha", "aSize"].map((name) => emberGeometry.getAttribute(name)),
        ...["position", "aAlpha", "aSide"].map((name) => trailGeometry.getAttribute(name)),
        trailGeometry.index,
      ];
      nowTracked.forEach((attribute, i) => {
        expect(attribute).toBe(tracked[i]);
        expect(attribute?.array).toBe(arrays[i]);
        expect(attribute?.array.length).toBe(lengths[i]);
      });
      expect(ctx.scene.children).toHaveLength(children.length);
      children.forEach((child, i) => expect(ctx.scene.children[i]).toBe(child));
    }
    // The trail shortens on lower tiers but keeps a recognisable minimum.
    expect(activeTrailSamples(QUALITY_TIERS[4], FIREBALL_VISUAL.TRAIL_CAPACITY)).toBeLessThan(FIREBALL_VISUAL.TRAIL_CAPACITY);
  });

  it("disposes idempotently and can be initialized again", () => {
    const visual = createFireballVisual();
    const ctx = makeContext();
    visual.init(ctx);
    visual.recreate(ctx);
    visual.dispose();
    visual.dispose();
    expect(visual.objects()).toBeNull();
    expect(ctx.scene.children).toHaveLength(0);
    visual.update(input(fb({ state: "summoned", sequenceKind: "manual" }), 16), 16, ctx);
    const next = makeContext();
    visual.init(next);
    expect(next.scene.children).toHaveLength(3);
    visual.update(input(fb({ state: "summoned", sequenceKind: "manual" }), 16, [], "spell", true), 16, next);
    expect(visual.snapshot().phase).toBe("summoned");
  });

  it("slows shader time, swirl and ember drift under Reduced_Motion (14.6)", () => {
    // Same seed and inputs; only the Reduced_Motion flag differs.
    const run = (reducedMotion: boolean) => {
      const visual = createFireballVisual(0x5eed);
      const ctx = makeContext();
      visual.init(ctx);
      const summoned = fb({ state: "summoned", sequenceKind: "manual", enteredAt: 0 });
      for (let t = 16; t <= 800; t += 16) visual.update(input(summoned, t, [], "spell", reducedMotion), 16, ctx);
      const objects = visual.objects();
      if (!objects) throw new Error("not initialized");
      const uniforms = (objects.core.material as ShaderMaterial).uniforms;
      const position = objects.embers.geometry.getAttribute("position");
      const alpha = objects.embers.geometry.getAttribute("aAlpha");
      const { x: cx, y: cy } = objects.core.position;
      let drift = 0;
      let alive = 0;
      for (let i = 0; i < position.count; i++) {
        if (alpha.getX(i) <= 0) continue;
        drift += Math.hypot(position.getX(i) - cx, position.getY(i) - cy);
        alive += 1;
      }
      return {
        time: uniforms["uTime"]?.value as number,
        swirl: uniforms["uSwirl"]?.value as number,
        meanDrift: alive > 0 ? drift / alive : 0,
        alive,
      };
    };
    const full = run(false);
    const reduced = run(true);
    expect(reduced.time).toBeCloseTo(full.time * FIREBALL_VISUAL.REDUCED_MOTION_TIME_SCALE, 6);
    expect(reduced.swirl).toBeCloseTo(full.swirl * FIREBALL_VISUAL.REDUCED_MOTION_TIME_SCALE, 6);
    expect(full.alive).toBeGreaterThan(0);
    expect(reduced.alive).toBeGreaterThan(0);
    expect(reduced.meanDrift).toBeLessThan(full.meanDrift);
  });
});
