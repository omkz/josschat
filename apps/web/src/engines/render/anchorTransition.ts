/**
 * Anchor_Transition (Requirements 9.20, 10.13), shared by the Fireball and
 * Shield visuals.
 *
 * An anchor follows a target position that comes either from tracked
 * landmarks (Landmark_Anchor) or from a fixed named constant
 * (Fallback_Anchor). Positions are in any pixel space the caller uses
 * consistently (the visuals use scene units, one unit per composite pixel).
 *
 * Contract:
 * - The first sample after creation or `resetAnchor` snaps to the target.
 *   There is nothing on screen yet, so there is nothing to jump from.
 * - Every later sample moves toward the target by at most
 *   `maxAnchorStepPx(durationMs, compositeDiagonalPx, deltaMs)`. That speed
 *   crosses the whole composite diagonal in `durationMs`, so a source switch
 *   (landmark to fallback or back) completes within `durationMs` for any
 *   distance inside the frame, and no frame moves farther than the cap. A
 *   switch back mid-transition continues from the current position, so it
 *   cannot jump either.
 * - Same-source landmark following is direct in practice: smoothed hand
 *   motion is far slower than one frame diagonal per `durationMs`, so the
 *   step reaches the target and the anchor sits exactly on it. Only a
 *   discontinuity (a source switch or a teleporting target) is ever capped.
 *
 * Pure and allocation-free: `stepAnchor` mutates and returns the given state.
 */
export type AnchorSource = "landmark" | "fallback";

export interface AnchorTransitionState {
  x: number;
  y: number;
  /** Source of the most recent target passed to `stepAnchor`. */
  source: AnchorSource;
  /** False until the first `stepAnchor` after creation or reset. */
  initialized: boolean;
}

export function createAnchorTransitionState(): AnchorTransitionState {
  return { x: 0, y: 0, source: "fallback", initialized: false };
}

/**
 * Largest displacement allowed in one frame so that `distancePx` is covered
 * in `durationMs`. Non-finite or non-positive inputs yield a step that
 * cannot move the anchor (0) except for a non-positive duration, which means
 * "no transition" and allows an unbounded step.
 */
export function maxAnchorStepPx(durationMs: number, distancePx: number, deltaMs: number): number {
  if (!(deltaMs > 0) || !(distancePx > 0) || !Number.isFinite(distancePx)) return 0;
  if (!(durationMs > 0)) return Number.POSITIVE_INFINITY;
  return (distancePx * Math.min(deltaMs, durationMs)) / durationMs;
}

export function stepAnchor(
  state: AnchorTransitionState,
  targetX: number,
  targetY: number,
  source: AnchorSource,
  deltaMs: number,
  durationMs: number,
  compositeDiagonalPx: number,
): AnchorTransitionState {
  if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) return state;
  state.source = source;
  if (!state.initialized) {
    state.x = targetX;
    state.y = targetY;
    state.initialized = true;
    return state;
  }
  const dx = targetX - state.x;
  const dy = targetY - state.y;
  const distance = Math.hypot(dx, dy);
  const maxStep = maxAnchorStepPx(durationMs, compositeDiagonalPx, deltaMs);
  if (distance <= maxStep) {
    state.x = targetX;
    state.y = targetY;
  } else if (maxStep > 0) {
    const k = maxStep / distance;
    state.x += dx * k;
    state.y += dy * k;
  }
  return state;
}

/** Forgets the position so the next `stepAnchor` snaps (a new sequence starts). */
export function resetAnchor(state: AnchorTransitionState): void {
  state.x = 0;
  state.y = 0;
  state.source = "fallback";
  state.initialized = false;
}
