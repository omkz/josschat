/**
 * WebGL feature detection and Render_Engine error types.
 *
 * Three.js (r163 and later) requires WebGL 2, so detection asks for a
 * `webgl2` context only. The context is created on the Composite_Canvas
 * itself and handed to `WebGLRenderer`, so no throwaway probe context is
 * created.
 */

/**
 * Why the Render_Engine cannot draw.
 *
 * - `webgl-unsupported`: the browser or device gives no WebGL 2 context.
 *   The Playground shows "WebGL not supported" (Requirement 6.10).
 * - `renderer-init-failed`: a context exists but creating the renderer or
 *   scene failed.
 * - `context-lost`: the WebGL context was lost and was not restored within
 *   `RENDER_TIMING.CONTEXT_RESTORE_TIMEOUT_MS`, or recreating GPU objects
 *   after the restore failed. The Playground shows a retry control
 *   (Requirement 6.8).
 */
export type RenderErrorReason = "webgl-unsupported" | "renderer-init-failed" | "context-lost";

const RENDER_ERROR_MESSAGES: Readonly<Record<RenderErrorReason, string>> = Object.freeze({
  "webgl-unsupported": "WebGL is not supported on this browser or device",
  "renderer-init-failed": "Failed to initialize the WebGL renderer",
  "context-lost": "The WebGL context was lost and could not be restored",
});

export class RenderEngineError extends Error {
  readonly reason: RenderErrorReason;
  override readonly cause: unknown;
  constructor(reason: RenderErrorReason, cause?: unknown) {
    super(RENDER_ERROR_MESSAGES[reason]);
    this.name = "RenderEngineError";
    this.reason = reason;
    this.cause = cause;
  }
}

/** Opaque composite: no alpha channel, default (non-preserved) drawing buffer. */
export const WEBGL_CONTEXT_ATTRIBUTES: WebGLContextAttributes = Object.freeze({
  alpha: false,
  antialias: true,
  depth: true,
  stencil: false,
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  powerPreference: "default",
});

/** Minimal canvas shape needed for detection, so it is testable without a DOM. */
export interface ContextSource {
  getContext(contextId: "webgl2", options?: WebGLContextAttributes): unknown;
}

/**
 * Returns a WebGL 2 context for `canvas`, or throws
 * `RenderEngineError("webgl-unsupported")` when none is available
 * (including when `getContext` itself throws).
 */
export function acquireWebGL2Context<T>(
  canvas: ContextSource,
  attributes: WebGLContextAttributes = WEBGL_CONTEXT_ATTRIBUTES,
): T {
  let context: unknown;
  try {
    context = canvas.getContext("webgl2", attributes);
  } catch (error: unknown) {
    throw new RenderEngineError("webgl-unsupported", error);
  }
  if (context === null || context === undefined) {
    throw new RenderEngineError("webgl-unsupported");
  }
  return context as T;
}

export function isWebGLUnsupported(error: unknown): boolean {
  return error instanceof RenderEngineError && error.reason === "webgl-unsupported";
}
