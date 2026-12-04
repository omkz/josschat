// Pure parameters for the cross-screen Fireball flight look. The flight itself stays
// CSS-driven (FireballFlight.svelte); this module only derives the ember and trail
// parameters from the reference Fireball effect's constants and PRNG, once per flight.
import { FIREBALL_RENDER, nextRandom } from '../../engines/render/effects/fireballVisual';

/**
 * Single size knob for the flight flame, relative to the original 4.5rem head. The component
 * feeds it to CSS (`--flame-scale`) and to the ember/trail sizing so everything scales together.
 */
export const FLIGHT_FLAME_SCALE = 2;

/** Fixed, small ember budget per flight (no per-frame spawning). */
export const FLIGHT_EMBER_COUNT = 10;

/** Fraction of the flight over which the head travels (matches the `travel` keyframes). */
export const FLIGHT_TRAVEL_FRACTION = 0.8;

export interface FlightEmber {
  /** Spawn time after flight start, ms. */
  readonly delayMs: number;
  /** Spawn position relative to the stage, px. */
  readonly x: number;
  readonly y: number;
  /** Drift over the ember's life, px (screen coordinates, y down). */
  readonly dx: number;
  readonly dy: number;
  readonly sizePx: number;
  readonly lifeMs: number;
}

export interface FlightLook {
  /** Direction of travel in degrees (CSS rotate). */
  readonly angleDeg: number;
  readonly lengthPx: number;
  readonly embers: readonly FlightEmber[];
}

/** CSS `ease-in` = cubic-bezier(0.42, 0, 1, 1): progress of the head at linear time `t`. */
export function easeInProgress(t: number): number {
  const x = t <= 0 ? 0 : t >= 1 ? 1 : t;
  // Solve bezier x(u) = x by bisection, then evaluate y(u).
  const x1 = 0.42;
  const y1 = 0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const u = (lo + hi) / 2;
    const bx = 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u + u * u * u;
    if (bx < x) lo = u;
    else hi = u;
  }
  const u = (lo + hi) / 2;
  return 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u + u * u * u;
}

/**
 * Derives the trail direction and ember schedule for one flight. Deterministic for a
 * given seed. Embers are shed along the head's path, rise and spread like the playground
 * Fireball embers, and use its life, speed and size ranges.
 */
export function createFlightLook(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  flightMs: number,
  sizeScale: number,
  seed: number,
): FlightLook {
  const rng = { s: seed | 0 };
  const dx = toX - fromX;
  const dy = toY - fromY;
  const R = FIREBALL_RENDER;
  const embers: FlightEmber[] = [];
  for (let i = 0; i < FLIGHT_EMBER_COUNT; i++) {
    // Spread spawn times evenly with jitter across the travelling part of the flight.
    const tLinear = ((i + nextRandom(rng)) / FLIGHT_EMBER_COUNT) * FLIGHT_TRAVEL_FRACTION;
    const k = easeInProgress(tLinear / FLIGHT_TRAVEL_FRACTION);
    const lifeMs = R.EMBER_LIFE_MIN_MS + (R.EMBER_LIFE_MAX_MS - R.EMBER_LIFE_MIN_MS) * nextRandom(rng);
    const speed = (R.EMBER_SPEED_MIN + (R.EMBER_SPEED_MAX - R.EMBER_SPEED_MIN) * nextRandom(rng)) * sizeScale;
    const lateral = (nextRandom(rng) - 0.5) * speed * 0.7;
    const scatter = (nextRandom(rng) - 0.5) * 16 * sizeScale;
    embers.push({
      delayMs: Math.round(tLinear * flightMs),
      x: fromX + dx * k + scatter,
      y: fromY + dy * k + scatter,
      dx: lateral * (lifeMs / 1000),
      dy: -speed * (lifeMs / 1000),
      sizePx: (R.EMBER_SIZE_MIN + (R.EMBER_SIZE_MAX - R.EMBER_SIZE_MIN) * nextRandom(rng)) * Math.max(0.75, sizeScale),
      lifeMs: Math.round(lifeMs),
    });
  }
  return { angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI, lengthPx: Math.hypot(dx, dy), embers };
}

/**
 * Spell flame constants mirrored from `fireballShader.ts` (the GLSL string is not importable
 * as numbers). Keep in sync with FIREBALL_CORE_FRAGMENT_SHADER: noise rise speeds (`-t * 1.1`,
 * `-t * 1.3`, `-t * 1.6` noise units per second), upward stretch (`p.y * 0.62`), downward
 * stretch (`p.y * 1.08`), core radius (0.42) and the heat colour ramp thresholds.
 */
export const SPELL_FLAME_SHADER = Object.freeze({
  RISE_WARP_X: 1.1,
  RISE_WARP_Y: 1.3,
  RISE_TURB: 1.6,
  UP_STRETCH: 0.62,
  DOWN_STRETCH: 1.08,
  CORE_RADIUS: 0.42,
  BODY_EDGE_START: 0.55,
  GLOW_FALLOFF: 2.6,
  GLOW_STRENGTH: 0.35,
});

export interface FlameLook {
  /** Colour ramp stops (percent of the flame radius): hot, hot to mid, mid to edge, transparent. */
  readonly stops: readonly [number, number, number, number];
  /** Flame extent above / below the head centre, in head half-widths (Spell upward bias). */
  readonly upExtent: number;
  readonly downExtent: number;
  /** Rising-lick periods in ms, from the Spell noise scroll speeds (one noise cell per period). */
  readonly lickFastMs: number;
  readonly lickSlowMs: number;
  readonly flickerMs: number;
  /** Slow sway period in ms: one swirl revolution at full charge. */
  readonly swayMs: number;
  /** Spell outer-glow alpha at the body edge. */
  readonly glowAlpha: number;
}

/** Derives the CSS flame parameters from the Spell constants. Pure; computed once. */
export function createFlameLook(): FlameLook {
  const S = SPELL_FLAME_SHADER;
  const R = FIREBALL_RENDER;
  const pct = (v: number) => Math.round(v * 1000) / 10;
  const up = 1 / S.UP_STRETCH;
  const down = 1 / S.DOWN_STRETCH;
  return {
    stops: [0, pct(S.CORE_RADIUS * 0.5), pct(S.CORE_RADIUS + 0.1), 100],
    upExtent: up,
    downExtent: down,
    lickFastMs: Math.round(1000 / S.RISE_TURB),
    lickSlowMs: Math.round(1000 / S.RISE_WARP_X),
    flickerMs: Math.round(1000 / S.RISE_WARP_Y),
    swayMs: Math.round((2 * Math.PI * 1000) / R.SWIRL_SPEED_MAX),
    glowAlpha: S.GLOW_STRENGTH,
  };
}
