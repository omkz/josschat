/**
 * Pure CPU logic for the Shield visual (Requirements 10.3, 10.11-10.13, 14.6,
 * 19.3, 19.6, 19.7). No Three.js, no clock, no allocation per call: functions
 * write into caller-owned objects.
 */
import type { ShieldContext } from "../../effects/shield";
import type { AnchorSource } from "../anchorTransition";
import type { CompositeSize, MutablePoint2 } from "../coordinates";
import type { RenderEffectId, RenderHand } from "../effectVisual";
import { FIREBALL } from "../../effects/fireball";

/** Named Shield visual constants. PROVISIONAL values need Requirement 18 real-device tuning. */
export const SHIELD_VISUAL = Object.freeze({
  /** Fallback_Anchor for Shield: centre of unmirrored camera space (Requirement 10.12). */
  FALLBACK_ANCHOR: Object.freeze({ x: 0.5, y: 0.5 }),
  /**
   * Anchor_Transition duration. Requirement 10.13 applies the Anchor_Transition
   * "as defined in Requirement 9", so Shield reuses the Fireball duration.
   */
  ANCHOR_TRANSITION_MS: FIREBALL.ANCHOR_TRANSITION_MS,
  /** Hand landmarks averaged into the palm centre: wrist and index/middle/pinky MCP. */
  PALM_LANDMARKS: Object.freeze([0, 5, 9, 17] as const),
  /** MediaPipe hand landmark count; fewer points means landmarks are unavailable. */
  HAND_LANDMARK_COUNT: 21,
  /** Shield radius as a fraction of the shorter composite side. PROVISIONAL */
  RADIUS_FRACTION: 0.22,
  /** Dissolve-in duration on raise (activation 0 -> 1). PROVISIONAL */
  RAISE_MS: 380,
  /** Dissolve-out duration on lower (activation 1 -> 0). PROVISIONAL */
  LOWER_MS: 300,
  /** Under Reduced_Motion the dissolve becomes a plain opacity fade of this length. PROVISIONAL */
  REDUCED_MOTION_FADE_MS: 150,
  /** Surface animation speed multiplier under Reduced_Motion (Requirement 14.6). PROVISIONAL */
  REDUCED_MOTION_TIME_SCALE: 0.15,
  /**
   * Shader time wraps at this period (seconds) to bound float32 precision loss.
   * The per-cell pulse period (4 s) divides it; the surface noise pattern
   * jumps once per wrap, i.e. once per hour of continuous Shield animation.
   */
  TIME_WRAP_S: 3600,
});

/**
 * Activation target: 1 while Spell is the Active_Effect and the Shield is
 * raised, otherwise 0 (Requirement 10.3).
 */
export function shieldActivationTarget(
  activeEffect: RenderEffectId | null,
  shield: ShieldContext | null,
): 0 | 1 {
  return activeEffect === "spell" && shield !== null && shield.state === "raised" ? 1 : 0;
}

/** Duration of the activation change toward `target`, in ms. */
export function shieldActivationDurationMs(target: 0 | 1, reducedMotion: boolean): number {
  if (reducedMotion) return SHIELD_VISUAL.REDUCED_MOTION_FADE_MS;
  return target === 1 ? SHIELD_VISUAL.RAISE_MS : SHIELD_VISUAL.LOWER_MS;
}

/**
 * Moves `current` toward `target` at a constant rate so a full raise or lower
 * takes `shieldActivationDurationMs`. Result is always in `[0, 1]`. A
 * non-finite or negative `deltaMs` advances nothing.
 */
export function stepShieldActivation(
  current: number,
  target: 0 | 1,
  deltaMs: number,
  reducedMotion: boolean,
): number {
  const from = Number.isFinite(current) ? Math.min(1, Math.max(0, current)) : 0;
  const dt = Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
  const step = dt / shieldActivationDurationMs(target, reducedMotion);
  return target === 1 ? Math.min(1, from + step) : Math.max(0, from - step);
}

/** Shader dissolve weight: 1 = noise-edged radial dissolve, 0 = plain opacity fade (Reduced_Motion). */
export function shieldDissolveWeight(reducedMotion: boolean): 0 | 1 {
  return reducedMotion ? 0 : 1;
}

/** Surface animation time scale (Requirement 14.6: reduce Effect motion). */
export function shieldTimeScale(reducedMotion: boolean): number {
  return reducedMotion ? SHIELD_VISUAL.REDUCED_MOTION_TIME_SCALE : 1;
}

/** Advances shader time (seconds) by `deltaMs`, wrapped to `TIME_WRAP_S`. */
export function advanceShieldTime(timeS: number, deltaMs: number, reducedMotion: boolean): number {
  const dt = Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
  const next = (Number.isFinite(timeS) ? timeS : 0) + (dt / 1000) * shieldTimeScale(reducedMotion);
  return next % SHIELD_VISUAL.TIME_WRAP_S;
}

/** Shield radius in composite pixels. */
export function shieldRadiusPx(size: CompositeSize): number {
  return Math.min(size.width, size.height) * SHIELD_VISUAL.RADIUS_FRACTION;
}

/**
 * Writes the palm centre of `hand` (normalized, unmirrored) into `out` and
 * returns true, or returns false and leaves `out` untouched when the hand has
 * too few or non-finite landmarks.
 */
export function palmCentre(hand: RenderHand, out: MutablePoint2): boolean {
  const points = hand.landmarks;
  if (points.length < SHIELD_VISUAL.HAND_LANDMARK_COUNT) return false;
  let sumX = 0;
  let sumY = 0;
  const indices = SHIELD_VISUAL.PALM_LANDMARKS;
  for (let i = 0; i < indices.length; i += 1) {
    const point = points[indices[i] as number];
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
    sumX += point.x;
    sumY += point.y;
  }
  out.x = sumX / indices.length;
  out.y = sumY / indices.length;
  return true;
}

/**
 * Anchor rule (design: Shield rendering; Requirements 10.11, 10.12):
 * - Shield lowered: returns null. The visual keeps its current position while
 *   it dissolves out instead of sliding to a new target.
 * - Gesture-raised Shield and the hand `raisedByHandId` has usable landmarks:
 *   writes that hand's palm centre into `out` and returns "landmark".
 * - Otherwise (manual raise, or the originating hand is not tracked this
 *   tick): writes `SHIELD_VISUAL.FALLBACK_ANCHOR` and returns "fallback".
 *   Another visible hand never becomes the anchor.
 * `out` is normalized, unmirrored landmark space.
 */
export function selectShieldAnchor(
  shield: ShieldContext | null,
  hands: readonly RenderHand[],
  out: MutablePoint2,
): AnchorSource | null {
  if (shield === null || shield.state !== "raised") return null;
  if (shield.raisedBy === "gesture") {
    for (let i = 0; i < hands.length; i += 1) {
      const hand = hands[i];
      if (hand && hand.id === shield.raisedByHandId) {
        if (palmCentre(hand, out)) return "landmark";
        break;
      }
    }
  }
  out.x = SHIELD_VISUAL.FALLBACK_ANCHOR.x;
  out.y = SHIELD_VISUAL.FALLBACK_ANCHOR.y;
  return "fallback";
}
