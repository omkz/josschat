/**
 * Head_Pose for face filters (M5.1 Requirement 2; design "Sunglasses visual").
 *
 * Pure and allocation-free. Coordinates follow the Ghost scene convention
 * (`ghostLogic.writeFacePositions`): `(x·W, (1 − y)·H, −z·W)` with W×H the
 * composite size, so x points right, y up and z toward the camera, in
 * composite pixels.
 *
 * Frame:
 * - origin: midpoint of the outer eye corners (33, 263);
 * - X: from 33 to 263 (image left to right for a frontal face);
 * - Y: forehead (10) minus chin (152), made orthogonal to X;
 * - Z: X × Y, toward the camera;
 * - scale: the outer eye-corner distance (one local unit).
 *
 * Invalid or degenerate input never produces a matrix: missing or
 * non-finite landmarks, a non-positive size, eye corners closer than
 * `MIN_EYE_DISTANCE_PX`, a face height below `MIN_FACE_HEIGHT_RATIO` of the
 * eye distance, or a forehead-chin line nearly parallel to the eye line.
 * Then `computeHeadPose` returns false and leaves `out` unchanged.
 */
import type { Matrix4 } from "three";
import type { RenderLandmark } from "../effectVisual";
import type { CompositeSize } from "../coordinates";

export const POSE_LANDMARKS = Object.freeze({
  RIGHT_EYE_OUTER: 33,
  LEFT_EYE_OUTER: 263,
  FOREHEAD: 10,
  CHIN: 152,
});

export const POSE_LIMITS = Object.freeze({
  /** PROVISIONAL. Eye corners closer than this (composite px) are degenerate. */
  MIN_EYE_DISTANCE_PX: 6,
  /** PROVISIONAL. The forehead-chin distance must be at least this share of the eye distance. */
  MIN_FACE_HEIGHT_RATIO: 0.4,
  /** PROVISIONAL. The face-up direction must keep this share of its length after removing the eye-line part. */
  MIN_ORTHOGONAL_SHARE: 0.35,
});

/** Head pose numbers besides the matrix, reused by the caller. */
export interface HeadPoseInfo {
  /** Local unit in composite px (eye-corner distance). */
  scale: number;
  /** Z axis (toward the camera when the face looks at it), unit length. */
  zx: number;
  zy: number;
  zz: number;
}

export function createHeadPoseInfo(): HeadPoseInfo {
  return { scale: 0, zx: 0, zy: 0, zz: 1 };
}

function finitePoint(p: RenderLandmark | undefined): p is RenderLandmark {
  return p !== undefined && Number.isFinite(p.x) && Number.isFinite(p.y) && (p.z === undefined || Number.isFinite(p.z));
}

/**
 * Writes the Head_Pose into `out` (columns: X·scale, Y·scale, Z·scale,
 * origin) and the scale and Z axis into `info`. Returns false, leaving both
 * unchanged, for invalid or degenerate input.
 */
export function computeHeadPose(
  points: readonly RenderLandmark[] | null,
  size: CompositeSize,
  out: Matrix4,
  info: HeadPoseInfo,
): boolean {
  if (points === null) return false;
  const W = size.width;
  const H = size.height;
  if (!(Number.isFinite(W) && Number.isFinite(H) && W > 0 && H > 0)) return false;
  const r = points[POSE_LANDMARKS.RIGHT_EYE_OUTER];
  const l = points[POSE_LANDMARKS.LEFT_EYE_OUTER];
  const f = points[POSE_LANDMARKS.FOREHEAD];
  const c = points[POSE_LANDMARKS.CHIN];
  if (!finitePoint(r) || !finitePoint(l) || !finitePoint(f) || !finitePoint(c)) return false;

  const rx = r.x * W;
  const ry = (1 - r.y) * H;
  const rz = -(r.z ?? 0) * W;
  const lx = l.x * W;
  const ly = (1 - l.y) * H;
  const lz = -(l.z ?? 0) * W;

  let xx = lx - rx;
  let xy = ly - ry;
  let xz = lz - rz;
  const scale = Math.hypot(xx, xy, xz);
  if (!(scale >= POSE_LIMITS.MIN_EYE_DISTANCE_PX)) return false;
  xx /= scale;
  xy /= scale;
  xz /= scale;

  let yx = f.x * W - c.x * W;
  let yy = (1 - f.y) * H - (1 - c.y) * H;
  let yz = -(f.z ?? 0) * W + (c.z ?? 0) * W;
  const height = Math.hypot(yx, yy, yz);
  if (!(height >= POSE_LIMITS.MIN_FACE_HEIGHT_RATIO * scale)) return false;
  const along = yx * xx + yy * xy + yz * xz;
  yx -= along * xx;
  yy -= along * xy;
  yz -= along * xz;
  const orthogonal = Math.hypot(yx, yy, yz);
  if (!(orthogonal >= POSE_LIMITS.MIN_ORTHOGONAL_SHARE * height)) return false;
  yx /= orthogonal;
  yy /= orthogonal;
  yz /= orthogonal;

  const zx = xy * yz - xz * yy;
  const zy = xz * yx - xx * yz;
  const zz = xx * yy - xy * yx;

  const ox = (rx + lx) / 2;
  const oy = (ry + ly) / 2;
  const oz = (rz + lz) / 2;
  // Inputs are finite and the axes normalized, so this only guards overflow.
  if (!Number.isFinite(zx + zy + zz + ox + oy + oz + yx + yy + yz + scale)) return false;

  out.set(
    xx * scale, yx * scale, zx * scale, ox,
    xy * scale, yy * scale, zy * scale, oy,
    xz * scale, yz * scale, zz * scale, oz,
    0, 0, 0, 1,
  );
  info.scale = scale;
  info.zx = zx;
  info.zy = zy;
  info.zz = zz;
  return true;
}
