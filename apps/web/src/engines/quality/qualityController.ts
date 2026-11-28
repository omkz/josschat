/**
 * Quality_Controller (Requirements 13.1, 13.2, 13.3, 13.4, 13.6, 13.7, 13.8,
 * 13.9, 13.10).
 *
 * Pure: `stepQuality(state, measurement)` reads no clock and has no side
 * effects. Every input carries its own `now`, so the controller is testable
 * without a browser (Requirement 13.8).
 *
 * Rules enforced by `stepQuality`:
 * - Degrade: render FPS strictly below `DEGRADE_FPS_THRESHOLD` continuously for
 *   `DEGRADE_WINDOW_MS` steps down exactly one stage (Requirement 13.2).
 * - Recover: render FPS strictly above `RECOVER_FPS_THRESHOLD` continuously for
 *   `RECOVER_WINDOW_MS` (longer than the degrade window) steps up exactly one
 *   stage (Requirement 13.3).
 * - Hysteresis: at most one stage change per `STAGE_COOLDOWN_MS`, and both
 *   windows restart after every change, so a new change always needs a fresh
 *   full window (Requirement 13.4).
 * - Manual mode: the tier is held; measurements still update the windows and
 *   the struggling flag, but the tier never changes (Requirement 13.7).
 *
 * The stage order in `QUALITY_TIERS` implements the degrade order: tracking
 * cadence, then render resolution, then effect quality (Requirement 13.2).
 */

export type QualityTierName =
  | "high"
  | "reducedCadence"
  | "reducedResolution"
  | "reducedEffects"
  | "low";

export interface QualityTier {
  readonly name: QualityTierName;
  /** Face model inference cadence. */
  readonly faceHz: number;
  /** Hand model inference cadence. */
  readonly handHz: number;
  /** Render_Scale: factor applied to the camera frame size (Requirement 13.10). */
  readonly renderScale: number;
  /** Active Fireball ember slots (buffer capacity stays sized for `high`). */
  readonly emberCount: number;
  readonly auraRibbons: number;
  readonly noiseOctaves: number;
}

/**
 * Ordered high to low. Each stage changes one axis relative to the previous
 * one (cadence, then resolution, then effect quality); the last stage floors
 * all three further. All values are PROVISIONAL pending Requirement 18
 * real-device tuning; none are measurements.
 */
export const QUALITY_TIERS = [
  { name: "high", faceHz: 15, handHz: 30, renderScale: 1.0, emberCount: 128, auraRibbons: 3, noiseOctaves: 3 }, // PROVISIONAL
  { name: "reducedCadence", faceHz: 10, handHz: 20, renderScale: 1.0, emberCount: 128, auraRibbons: 3, noiseOctaves: 3 }, // PROVISIONAL
  { name: "reducedResolution", faceHz: 10, handHz: 20, renderScale: 0.75, emberCount: 128, auraRibbons: 3, noiseOctaves: 3 }, // PROVISIONAL
  { name: "reducedEffects", faceHz: 10, handHz: 20, renderScale: 0.75, emberCount: 64, auraRibbons: 2, noiseOctaves: 2 }, // PROVISIONAL
  { name: "low", faceHz: 8, handHz: 15, renderScale: 0.5, emberCount: 24, auraRibbons: 1, noiseOctaves: 1 }, // PROVISIONAL
] as const satisfies readonly QualityTier[];

export const HIGHEST_TIER_INDEX = 0;
export const LOWEST_TIER_INDEX = QUALITY_TIERS.length - 1;

/** Named thresholds, windows and cooldown (Requirement 13.9). */
export const QUALITY = {
  /** PROVISIONAL, FPS strictly below this counts toward a degrade. */
  DEGRADE_FPS_THRESHOLD: 22,
  /** PROVISIONAL */
  DEGRADE_WINDOW_MS: 3000,
  /** PROVISIONAL, FPS strictly above this counts toward a recovery. */
  RECOVER_FPS_THRESHOLD: 27,
  /** PROVISIONAL, must exceed DEGRADE_WINDOW_MS (Requirement 13.3). */
  RECOVER_WINDOW_MS: 6000,
  /** PROVISIONAL, minimum time between two stage changes (Requirement 13.4). */
  STAGE_COOLDOWN_MS: 4000,
} as const;

export const STAGE_COOLDOWN_MS = QUALITY.STAGE_COOLDOWN_MS;

export interface QualityMeasurement {
  /** Measured render FPS over the caller's rolling window. */
  fps: number;
  /** Monotonic timestamp in ms (e.g. `performance.now()`). */
  now: number;
}

export type QualityMode = "auto" | "manual";

export interface QualityState {
  /** 0 = high, LOWEST_TIER_INDEX = low. */
  readonly tierIndex: number;
  readonly mode: QualityMode;
  /** Start of the current continuous below-degrade-threshold run. */
  readonly belowSince: number | null;
  /** Start of the current continuous above-recover-threshold run. */
  readonly aboveSince: number | null;
  /** Timestamp of the last tier change (automatic or manual). */
  readonly lastChangeAt: number | null;
  /**
   * True when the lowest tier is active and FPS has stayed below the degrade
   * threshold for a full degrade window (Requirement 13.6 notice).
   */
  readonly struggling: boolean;
}

export interface QualityController {
  step(state: QualityState, measurement: QualityMeasurement): QualityState;
}

export function createQualityState(): QualityState {
  return {
    tierIndex: HIGHEST_TIER_INDEX,
    mode: "auto",
    belowSince: null,
    aboveSince: null,
    lastChangeAt: null,
    struggling: false,
  };
}

export function getQualityTier(state: QualityState): QualityTier {
  return QUALITY_TIERS[clampTierIndex(state.tierIndex)] ?? QUALITY_TIERS[HIGHEST_TIER_INDEX];
}

export function isLowestTier(state: QualityState): boolean {
  return state.tierIndex === LOWEST_TIER_INDEX;
}

function clampTierIndex(index: number): number {
  if (!Number.isFinite(index)) return HIGHEST_TIER_INDEX;
  return Math.min(LOWEST_TIER_INDEX, Math.max(HIGHEST_TIER_INDEX, Math.trunc(index)));
}

function cooldownElapsed(state: QualityState, now: number): boolean {
  return state.lastChangeAt === null || now - state.lastChangeAt >= QUALITY.STAGE_COOLDOWN_MS;
}

/**
 * Feed one measurement. Invalid input (non-finite or negative FPS,
 * non-finite time) returns the state unchanged. A timestamp earlier than a
 * stored window start restarts the windows instead of producing a change.
 */
export function stepQuality(state: QualityState, measurement: QualityMeasurement): QualityState {
  const { fps, now } = measurement;
  if (!Number.isFinite(fps) || fps < 0 || !Number.isFinite(now)) return state;

  const timeWentBack =
    (state.belowSince !== null && now < state.belowSince) ||
    (state.aboveSince !== null && now < state.aboveSince) ||
    (state.lastChangeAt !== null && now < state.lastChangeAt);
  const base = timeWentBack ? resetQualityWindows(state) : state;

  const isBelow = fps < QUALITY.DEGRADE_FPS_THRESHOLD;
  const isAbove = fps > QUALITY.RECOVER_FPS_THRESHOLD;
  const belowSince = isBelow ? (base.belowSince ?? now) : null;
  const aboveSince = isAbove ? (base.aboveSince ?? now) : null;
  const belowFullWindow = belowSince !== null && now - belowSince >= QUALITY.DEGRADE_WINDOW_MS;
  const aboveFullWindow = aboveSince !== null && now - aboveSince >= QUALITY.RECOVER_WINDOW_MS;
  const tierIndex = clampTierIndex(base.tierIndex);

  if (base.mode === "auto" && cooldownElapsed(base, now)) {
    if (belowFullWindow && tierIndex < LOWEST_TIER_INDEX) {
      return changedState(base, tierIndex + 1, now);
    }
    if (aboveFullWindow && tierIndex > HIGHEST_TIER_INDEX) {
      return changedState(base, tierIndex - 1, now);
    }
  }

  const struggling = tierIndex === LOWEST_TIER_INDEX && belowFullWindow;
  if (
    tierIndex === base.tierIndex &&
    belowSince === base.belowSince &&
    aboveSince === base.aboveSince &&
    struggling === base.struggling
  ) {
    return base;
  }
  return { ...base, tierIndex, belowSince, aboveSince, struggling };
}

function changedState(state: QualityState, tierIndex: number, now: number): QualityState {
  return {
    ...state,
    tierIndex,
    belowSince: null,
    aboveSince: null,
    lastChangeAt: now,
    struggling: false,
  };
}

/**
 * Clear the measurement windows without changing tier, mode or cooldown.
 * Used for the Timing_Baseline reset on resume so paused time can never
 * produce a stage change (Requirements 6.11, 6.13).
 */
export function resetQualityWindows(state: QualityState): QualityState {
  if (state.belowSince === null && state.aboveSince === null && !state.struggling) return state;
  return { ...state, belowSince: null, aboveSince: null, struggling: false };
}

/**
 * Manual override: hold `tierIndex` until `setQualityAuto` is called
 * (Requirement 13.7). The index is clamped to the table.
 */
export function setQualityManual(state: QualityState, tierIndex: number, now: number): QualityState {
  const target = clampTierIndex(tierIndex);
  return {
    ...state,
    mode: "manual",
    tierIndex: target,
    belowSince: null,
    aboveSince: null,
    lastChangeAt: target === state.tierIndex ? state.lastChangeAt : now,
    struggling: false,
  };
}

/**
 * Return to automatic mode from the currently held tier. Windows restart so
 * the first automatic change needs a fresh full window measured in auto mode.
 */
export function setQualityAuto(state: QualityState): QualityState {
  return { ...state, mode: "auto", belowSince: null, aboveSince: null, struggling: false };
}

export const qualityController: QualityController = { step: stepQuality };
