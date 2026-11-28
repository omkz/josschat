/**
 * Render_Engine lifecycle and context-loss state machine (Requirement 6.8).
 * Pure: no WebGL, no timers, no DOM, so every transition is unit-testable.
 *
 * States:
 * - `uninitialized`: no GPU objects yet.
 * - `ready`: GPU objects exist and `render()` draws.
 * - `context-lost`: the browser dropped the WebGL context. No GL calls are
 *   made; CPU-side descriptions are kept for the restore.
 * - `error`: init failed or the context was not restored. `init` may retry.
 * - `disposed`: terminal. Every event is ignored.
 *
 * Events that do not apply to the current state leave it unchanged.
 */
export type RenderEngineState = "uninitialized" | "ready" | "context-lost" | "error" | "disposed";

export type RenderEngineEvent =
  | "initSucceeded"
  | "initFailed"
  | "contextLost"
  /** Context restored and every GPU object recreated. */
  | "contextRestored"
  /** Restore timed out or recreating GPU objects threw. */
  | "restoreFailed"
  | "dispose";

const TRANSITIONS: Readonly<Record<RenderEngineState, Partial<Record<RenderEngineEvent, RenderEngineState>>>> =
  Object.freeze({
    uninitialized: { initSucceeded: "ready", initFailed: "error", dispose: "disposed" },
    ready: { contextLost: "context-lost", dispose: "disposed" },
    "context-lost": { contextRestored: "ready", restoreFailed: "error", dispose: "disposed" },
    // `contextRestored` from `error` covers a restore that arrives after the
    // timeout: the engine still holds its CPU-side descriptions and recovers.
    error: { initSucceeded: "ready", initFailed: "error", contextRestored: "ready", dispose: "disposed" },
    disposed: {},
  });

export function nextRenderEngineState(state: RenderEngineState, event: RenderEngineEvent): RenderEngineState {
  return TRANSITIONS[state][event] ?? state;
}

/** GL calls are allowed only in this state. */
export function canIssueGLCalls(state: RenderEngineState): boolean {
  return state === "ready";
}
