/**
 * Pure CPU logic for the Fireball visual (Requirements 9.3, 9.4, 9.5, 9.18-9.21,
 * 19.2, 19.6). No Three.js, no DOM, no allocation in per-tick functions: every
 * function either returns a number or writes into a caller-owned `out`.
 *
 * Normalized space here is the unmirrored landmark space (`[0,1]`, y down).
 */
import { FIREBALL, type FireballContext, type FireballState } from "../../effects/fireball";
import type { AnchorSource } from "../anchorTransition";
import type { EffectQuality } from "../renderEngine";
import type { RenderEffectId, RenderHand, RenderLandmark } from "../effectVisual";

/** Named visual constants. PROVISIONAL values need real-device review (Requirement 18). */
export const FIREBALL_VISUAL = Object.freeze({
  /** Preallocated ember slots, sized for the `high` tier (design: GPU resource ownership). */
  MAX_EMBERS: 128,
  /** Preallocated projectile-trail samples. */
  TRAIL_CAPACITY: 24,
  /** Fewest trail samples kept at the lowest tier, so the trail stays recognisable (19.6). */
  MIN_TRAIL_SAMPLES: 8,
  /** Core radius at summon, as a fraction of the shorter composite side. PROVISIONAL */
  BASE_RADIUS_FRACTION: 0.05,
  /** Core radius multiplier at full charge (Requirement 9.4 "defined maximum"). PROVISIONAL */
  MAX_CHARGE_SCALE: 2.1,
  /** Shader intensity at summon and at full charge. PROVISIONAL */
  BASE_INTENSITY: 0.7,
  MAX_INTENSITY: 1.45,
  /** Upper-centre release target in normalized space (Requirement 9.5). PROVISIONAL */
  FLIGHT_TARGET: Object.freeze({ x: 0.5, y: 0.16 }),
  /** Fraction of the start-to-target height at which the arc's control point sits. PROVISIONAL */
  FLIGHT_ARC_LIFT: 0.75,
  /** Projectile radius at the end of the flight relative to its release radius. PROVISIONAL */
  FLIGHT_END_SCALE: 0.45,
  /** Last fraction of the flight over which the projectile fades out. PROVISIONAL */
  FLIGHT_FADE_FRACTION: 0.22,
  /** Opacity fade-in on summon. PROVISIONAL */
  FADE_IN_MS: 140,
  /** Opacity fade-out on cancel, hand loss or flight end (Requirement 9.10). PROVISIONAL */
  FADE_OUT_MS: 220,
  /** Under Reduced_Motion, shader time and ember drift run at this rate (Requirement 14.6). */
  REDUCED_MOTION_TIME_SCALE: 0.2,
  REDUCED_MOTION_EMBER_SPEED_SCALE: 0.35,
});

/** MediaPipe hand landmark indices used for the palm centre (same rule as hand identity). */
const WRIST = 0;
const MIDDLE_FINGER_MCP = 9;

export interface MutableAnchorTarget {
  x: number;
  y: number;
  source: AnchorSource;
}

export interface MutablePoint {
  x: number;
  y: number;
}

/** Palm centre (mean of wrist and middle-finger MCP) in normalized space, or false if unavailable. */
export function palmCentre(landmarks: readonly RenderLandmark[], out: MutablePoint): boolean {
  const wrist = landmarks[WRIST];
  const mcp = landmarks[MIDDLE_FINGER_MCP];
  if (!wrist || !mcp) return false;
  const x = (wrist.x + mcp.x) / 2;
  const y = (wrist.y + mcp.y) / 2;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  out.x = x;
  out.y = y;
  return true;
}

/**
 * Anchor target for the current tick, in normalized space:
 * - Gesture_Driven_Sequence and the Locked_Hand's palm is tracked:
 *   its palm centre, source `landmark` (Requirement 9.18).
 * - Manual_Sequence, no sequence, or the Locked_Hand's landmarks unavailable:
 *   `FIREBALL.FALLBACK_ANCHOR`, source `fallback` (Requirement 9.19).
 * Other visible hands never drive the anchor (Requirement 9.16).
 */
export function selectFireballAnchor(
  fireball: FireballContext,
  hands: readonly RenderHand[],
  out: MutableAnchorTarget,
): MutableAnchorTarget {
  if (fireball.sequenceKind === "gesture" && fireball.lockedHandId !== null) {
    for (const hand of hands) {
      if (hand.id === fireball.lockedHandId && palmCentre(hand.landmarks, out)) {
        out.source = "landmark";
        return out;
      }
    }
  }
  out.x = FIREBALL.FALLBACK_ANCHOR.x;
  out.y = FIREBALL.FALLBACK_ANCHOR.y;
  out.source = "fallback";
  return out;
}

function clamp01(value: number): number {
  if (!(value > 0)) return 0;
  return value > 1 ? 1 : value;
}

/** Ease-out so growth is quick at first and settles at the maximum. */
function easeOutCubic(t: number): number {
  const u = 1 - clamp01(t);
  return 1 - u * u * u;
}

function easeInOutSine(t: number): number {
  return 0.5 - 0.5 * Math.cos(Math.PI * clamp01(t));
}

/**
 * Core radius in pixels for a charge progress in [0, 1]. Monotonically
 * non-decreasing, `BASE` at 0 and `BASE * MAX_CHARGE_SCALE` at 1 (Requirement 9.4).
 */
export function fireballCoreRadiusPx(chargeProgress: number, compositeMinDimensionPx: number): number {
  const base = FIREBALL_VISUAL.BASE_RADIUS_FRACTION * Math.max(0, compositeMinDimensionPx);
  return base * (1 + (FIREBALL_VISUAL.MAX_CHARGE_SCALE - 1) * easeOutCubic(chargeProgress));
}

/** Shader intensity for a charge progress in [0, 1]; monotonically non-decreasing. */
export function fireballIntensity(chargeProgress: number): number {
  const t = easeOutCubic(chargeProgress);
  return FIREBALL_VISUAL.BASE_INTENSITY + (FIREBALL_VISUAL.MAX_INTENSITY - FIREBALL_VISUAL.BASE_INTENSITY) * t;
}

/** Flight progress in [0, 1] while released, measured from the state entry (Requirement 9.6). */
export function fireballFlightProgress(context: FireballContext, nowMs: number): number {
  if (context.state !== "released") return 0;
  return clamp01((nowMs - context.enteredAt) / FIREBALL.FLIGHT_DURATION_MS);
}

/**
 * Projectile position at flight progress `t`, from `start` toward the
 * upper-centre target (Requirements 9.5, 9.21) along a quadratic arc that
 * rises first and then bends in toward the centre. Works in any space where
 * `start` and `target` are given; y may point either way. Uses no depth.
 */
export function fireballFlightPosition(
  t: number,
  startX: number,
  startY: number,
  targetX: number,
  targetY: number,
  out: MutablePoint,
): MutablePoint {
  const s = easeInOutSine(t);
  const controlX = startX;
  const controlY = startY + (targetY - startY) * FIREBALL_VISUAL.FLIGHT_ARC_LIFT;
  const a = (1 - s) * (1 - s);
  const b = 2 * (1 - s) * s;
  const c = s * s;
  out.x = a * startX + b * controlX + c * targetX;
  out.y = a * startY + b * controlY + c * targetY;
  return out;
}

/** Projectile size multiplier during flight: shrinks toward the target. */
export function fireballFlightScale(t: number): number {
  return 1 - (1 - FIREBALL_VISUAL.FLIGHT_END_SCALE) * easeInOutSine(t);
}

/** Projectile opacity during flight: full, then fades over the last fraction. */
export function fireballFlightOpacity(t: number): number {
  const fadeStart = 1 - FIREBALL_VISUAL.FLIGHT_FADE_FRACTION;
  const p = clamp01(t);
  if (p <= fadeStart) return 1;
  return clamp01((1 - p) / FIREBALL_VISUAL.FLIGHT_FADE_FRACTION);
}

/**
 * Whether the Fireball visual should exist at all this tick. False when neither
 * Spell nor Gesture_Mode is the Active_Effect or no Fireball context is supplied; the
 * visual then clears immediately (Requirement 9.12).
 */
export function fireballVisualEnabled(activeEffect: RenderEffectId | null, fireball: FireballContext | null): fireball is FireballContext {
  return (activeEffect === "spell" || activeEffect === "gesture") && fireball !== null;
}

/** Whether the flame core should be visible for this state (summoned, charging, released). */
export function fireballCoreVisible(state: FireballState): boolean {
  return state === "summoned" || state === "charging" || state === "released";
}

/**
 * Moves `current` toward `target` at a rate that crosses [0, 1] in
 * `durationMs`. A non-positive duration snaps.
 */
export function approachOpacity(current: number, target: number, deltaMs: number, durationMs: number): number {
  if (!(durationMs > 0)) return target;
  const step = Math.max(0, deltaMs) / durationMs;
  if (current < target) return Math.min(target, current + step);
  return Math.max(target, current - step);
}

/** Active ember slots for the current Effect quality, never more than the preallocated capacity (19.6). */
export function activeEmberCount(effectQuality: Pick<EffectQuality, "emberCount">, capacity: number): number {
  const requested = Math.floor(effectQuality.emberCount);
  if (!(requested > 0)) return 0;
  return Math.min(Math.max(0, Math.floor(capacity)), requested);
}

/**
 * Active trail samples: scales with the ember budget relative to the `high`
 * tier, clamped to `[MIN_TRAIL_SAMPLES, capacity]` so a lowered tier shortens
 * the trail instead of removing it (19.6).
 */
export function activeTrailSamples(effectQuality: Pick<EffectQuality, "emberCount">, capacity: number): number {
  const cap = Math.max(0, Math.floor(capacity));
  const ratio = clamp01(effectQuality.emberCount / FIREBALL_VISUAL.MAX_EMBERS);
  const wanted = Math.round(cap * ratio);
  return Math.min(cap, Math.max(Math.min(cap, FIREBALL_VISUAL.MIN_TRAIL_SAMPLES), wanted));
}

/** Ring-buffer bookkeeping for the trail; indices only, the sample data lives in caller arrays. */
export interface TrailRing {
  /** Slot of the newest sample; -1 when empty. */
  head: number;
  /** Stored samples, at most the capacity. */
  count: number;
}

export function createTrailRing(): TrailRing {
  return { head: -1, count: 0 };
}

/** Advances the ring and returns the slot to write the new sample into. */
export function trailPush(ring: TrailRing, capacity: number): number {
  ring.head = (ring.head + 1) % capacity;
  if (ring.count < capacity) ring.count += 1;
  return ring.head;
}

/** Slot of the sample `age` steps older than the newest (age 0 = newest); -1 if not stored. */
export function trailSlot(ring: TrailRing, age: number, capacity: number): number {
  if (age < 0 || age >= ring.count || ring.head < 0) return -1;
  return (((ring.head - age) % capacity) + capacity) % capacity;
}

export function trailClear(ring: TrailRing): void {
  ring.head = -1;
  ring.count = 0;
}
