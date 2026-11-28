/**
 * Coordinate spaces used by the Render_Engine (design: "Coordinate spaces").
 *
 * - Normalized landmark space: `[0,1] x [0,1]`, top-left origin, unmirrored,
 *   same orientation as the video frame (MediaPipe output after smoothing).
 * - Composite canvas space: pixels, top-left origin, y down, unmirrored,
 *   same aspect ratio as the camera frame (Requirement 3.7).
 * - Scene space: the orthographic camera's world units. One unit equals one
 *   composite pixel, x right, y up, origin at the bottom-left of the canvas.
 *   Scene y is the only axis that differs from composite space: it is flipped
 *   so the camera keeps a standard (non-inverted) projection and Three.js face
 *   culling and winding behave normally.
 *
 * No function here mirrors x. Mirroring is CSS-only on the Preview element
 * (Requirements 3.1, 3.2, 3.3).
 *
 * These helpers write into a caller-owned `out` object so per-tick landmark
 * mapping allocates nothing.
 */

export interface CompositeSize {
  readonly width: number;
  readonly height: number;
}

export interface MutablePoint2 {
  x: number;
  y: number;
}

/**
 * Normalized unmirrored landmark `(x, y)` to composite pixel space:
 * `(x * width, y * height)`. Values outside `[0,1]` (MediaPipe can report
 * points slightly outside the frame) map linearly and are not clamped.
 */
export function normalizedToComposite(
  x: number,
  y: number,
  size: CompositeSize,
  out: MutablePoint2,
): MutablePoint2 {
  out.x = x * size.width;
  out.y = y * size.height;
  return out;
}

/** Composite pixel `(x, y)` (y down) to scene units (y up). */
export function compositeToScene(
  x: number,
  y: number,
  size: CompositeSize,
  out: MutablePoint2,
): MutablePoint2 {
  out.x = x;
  out.y = size.height - y;
  return out;
}

/** Normalized unmirrored landmark `(x, y)` directly to scene units. */
export function normalizedToScene(
  x: number,
  y: number,
  size: CompositeSize,
  out: MutablePoint2,
): MutablePoint2 {
  out.x = x * size.width;
  out.y = (1 - y) * size.height;
  return out;
}
