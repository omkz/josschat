/**
 * Render_Engine timing constants. Values marked PROVISIONAL need real-device
 * tuning (Requirement 18) before they are considered final.
 */
export const RENDER_TIMING = Object.freeze({
  /** PROVISIONAL named cap for the per-frame animation delta (Requirement 6.12). */
  MAX_DELTA_MS: 100,
  /**
   * PROVISIONAL. How long to wait for `webglcontextrestored` after a context
   * loss before reporting `RenderEngineError("context-lost")` so the
   * Playground can show a retry control (Requirement 6.8).
   */
  CONTEXT_RESTORE_TIMEOUT_MS: 5000,
});

/**
 * Clamps a frame delta to `[0, maxDeltaMs]` (Requirement 6.12). NaN and
 * negative values (clock jumps, a reset Timing_Baseline) become 0; a long gap
 * or +Infinity becomes `maxDeltaMs`, so animations never jump after a stall.
 */
export function clampDeltaMs(deltaMs: number, maxDeltaMs: number = RENDER_TIMING.MAX_DELTA_MS): number {
  if (Number.isNaN(deltaMs) || deltaMs <= 0) return 0;
  return Math.min(deltaMs, maxDeltaMs);
}
