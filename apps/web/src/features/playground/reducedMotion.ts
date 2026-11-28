/**
 * Single Reduced_Motion source for the Playground (Requirement 14.6).
 *
 * One `MediaQueryList` for `(prefers-reduced-motion: reduce)` and one
 * `change` listener, owned by the Playground session: `connect` adds the
 * listener and `dispose` removes it. The orchestrator reads `current` once
 * per tick (a plain boolean, no media-query evaluation per frame) and passes
 * it into `RenderInput.reducedMotion`, so an OS setting change reaches the
 * Effect visuals on the next frame without restarting the camera.
 *
 * Framework-independent: no Svelte. The media query is injected so tests can
 * drive it.
 */

export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/** The part of `MediaQueryList` the source uses. Legacy `addListener` covers Safari before 14. */
export interface ReducedMotionQuery {
  readonly matches: boolean;
  addEventListener?(type: "change", listener: () => void): void;
  removeEventListener?(type: "change", listener: () => void): void;
  addListener?(listener: () => void): void;
  removeListener?(listener: () => void): void;
}

export interface ReducedMotionSource {
  /** The latest known setting; `false` when the browser has no `matchMedia`. */
  readonly current: boolean;
  /** Re-reads the query and adds the single `change` listener. Idempotent; no-op after dispose. */
  connect(): void;
  /** Removes the listener. Idempotent and terminal; `current` keeps its last value. */
  dispose(): void;
}

/** `window.matchMedia(REDUCED_MOTION_QUERY)`, or null when `matchMedia` is unavailable. */
export function matchReducedMotion(win: Partial<Pick<Window, "matchMedia">>): ReducedMotionQuery | null {
  return typeof win.matchMedia === "function" ? win.matchMedia(REDUCED_MOTION_QUERY) : null;
}

export function createReducedMotionSource(query: ReducedMotionQuery | null): ReducedMotionSource {
  let current = query?.matches ?? false;
  let connected = false;
  let disposed = false;

  const onChange = (): void => {
    if (query) current = query.matches;
  };

  return {
    get current() {
      return current;
    },

    connect() {
      if (connected || disposed || !query) return;
      connected = true;
      current = query.matches;
      if (typeof query.addEventListener === "function") query.addEventListener("change", onChange);
      else query.addListener?.(onChange);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if (!connected || !query) return;
      connected = false;
      if (typeof query.removeEventListener === "function") query.removeEventListener("change", onChange);
      else query.removeListener?.(onChange);
    },
  };
}
