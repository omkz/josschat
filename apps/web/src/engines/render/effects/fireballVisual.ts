/**
 * Fireball Effect visual (design: Fireball rendering; Requirements 9.3-9.6,
 * 9.10, 9.12, 9.18-9.21, 19.2, 19.6, 19.7, 19.8).
 *
 * Three reused objects, all created in `init`:
 * - Flame core: a camera-facing quad with the procedural flame shader. Size
 *   and intensity follow the charge curve in `fireballMotion`.
 * - Embers: one `Points` buffer preallocated for `FIREBALL_VISUAL.MAX_EMBERS`.
 *   Dead slots respawn at the core; the Quality_Tier changes only how many
 *   slots are simulated and drawn (`setDrawRange`), never the buffer size.
 *   While charging, part of the embers converge inward to show accumulation.
 * - Trail: a ribbon whose vertices are rewritten each tick from a ring
 *   buffer of projectile positions during `released`.
 *
 * Anchor: Locked_Hand palm (Landmark_Anchor) or `FIREBALL.FALLBACK_ANCHOR`,
 * moved through the shared Anchor_Transition. On release, the anchor target
 * is frozen and the projectile flies from the (still transitioning) anchor
 * toward the upper-centre target, so a mid-sequence manual release never
 * jumps (Requirements 9.20, 9.21).
 *
 * Cancel or hand loss fades the core out in place (9.10). If the Spell stops
 * being the Active_Effect, everything is hidden and cleared at once (9.12).
 * `update` allocates nothing.
 */
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  Mesh,
  PlaneGeometry,
  Points,
  ShaderMaterial,
  type IUniform,
} from "three";
import { FIREBALL, fireballChargeProgress, type FireballContext, type FireballState } from "../../effects/fireball";
import { createAnchorTransitionState, resetAnchor, stepAnchor, type AnchorSource } from "../anchorTransition";
import { compositeToScene, normalizedToComposite, type MutablePoint2 } from "../coordinates";
import type { EffectVisual, EffectVisualContext, RenderInput } from "../effectVisual";
import {
  FIREBALL_VISUAL,
  activeEmberCount,
  activeTrailSamples,
  approachOpacity,
  createTrailRing,
  fireballCoreRadiusPx,
  fireballCoreVisible,
  fireballFlightOpacity,
  fireballFlightPosition,
  fireballFlightProgress,
  fireballFlightScale,
  fireballIntensity,
  fireballVisualEnabled,
  selectFireballAnchor,
  trailClear,
  trailPush,
  trailSlot,
  type MutableAnchorTarget,
} from "./fireballMotion";
import {
  FIREBALL_CORE_FRAGMENT_SHADER,
  FIREBALL_CORE_VERTEX_SHADER,
  FIREBALL_EMBER_FRAGMENT_SHADER,
  FIREBALL_EMBER_VERTEX_SHADER,
  FIREBALL_MAX_NOISE_OCTAVES,
  FIREBALL_TRAIL_FRAGMENT_SHADER,
  FIREBALL_TRAIL_VERTEX_SHADER,
} from "./fireballShader";

/** Scene and look constants. Warm palette; PROVISIONAL values need real-device review. */
export const FIREBALL_RENDER = Object.freeze({
  ID: "fireball",
  /** Above Ghost (10-15), below Shield (30): trail, then embers, then core. */
  RENDER_ORDER: Object.freeze({ TRAIL: 20, EMBERS: 21, CORE: 22 }),
  Z: 0,
  /** Quad half-size relative to the core radius, leaving room for flame tongues. */
  QUAD_SCALE: 2.4,
  /** Flame body radius inside the quad (`uSize`) at summon and full charge. */
  BODY_SIZE_MIN: 0.42,
  BODY_SIZE_MAX: 0.52,
  /** Swirl angular speed (rad/s) at summon and at full charge. */
  SWIRL_SPEED_MIN: 0.4,
  SWIRL_SPEED_MAX: 2.2,
  HOT_COLOR: 0xfff3d6,
  MID_COLOR: 0xff8a2b,
  EDGE_COLOR: 0xb3200e,
  /** Ember lifetime range (ms), drift speed range (px/s at a 480 px short side), size range (px). */
  EMBER_LIFE_MIN_MS: 450,
  EMBER_LIFE_MAX_MS: 1000,
  EMBER_SPEED_MIN: 40,
  EMBER_SPEED_MAX: 120,
  EMBER_SIZE_MIN: 2,
  EMBER_SIZE_MAX: 6,
  /** Fraction of embers that converge inward while charging. */
  EMBER_CONVERGE_FRACTION: 0.5,
  /** Lateral turbulence acceleration (px/s^2 at 480 px); off under Reduced_Motion (14.6). */
  EMBER_TURBULENCE: 90,
  /** Trail half-width at the head, relative to the projectile radius. */
  TRAIL_WIDTH: 0.7,
  /** Shader time wraps to keep float precision. */
  TIME_WRAP_S: 1000,
  /** Reference short side for pixel-based speeds. */
  REFERENCE_MIN_DIMENSION_PX: 480,
});

interface CoreUniforms {
  [uniform: string]: IUniform;
  uTime: IUniform<number>;
  uSize: IUniform<number>;
  uIntensity: IUniform<number>;
  uSwirl: IUniform<number>;
  uOpacity: IUniform<number>;
  uOctaves: IUniform<number>;
  uHotColor: IUniform<Color>;
  uMidColor: IUniform<Color>;
  uEdgeColor: IUniform<Color>;
}

interface GlowUniforms {
  [uniform: string]: IUniform;
  uHotColor: IUniform<Color>;
  uEdgeColor: IUniform<Color>;
}

export type FireballVisualPhase = "hidden" | "summoned" | "charging" | "released" | "fading";

/** Read-only view of the visual's CPU state, for tests and diagnostics. */
export interface FireballVisualSnapshot {
  readonly phase: FireballVisualPhase;
  readonly opacity: number;
  readonly anchorSource: AnchorSource | null;
  /** Anchor in composite pixels (y down). */
  readonly anchorX: number;
  readonly anchorY: number;
  /** Projectile / core centre in composite pixels (y down). */
  readonly coreX: number;
  readonly coreY: number;
  readonly coreRadiusPx: number;
  readonly intensity: number;
  readonly aliveEmbers: number;
  readonly activeEmberSlots: number;
  readonly trailSamples: number;
}

export interface FireballVisual extends EffectVisual {
  /** Current CPU-side state. Returns the same object each call; read fields, do not keep it. */
  snapshot(): FireballVisualSnapshot;
  /** Scene objects, or null before `init` / after `dispose`. */
  objects(): { readonly core: Mesh; readonly embers: Points; readonly trail: Mesh } | null;
}

function clampOctaves(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(FIREBALL_MAX_NOISE_OCTAVES, Math.max(1, Math.round(value)));
}

/** Small deterministic PRNG (mulberry32) so ember motion needs no allocation and tests are repeatable. */
export function nextRandom(seed: { s: number }): number {
  seed.s = (seed.s + 0x6d2b79f5) | 0;
  let t = seed.s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function buildTrailIndex(capacity: number): Uint16Array {
  const index = new Uint16Array(Math.max(0, capacity - 1) * 6);
  for (let i = 0; i < capacity - 1; i++) {
    const a = i * 2;
    index.set([a, a + 1, a + 2, a + 1, a + 3, a + 2], i * 6);
  }
  return index;
}

export function createFireballVisual(seed = 0x5eed): FireballVisual {
  const MAX_EMBERS = FIREBALL_VISUAL.MAX_EMBERS;
  const TRAIL_CAP = FIREBALL_VISUAL.TRAIL_CAPACITY;

  // CPU-side buffers, allocated once for the visual's lifetime.
  const emberPos = new Float32Array(MAX_EMBERS * 3);
  const emberAlpha = new Float32Array(MAX_EMBERS);
  const emberSize = new Float32Array(MAX_EMBERS);
  const emberVel = new Float32Array(MAX_EMBERS * 2);
  const emberAge = new Float32Array(MAX_EMBERS);
  const emberLife = new Float32Array(MAX_EMBERS);
  const emberBaseSize = new Float32Array(MAX_EMBERS);
  const emberPhase = new Float32Array(MAX_EMBERS);
  const trailX = new Float32Array(TRAIL_CAP);
  const trailY = new Float32Array(TRAIL_CAP);
  const trailPos = new Float32Array(TRAIL_CAP * 2 * 3);
  const trailAlpha = new Float32Array(TRAIL_CAP * 2);
  const trailSide = new Float32Array(TRAIL_CAP * 2);
  for (let i = 0; i < TRAIL_CAP; i++) {
    trailSide[i * 2] = -1;
    trailSide[i * 2 + 1] = 1;
  }
  const trailIndex = buildTrailIndex(TRAIL_CAP);
  const ring = createTrailRing();
  const rng = { s: seed | 0 };

  let coreGeometry: PlaneGeometry | null = null;
  let coreMaterial: ShaderMaterial | null = null;
  let core: Mesh | null = null;
  let coreUniforms: CoreUniforms | null = null;
  let emberGeometry: BufferGeometry | null = null;
  let emberMaterial: ShaderMaterial | null = null;
  let embers: Points | null = null;
  let trailGeometry: BufferGeometry | null = null;
  let trailMaterial: ShaderMaterial | null = null;
  let trail: Mesh | null = null;
  let objectsView: { core: Mesh; embers: Points; trail: Mesh } | null = null;

  const anchor = createAnchorTransitionState();
  const target: MutableAnchorTarget = { x: 0, y: 0, source: "fallback" };
  /** Anchor target frozen at release, in composite pixels. */
  const flightOrigin: MutablePoint2 = { x: 0, y: 0 };
  let flightOriginSource: AnchorSource = "fallback";
  const flightTarget: MutablePoint2 = { x: 0, y: 0 };
  const corePoint: MutablePoint2 = { x: 0, y: 0 };
  const scratch: MutablePoint2 = { x: 0, y: 0 };

  let anchorWidth = 0;
  let anchorHeight = 0;
  let baseOpacity = 0;
  let trailOpacity = 0;
  let timeS = 0;
  let swirl = 0;
  let chargeProgress = 0;
  let spawnCarry = 0;
  let aliveEmbers = 0;
  let lastState: FireballState = "idle";
  let lastEnteredAt = Number.NaN;
  let releaseRadiusPx = 0;
  /** Flight fade and radius of the last drawn tick, held while fading out after the flight. */
  let flightFade = 1;
  let lastRadiusPx = 0;

  const state = {
    phase: "hidden" as FireballVisualPhase,
    opacity: 0,
    anchorSource: null as AnchorSource | null,
    anchorX: 0,
    anchorY: 0,
    coreX: 0,
    coreY: 0,
    coreRadiusPx: 0,
    intensity: 0,
    aliveEmbers: 0,
    activeEmberSlots: 0,
    trailSamples: 0,
  };

  function killEmbers(): void {
    emberAge.fill(0);
    emberLife.fill(0);
    emberAlpha.fill(0);
    aliveEmbers = 0;
    spawnCarry = 0;
    if (emberGeometry) (emberGeometry.getAttribute("aAlpha") as BufferAttribute).needsUpdate = true;
  }

  /** Clears every visual immediately (Requirement 9.12) and forgets the sequence. */
  function clearAll(): void {
    baseOpacity = 0;
    trailOpacity = 0;
    chargeProgress = 0;
    releaseRadiusPx = 0;
    flightFade = 1;
    lastRadiusPx = 0;
    lastState = "idle";
    lastEnteredAt = Number.NaN;
    resetAnchor(anchor);
    trailClear(ring);
    killEmbers();
    if (core) core.visible = false;
    if (embers) embers.visible = false;
    if (trail) trail.visible = false;
    state.phase = "hidden";
    state.opacity = 0;
    state.anchorSource = null;
    state.coreRadiusPx = 0;
    state.intensity = 0;
    state.aliveEmbers = 0;
    state.trailSamples = 0;
  }

  function spawnEmber(i: number, cx: number, cy: number, radius: number, speedScale: number, converge: boolean): void {
    const angle = nextRandom(rng) * Math.PI * 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const life =
      FIREBALL_RENDER.EMBER_LIFE_MIN_MS + (FIREBALL_RENDER.EMBER_LIFE_MAX_MS - FIREBALL_RENDER.EMBER_LIFE_MIN_MS) * nextRandom(rng);
    const speed =
      (FIREBALL_RENDER.EMBER_SPEED_MIN + (FIREBALL_RENDER.EMBER_SPEED_MAX - FIREBALL_RENDER.EMBER_SPEED_MIN) * nextRandom(rng)) *
      speedScale;
    if (converge) {
      // Start on a ring around the core and travel inward, arriving as the ember dies.
      const startR = radius * (1.8 + 0.8 * nextRandom(rng));
      emberPos[i * 3] = cx + cos * startR;
      emberPos[i * 3 + 1] = cy + sin * startR;
      const inward = (startR * 0.85) / (life / 1000);
      emberVel[i * 2] = -cos * inward;
      emberVel[i * 2 + 1] = -sin * inward;
    } else {
      // Spawn inside the core and drift upward (scene y is up) with a lateral spread.
      const r = radius * 0.6 * Math.sqrt(nextRandom(rng));
      emberPos[i * 3] = cx + cos * r;
      emberPos[i * 3 + 1] = cy + sin * r;
      emberVel[i * 2] = (nextRandom(rng) - 0.5) * speed * 0.7;
      emberVel[i * 2 + 1] = speed;
    }
    emberPos[i * 3 + 2] = FIREBALL_RENDER.Z;
    emberAge[i] = 0;
    emberLife[i] = life;
    emberBaseSize[i] =
      FIREBALL_RENDER.EMBER_SIZE_MIN + (FIREBALL_RENDER.EMBER_SIZE_MAX - FIREBALL_RENDER.EMBER_SIZE_MIN) * nextRandom(rng);
    emberPhase[i] = nextRandom(rng) * Math.PI * 2;
  }

  function stepEmbers(
    deltaMs: number,
    activeSlots: number,
    emitting: boolean,
    cx: number,
    cy: number,
    radius: number,
    sizeScale: number,
    reducedMotion: boolean,
    charging: boolean,
  ): void {
    const dt = deltaMs / 1000;
    const motionScale = reducedMotion ? FIREBALL_VISUAL.REDUCED_MOTION_EMBER_SPEED_SCALE : 1;
    const turbulence = reducedMotion ? 0 : FIREBALL_RENDER.EMBER_TURBULENCE * sizeScale;
    const meanLife = (FIREBALL_RENDER.EMBER_LIFE_MIN_MS + FIREBALL_RENDER.EMBER_LIFE_MAX_MS) / 2;
    // Steady-state spawn rate keeps about `activeSlots` embers alive.
    spawnCarry = emitting ? spawnCarry + (activeSlots * deltaMs) / meanLife : 0;
    let alive = 0;
    for (let i = 0; i < MAX_EMBERS; i++) {
      if (i >= activeSlots) {
        // Inactive slot for the current tier: dead and invisible, outside the draw range.
        emberLife[i] = 0;
        emberAlpha[i] = 0;
        continue;
      }
      let dead = !((emberLife[i] ?? 0) > 0) || (emberAge[i] ?? 0) >= (emberLife[i] ?? 0);
      if (dead && emitting && spawnCarry >= 1) {
        spawnCarry -= 1;
        const converge = charging && nextRandom(rng) < FIREBALL_RENDER.EMBER_CONVERGE_FRACTION;
        spawnEmber(i, cx, cy, radius, sizeScale * (converge ? 1 : motionScale), converge);
        dead = false;
      }
      if (dead) {
        emberLife[i] = 0;
        emberAlpha[i] = 0;
        continue;
      }
      const age = (emberAge[i] ?? 0) + deltaMs;
      const life = emberLife[i] ?? 0;
      emberAge[i] = age;
      let vx = emberVel[i * 2] ?? 0;
      const vy = emberVel[i * 2 + 1] ?? 0;
      if (turbulence > 0) {
        vx += Math.sin((emberPhase[i] ?? 0) + age * 0.006) * turbulence * dt;
        emberVel[i * 2] = vx;
      }
      emberPos[i * 3] = (emberPos[i * 3] ?? 0) + vx * dt;
      emberPos[i * 3 + 1] = (emberPos[i * 3 + 1] ?? 0) + vy * dt;
      const lifeLeft = life > 0 ? 1 - age / life : 0;
      if (lifeLeft <= 0) {
        emberLife[i] = 0;
        emberAlpha[i] = 0;
        continue;
      }
      // Quick fade-in over the first 15% of life, linear fade-out after.
      const fadeIn = Math.min(1, (1 - lifeLeft) / 0.15);
      emberAlpha[i] = lifeLeft * fadeIn;
      emberSize[i] = (emberBaseSize[i] ?? 0) * sizeScale * (0.6 + 0.4 * lifeLeft);
      alive += 1;
    }
    if (spawnCarry > activeSlots) spawnCarry = activeSlots;
    aliveEmbers = alive;
  }

  function writeTrail(samples: number, headRadius: number, opacity: number): number {
    const n = Math.min(samples, ring.count);
    for (let age = 0; age < n; age++) {
      const slot = trailSlot(ring, age, TRAIL_CAP);
      const newer = trailSlot(ring, age > 0 ? age - 1 : age, TRAIL_CAP);
      const older = trailSlot(ring, age < n - 1 ? age + 1 : age, TRAIL_CAP);
      const sx = trailX[slot] ?? 0;
      const sy = trailY[slot] ?? 0;
      let dx = (trailX[newer] ?? 0) - (trailX[older] ?? 0);
      let dy = (trailY[newer] ?? 0) - (trailY[older] ?? 0);
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) {
        dx /= len;
        dy /= len;
      } else {
        dx = 0;
        dy = 1;
      }
      const fall = 1 - age / Math.max(1, n);
      const half = headRadius * FIREBALL_RENDER.TRAIL_WIDTH * fall;
      // Normal is (-dy, dx).
      const v = age * 2;
      trailPos[v * 3] = sx - dy * half;
      trailPos[v * 3 + 1] = sy + dx * half;
      trailPos[v * 3 + 2] = FIREBALL_RENDER.Z;
      trailPos[(v + 1) * 3] = sx + dy * half;
      trailPos[(v + 1) * 3 + 1] = sy - dx * half;
      trailPos[(v + 1) * 3 + 2] = FIREBALL_RENDER.Z;
      const a = fall * fall * opacity;
      trailAlpha[v] = a;
      trailAlpha[v + 1] = a;
    }
    return n;
  }

  return {
    id: FIREBALL_RENDER.ID,

    init(context: EffectVisualContext) {
      if (core) return;
      const effectQuality = context.effectQuality;
      coreGeometry = new PlaneGeometry(2, 2);
      coreUniforms = {
        uTime: { value: timeS },
        uSize: { value: FIREBALL_RENDER.BODY_SIZE_MIN },
        uIntensity: { value: FIREBALL_VISUAL.BASE_INTENSITY },
        uSwirl: { value: 0 },
        uOpacity: { value: 0 },
        uOctaves: { value: clampOctaves(effectQuality.noiseOctaves) },
        uHotColor: { value: new Color(FIREBALL_RENDER.HOT_COLOR) },
        uMidColor: { value: new Color(FIREBALL_RENDER.MID_COLOR) },
        uEdgeColor: { value: new Color(FIREBALL_RENDER.EDGE_COLOR) },
      };
      coreMaterial = new ShaderMaterial({
        name: "FireballCore",
        uniforms: coreUniforms,
        vertexShader: FIREBALL_CORE_VERTEX_SHADER,
        fragmentShader: FIREBALL_CORE_FRAGMENT_SHADER,
        transparent: true,
        blending: AdditiveBlending,
        depthTest: false,
        depthWrite: false,
      });
      core = new Mesh(coreGeometry, coreMaterial);
      core.name = "FireballCore";
      core.renderOrder = FIREBALL_RENDER.RENDER_ORDER.CORE;
      core.frustumCulled = false;
      core.visible = false;

      const glowUniforms = (): GlowUniforms => ({
        uHotColor: { value: new Color(FIREBALL_RENDER.HOT_COLOR) },
        uEdgeColor: { value: new Color(FIREBALL_RENDER.MID_COLOR) },
      });

      emberGeometry = new BufferGeometry();
      emberGeometry.setAttribute("position", new BufferAttribute(emberPos, 3));
      emberGeometry.setAttribute("aAlpha", new BufferAttribute(emberAlpha, 1));
      emberGeometry.setAttribute("aSize", new BufferAttribute(emberSize, 1));
      emberGeometry.setDrawRange(0, 0);
      emberMaterial = new ShaderMaterial({
        name: "FireballEmbers",
        uniforms: glowUniforms(),
        vertexShader: FIREBALL_EMBER_VERTEX_SHADER,
        fragmentShader: FIREBALL_EMBER_FRAGMENT_SHADER,
        transparent: true,
        blending: AdditiveBlending,
        depthTest: false,
        depthWrite: false,
      });
      embers = new Points(emberGeometry, emberMaterial);
      embers.name = "FireballEmbers";
      embers.renderOrder = FIREBALL_RENDER.RENDER_ORDER.EMBERS;
      embers.frustumCulled = false;
      embers.visible = false;

      trailGeometry = new BufferGeometry();
      trailGeometry.setAttribute("position", new BufferAttribute(trailPos, 3));
      trailGeometry.setAttribute("aAlpha", new BufferAttribute(trailAlpha, 1));
      trailGeometry.setAttribute("aSide", new BufferAttribute(trailSide, 1));
      trailGeometry.setIndex(new BufferAttribute(trailIndex, 1));
      trailGeometry.setDrawRange(0, 0);
      trailMaterial = new ShaderMaterial({
        name: "FireballTrail",
        uniforms: glowUniforms(),
        vertexShader: FIREBALL_TRAIL_VERTEX_SHADER,
        fragmentShader: FIREBALL_TRAIL_FRAGMENT_SHADER,
        transparent: true,
        blending: AdditiveBlending,
        depthTest: false,
        depthWrite: false,
      });
      trail = new Mesh(trailGeometry, trailMaterial);
      trail.name = "FireballTrail";
      trail.renderOrder = FIREBALL_RENDER.RENDER_ORDER.TRAIL;
      trail.frustumCulled = false;
      trail.visible = false;

      objectsView = { core, embers, trail };
      context.scene.add(trail, embers, core);
      clearAll();
    },

    update(input: RenderInput, deltaMs: number, context: EffectVisualContext) {
      if (!core || !embers || !trail || !coreUniforms || !emberGeometry || !trailGeometry) return;
      const fireball: FireballContext | null = input.fireball;
      if (!fireballVisualEnabled(input.activeEffect, fireball)) {
        if (state.phase !== "hidden" || aliveEmbers > 0) clearAll();
        return;
      }
      const dt = Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
      const size = context.compositeSize;
      const minDim = Math.min(size.width, size.height);
      const sizeScale = minDim / FIREBALL_RENDER.REFERENCE_MIN_DIMENSION_PX;

      if (anchor.initialized && anchorWidth > 0 && anchorHeight > 0 && (size.width !== anchorWidth || size.height !== anchorHeight)) {
        // Render_Scale changed: keep normalized positions, drop scene-space history.
        const sx = size.width / anchorWidth;
        const sy = size.height / anchorHeight;
        anchor.x *= sx;
        anchor.y *= sy;
        flightOrigin.x *= sx;
        flightOrigin.y *= sy;
        trailClear(ring);
        killEmbers();
      }
      anchorWidth = size.width;
      anchorHeight = size.height;

      const fbState = fireball.state;
      const newEntry = fbState !== lastState || fireball.enteredAt !== lastEnteredAt;
      const coreOn = fireballCoreVisible(fbState);

      if (coreOn && newEntry && fbState === "summoned") {
        chargeProgress = 0;
        flightFade = 1;
        if (baseOpacity <= 0) {
          // A new sequence with nothing on screen: snap the anchor and start clean.
          resetAnchor(anchor);
          trailClear(ring);
        }
      }
      if (fbState === "charging") chargeProgress = fireballChargeProgress(fireball, input.nowMs);

      const diagonal = Math.hypot(size.width, size.height);
      let flightT = 0;
      if (fbState === "released") {
        if (newEntry) {
          // Freeze the anchor target at release; the anchor still finishes any transition.
          selectFireballAnchor(fireball, input.hands, target);
          normalizedToComposite(target.x, target.y, size, flightOrigin);
          flightOriginSource = target.source;
          if (!anchor.initialized) {
            anchor.x = flightOrigin.x;
            anchor.y = flightOrigin.y;
          }
          releaseRadiusPx = fireballCoreRadiusPx(chargeProgress, minDim);
          trailClear(ring);
        }
        stepAnchor(anchor, flightOrigin.x, flightOrigin.y, flightOriginSource, dt, FIREBALL.ANCHOR_TRANSITION_MS, diagonal);
        flightT = fireballFlightProgress(fireball, input.nowMs);
        normalizedToComposite(FIREBALL_VISUAL.FLIGHT_TARGET.x, FIREBALL_VISUAL.FLIGHT_TARGET.y, size, flightTarget);
        fireballFlightPosition(flightT, anchor.x, anchor.y, flightTarget.x, flightTarget.y, corePoint);
      } else if (coreOn) {
        selectFireballAnchor(fireball, input.hands, target);
        normalizedToComposite(target.x, target.y, size, scratch);
        stepAnchor(anchor, scratch.x, scratch.y, target.source, dt, FIREBALL.ANCHOR_TRANSITION_MS, diagonal);
        corePoint.x = anchor.x;
        corePoint.y = anchor.y;
      }
      // Otherwise (cancelled, cooldown): the core fades out where it last was.
      lastState = fbState;
      lastEnteredAt = fireball.enteredAt;

      const fadeMs = coreOn ? FIREBALL_VISUAL.FADE_IN_MS : FIREBALL_VISUAL.FADE_OUT_MS;
      baseOpacity = approachOpacity(baseOpacity, coreOn ? 1 : 0, dt, fadeMs);
      trailOpacity = approachOpacity(trailOpacity, fbState === "released" ? 1 : 0, dt, FIREBALL_VISUAL.FADE_OUT_MS);
      const released = fbState === "released";
      if (released) flightFade = fireballFlightOpacity(flightT);
      const opacity = baseOpacity * flightFade;

      let radius = lastRadiusPx;
      if (released) radius = releaseRadiusPx * fireballFlightScale(flightT);
      else if (coreOn) radius = fireballCoreRadiusPx(chargeProgress, minDim);
      lastRadiusPx = radius;
      const intensity = fireballIntensity(chargeProgress);

      // Shader time and swirl; Reduced_Motion slows both (14.6, 19.7).
      const timeScale = input.reducedMotion ? FIREBALL_VISUAL.REDUCED_MOTION_TIME_SCALE : 1;
      timeS = (timeS + (dt / 1000) * timeScale) % FIREBALL_RENDER.TIME_WRAP_S;
      const swirlSpeed =
        FIREBALL_RENDER.SWIRL_SPEED_MIN + (FIREBALL_RENDER.SWIRL_SPEED_MAX - FIREBALL_RENDER.SWIRL_SPEED_MIN) * chargeProgress;
      swirl = (swirl + (dt / 1000) * swirlSpeed * timeScale) % (Math.PI * 2);

      compositeToScene(corePoint.x, corePoint.y, size, scratch);
      const sceneX = scratch.x;
      const sceneY = scratch.y;
      core.position.set(sceneX, sceneY, FIREBALL_RENDER.Z);
      core.scale.setScalar(Math.max(1e-3, radius * FIREBALL_RENDER.QUAD_SCALE));
      core.visible = opacity > 0;
      coreUniforms.uTime.value = timeS;
      coreUniforms.uSize.value =
        FIREBALL_RENDER.BODY_SIZE_MIN + (FIREBALL_RENDER.BODY_SIZE_MAX - FIREBALL_RENDER.BODY_SIZE_MIN) * chargeProgress;
      coreUniforms.uIntensity.value = intensity;
      coreUniforms.uSwirl.value = swirl;
      coreUniforms.uOpacity.value = opacity;
      coreUniforms.uOctaves.value = clampOctaves(context.effectQuality.noiseOctaves);

      // Embers.
      const activeSlots = activeEmberCount(context.effectQuality, MAX_EMBERS);
      const emitting = coreOn && opacity > 0.05;
      stepEmbers(dt, activeSlots, emitting, sceneX, sceneY, radius, sizeScale, input.reducedMotion, fbState === "charging");
      emberGeometry.setDrawRange(0, activeSlots);
      (emberGeometry.getAttribute("position") as BufferAttribute).needsUpdate = true;
      (emberGeometry.getAttribute("aAlpha") as BufferAttribute).needsUpdate = true;
      (emberGeometry.getAttribute("aSize") as BufferAttribute).needsUpdate = true;
      embers.visible = aliveEmbers > 0;

      // Trail: sample the projectile during flight, then fade it out.
      if (released) {
        const slot = trailPush(ring, TRAIL_CAP);
        trailX[slot] = sceneX;
        trailY[slot] = sceneY;
      }
      const trailN = trailOpacity > 0 ? writeTrail(activeTrailSamples(context.effectQuality, TRAIL_CAP), releaseRadiusPx, trailOpacity) : 0;
      trailGeometry.setDrawRange(0, Math.max(0, trailN - 1) * 6);
      if (trailN > 1) {
        (trailGeometry.getAttribute("position") as BufferAttribute).needsUpdate = true;
        (trailGeometry.getAttribute("aAlpha") as BufferAttribute).needsUpdate = true;
      }
      trail.visible = trailN > 1;
      if (trailOpacity <= 0 && !released) trailClear(ring);

      const anyVisible = core.visible || embers.visible || trail.visible;
      state.phase = coreOn ? (fbState as FireballVisualPhase) : anyVisible ? "fading" : "hidden";
      state.opacity = opacity;
      state.anchorSource = anchor.initialized ? anchor.source : null;
      state.anchorX = anchor.x;
      state.anchorY = anchor.y;
      state.coreX = corePoint.x;
      state.coreY = corePoint.y;
      state.coreRadiusPx = radius;
      state.intensity = intensity;
      state.aliveEmbers = aliveEmbers;
      state.activeEmberSlots = activeSlots;
      state.trailSamples = trailN;
      if (!anyVisible && !coreOn) {
        // Fully faded: forget the anchor so the next summon snaps to its own target.
        resetAnchor(anchor);
        state.anchorSource = null;
      }
    },

    recreate() {
      // The renderer re-uploads geometry and recompiles materials from the
      // CPU-side data on the next draw; buffers and uniforms keep their values.
      if (coreMaterial) coreMaterial.needsUpdate = true;
      if (emberMaterial) emberMaterial.needsUpdate = true;
      if (trailMaterial) trailMaterial.needsUpdate = true;
      for (const geometry of [emberGeometry, trailGeometry]) {
        if (!geometry) continue;
        for (const name of Object.keys(geometry.attributes)) {
          (geometry.getAttribute(name) as BufferAttribute).needsUpdate = true;
        }
      }
    },

    dispose() {
      core?.removeFromParent();
      embers?.removeFromParent();
      trail?.removeFromParent();
      coreGeometry?.dispose();
      coreMaterial?.dispose();
      emberGeometry?.dispose();
      emberMaterial?.dispose();
      trailGeometry?.dispose();
      trailMaterial?.dispose();
      coreGeometry = null;
      coreMaterial = null;
      core = null;
      coreUniforms = null;
      emberGeometry = null;
      emberMaterial = null;
      embers = null;
      trailGeometry = null;
      trailMaterial = null;
      trail = null;
      objectsView = null;
      timeS = 0;
      swirl = 0;
      anchorWidth = 0;
      anchorHeight = 0;
      clearAll();
    },

    snapshot() {
      return state;
    },

    objects() {
      return objectsView;
    },
  };
}
