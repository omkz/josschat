/**
 * Pure CPU logic for the Ghost visual (Requirements 8.2, 8.7, 8.8, 8.10-8.12,
 * 14.6, 19.1, 19.6, 19.7). No Three.js and no clock: time comes in as
 * arguments, and per-tick functions write into caller-owned objects or typed
 * arrays so they allocate nothing.
 *
 * Two independent values drive every Ghost layer:
 * - `transition` (0 neutral .. 1 transformed): the Ghost FSM state, animated.
 * - `faceVisibility` (0 .. 1): whether face-anchored parts can be shown,
 *   from face availability with a short hold and a bounded fade.
 * `computeGhostLevels` turns them into per-layer intensities, including the
 * Ghost_Fallback_Grade levels used when no face is available.
 */
import { GHOST, type GhostContext } from "../../effects/ghost";
import type { CompositeSize } from "../coordinates";
import type { RenderEffectId, RenderLandmark } from "../effectVisual";
import { FACE_TOPOLOGY } from "./ghostTopology";

/** Named Ghost visual constants. PROVISIONAL values need Requirement 18 real-device tuning. */
export const GHOST_VISUAL = Object.freeze({
  /** Neutral -> transformed dissolve-in. PROVISIONAL */
  TRANSITION_IN_MS: 700,
  /** Transformed -> neutral dissolve-out. PROVISIONAL */
  TRANSITION_OUT_MS: 450,
  /** Under Reduced_Motion both directions are a plain opacity fade of this length (Requirement 8.8). PROVISIONAL */
  REDUCED_MOTION_FADE_MS: 200,
  /**
   * After a face result without a face, face-anchored parts keep their last
   * tracked pose this long before fading. Bridges one missed face inference
   * at the lowest tier cadence (8 Hz = 125 ms) so a single miss does not
   * flicker; during the hold the mesh is as old as it is between two normal
   * inferences. PROVISIONAL
   */
  FACE_HOLD_MS: 150,
  /** Fade-out after the hold. Must not exceed `GHOST.FADE_MS` (Requirement 8.7). PROVISIONAL */
  FACE_FADE_OUT_MS: 250,
  /** Fade-in when the face is tracked again (Requirement 8.12). */
  FACE_FADE_IN_MS: GHOST.FADE_MS,
  /**
   * When the face comes back after a gap and its centre moved more than this
   * fraction of the face width, face-anchored parts restart from 0 instead of
   * appearing at the new place mid-fade (Requirement 8.12). PROVISIONAL
   */
  REACQUIRE_JUMP_FRACTION: 0.25,
  /** Full-frame grade strength while the face is tracked (light, the face carries the look). PROVISIONAL */
  TRACKED_FRAME_GRADE: 0.35,
  /** Ghost_Fallback_Grade strength with no face: stronger frame grade, still below the face-anchored look. PROVISIONAL */
  FALLBACK_FRAME_GRADE: 0.6,
  /** Frame mist strength while the face is tracked. PROVISIONAL */
  TRACKED_FRAME_MIST: 0.2,
  /** Frame mist strength with no face (the Fallback_Grade's reduced-intensity aura). PROVISIONAL */
  FALLBACK_FRAME_MIST: 0.55,
  /** Shader animation speed multiplier under Reduced_Motion (Requirement 14.6). PROVISIONAL */
  REDUCED_MOTION_TIME_SCALE: 0.12,
  /** Shader time wraps at this period (seconds) to bound float32 precision loss; the noise jumps once per wrap. */
  TIME_WRAP_S: 3600,
  /** Retry delay after the topology data failed to load. */
  TOPOLOGY_RETRY_MS: 5000,
  /** Maximum aura ribbons (the `high` tier value). */
  MAX_AURA_RIBBONS: 3,
  /**
   * Intensity multiplier per visible ribbon count, so fewer ribbons on lower
   * tiers still read as an aura (Requirement 19.6). Index = ribbon count.
   */
  RIBBON_COMPENSATION: Object.freeze([0, 1.4, 1.15, 1] as const),
  /** Levels below this are treated as hidden (objects are not drawn). */
  VISIBLE_EPSILON: 1e-3,
  /**
   * Landmarks used for the head frame: forehead top and chin (height),
   * cheek extremes (width), eye outer corners (roll). MediaPipe face mesh indices.
   */
  HEAD: Object.freeze({ TOP: 10, CHIN: 152, LEFT_CHEEK: 234, RIGHT_CHEEK: 454, RIGHT_EYE_OUTER: 33, LEFT_EYE_OUTER: 263 }),
});

export interface GhostVisualState {
  /** Linear progress toward transformed, 0..1. */
  transition: number;
  /** Face-anchored visibility, 0..1. */
  faceVisibility: number;
  /** `nowMs` of the last tick with a usable face, or `-Infinity`. */
  lastFaceAtMs: number;
  /** Accumulated shader time in seconds (scaled under Reduced_Motion, wrapped). */
  motionTimeS: number;
}

export function createGhostVisualState(): GhostVisualState {
  return { transition: 0, faceVisibility: 0, lastFaceAtMs: Number.NEGATIVE_INFINITY, motionTimeS: 0 };
}

export function resetGhostVisualState(state: GhostVisualState): void {
  state.transition = 0;
  state.faceVisibility = 0;
  state.lastFaceAtMs = Number.NEGATIVE_INFINITY;
  state.motionTimeS = 0;
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

function safeDelta(deltaMs: number): number {
  return Number.isFinite(deltaMs) && deltaMs > 0 ? deltaMs : 0;
}

/** Smoothstep easing on 0..1. */
export function easeInOut(t: number): number {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
}

/** 1 while Ghost or Gesture_Mode is the Active_Effect and transformed, otherwise 0. */
export function ghostTransitionTarget(activeEffect: RenderEffectId | null, ghost: GhostContext | null): 0 | 1 {
  return (activeEffect === "ghost" || activeEffect === "gesture") && ghost !== null && ghost.state === "transformed" ? 1 : 0;
}

/** Moves `current` linearly toward `target` so a full 0..1 change takes `durationMs`. */
export function stepLinear(current: number, target: number, deltaMs: number, durationMs: number): number {
  const from = clamp01(current);
  const to = clamp01(target);
  if (from === to) return to;
  if (!(durationMs > 0)) return to;
  const step = safeDelta(deltaMs) / durationMs;
  return from < to ? Math.min(to, from + step) : Math.max(to, from - step);
}

/** Duration of a neutral/transformed change toward `target` (Requirement 8.8). */
export function ghostTransitionDurationMs(target: 0 | 1, reducedMotion: boolean): number {
  if (reducedMotion) return GHOST_VISUAL.REDUCED_MOTION_FADE_MS;
  return target === 1 ? GHOST_VISUAL.TRANSITION_IN_MS : GHOST_VISUAL.TRANSITION_OUT_MS;
}

export function stepGhostTransition(current: number, target: 0 | 1, deltaMs: number, reducedMotion: boolean): number {
  return stepLinear(current, target, deltaMs, ghostTransitionDurationMs(target, reducedMotion));
}

/**
 * Face-anchored visibility for this tick (Requirements 8.7, 8.11, 8.12).
 *
 * - Face available: fades in over `FACE_FADE_IN_MS`.
 * - Face unavailable for less than `FACE_HOLD_MS`: unchanged.
 * - Afterwards: fades out at `1 / FACE_FADE_OUT_MS` per ms and is also capped
 *   by a wall-clock ramp, so it reaches 0 no later than
 *   `lastFaceAtMs + FACE_HOLD_MS + FACE_FADE_OUT_MS` even when ticks are
 *   sparse and `deltaMs` is clamped.
 */
export function stepFaceVisibility(
  current: number,
  faceAvailable: boolean,
  nowMs: number,
  lastFaceAtMs: number,
  deltaMs: number,
): number {
  if (faceAvailable) return stepLinear(current, 1, deltaMs, GHOST_VISUAL.FACE_FADE_IN_MS);
  const sinceLossMs = nowMs - lastFaceAtMs;
  if (!(sinceLossMs >= GHOST_VISUAL.FACE_HOLD_MS)) {
    // Within the hold. `NaN` (bad clock) falls through to the fade below.
    if (sinceLossMs >= 0) return clamp01(current);
  }
  const cap = Number.isFinite(sinceLossMs)
    ? clamp01(1 - (sinceLossMs - GHOST_VISUAL.FACE_HOLD_MS) / GHOST_VISUAL.FACE_FADE_OUT_MS)
    : 0;
  return Math.min(stepLinear(current, 0, deltaMs, GHOST_VISUAL.FACE_FADE_OUT_MS), cap);
}

/** True when a reacquired face moved far enough that the face-anchored fade should restart from 0. */
export function shouldRestartFaceFade(
  previousCenterX: number,
  previousCenterY: number,
  centerX: number,
  centerY: number,
  faceWidth: number,
): boolean {
  if (!(faceWidth > 0)) return true;
  const distance = Math.hypot(centerX - previousCenterX, centerY - previousCenterY);
  if (!Number.isFinite(distance)) return true;
  return distance > GHOST_VISUAL.REACQUIRE_JUMP_FRACTION * faceWidth;
}

export interface GhostLevels {
  /** Eased transition passed to shaders as `uTransition` (drives the dissolve). */
  transition: number;
  /** Opacity of every face-anchored layer (mesh, wireframe, aura ribbons). */
  faceAnchored: number;
  /** Full-frame grade strength (multiply tint + vignette). */
  frameGrade: number;
  /** Full-frame mist strength (additive). */
  frameMist: number;
  /** 1 for the noise dissolve, 0 for a plain opacity change under Reduced_Motion. */
  dissolve: number;
  /** Whether the frame-level layers currently act as the Ghost_Fallback_Grade. */
  fallbackActive: boolean;
}

export function createGhostLevels(): GhostLevels {
  return { transition: 0, faceAnchored: 0, frameGrade: 0, frameMist: 0, dissolve: 1, fallbackActive: false };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Per-layer intensities (Requirements 8.8, 8.10, 8.11).
 *
 * The frame-level layers never depend on landmarks, so they keep animating
 * when the face model is missing. As `faceVisibility` drops they rise from
 * the light tracked levels to the Ghost_Fallback_Grade levels, which stay
 * below the full face-anchored look (reduced intensity).
 */
export function computeGhostLevels(
  transition: number,
  faceVisibility: number,
  reducedMotion: boolean,
  out: GhostLevels,
): GhostLevels {
  const t = reducedMotion ? clamp01(transition) : easeInOut(transition);
  const face = clamp01(faceVisibility);
  const missing = 1 - face;
  out.transition = t;
  out.faceAnchored = t * face;
  out.frameGrade = t * lerp(GHOST_VISUAL.TRACKED_FRAME_GRADE, GHOST_VISUAL.FALLBACK_FRAME_GRADE, missing);
  out.frameMist = t * lerp(GHOST_VISUAL.TRACKED_FRAME_MIST, GHOST_VISUAL.FALLBACK_FRAME_MIST, missing);
  out.dissolve = reducedMotion ? 0 : 1;
  out.fallbackActive = t > GHOST_VISUAL.VISIBLE_EPSILON && face < 1;
  return out;
}

/** Visible aura ribbons for a tier value: at least 1 (the aura is never removed), at most `MAX_AURA_RIBBONS`. */
export function auraRibbonCount(tierRibbons: number): number {
  if (!Number.isFinite(tierRibbons)) return 1;
  return Math.min(GHOST_VISUAL.MAX_AURA_RIBBONS, Math.max(1, Math.round(tierRibbons)));
}

export function ribbonCompensation(count: number): number {
  return GHOST_VISUAL.RIBBON_COMPENSATION[auraRibbonCount(count)] ?? 1;
}

/** Advances shader time; slowed under Reduced_Motion and wrapped at `TIME_WRAP_S`. */
export function advanceGhostTime(timeS: number, deltaMs: number, reducedMotion: boolean): number {
  const scale = reducedMotion ? GHOST_VISUAL.REDUCED_MOTION_TIME_SCALE : 1;
  const next = (Number.isFinite(timeS) ? timeS : 0) + (safeDelta(deltaMs) / 1000) * scale;
  return next >= GHOST_VISUAL.TIME_WRAP_S ? next % GHOST_VISUAL.TIME_WRAP_S : next;
}

/**
 * True when `points` is a full, finite 478-point face. Anything else is
 * treated as "no face" so no geometry is drawn from partial data.
 */
export function isUsableFace(points: readonly RenderLandmark[] | null): points is readonly RenderLandmark[] {
  if (points === null || points.length < FACE_TOPOLOGY.VERTEX_COUNT) return false;
  for (let i = 0; i < FACE_TOPOLOGY.VERTEX_COUNT; i++) {
    const p = points[i];
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
    if (p.z !== undefined && !Number.isFinite(p.z)) return false;
  }
  return true;
}

/**
 * Writes landmark positions into `positions` (3 floats per vertex) in scene
 * units: x right, y up (`normalizedToScene`), z toward the camera. MediaPipe
 * z is depth with roughly the scale of x (smaller is closer), so scene
 * `z = -z * width`. Call only with a face accepted by `isUsableFace`.
 */
export function writeFacePositions(points: readonly RenderLandmark[], size: CompositeSize, positions: Float32Array): void {
  const count = Math.min(FACE_TOPOLOGY.VERTEX_COUNT, Math.floor(positions.length / 3));
  for (let i = 0; i < count; i++) {
    const p = points[i];
    if (!p) continue;
    positions[i * 3] = p.x * size.width;
    positions[i * 3 + 1] = (1 - p.y) * size.height;
    positions[i * 3 + 2] = -(p.z ?? 0) * size.width;
  }
}

function addNormal(normals: Float32Array, offset: number, x: number, y: number, z: number): void {
  normals[offset] = (normals[offset] ?? 0) + x;
  normals[offset + 1] = (normals[offset + 1] ?? 0) + y;
  normals[offset + 2] = (normals[offset + 2] ?? 0) + z;
}

/**
 * Area-weighted vertex normals for an indexed triangle mesh, written in place
 * (the Three.js helper allocates temporaries per call). Vertices with no
 * triangle get `(0, 0, 1)`.
 */
export function computeVertexNormals(positions: Float32Array, triangles: Uint16Array, normals: Float32Array): void {
  normals.fill(0);
  for (let t = 0; t + 2 < triangles.length; t += 3) {
    const a = (triangles[t] ?? 0) * 3;
    const b = (triangles[t + 1] ?? 0) * 3;
    const c = (triangles[t + 2] ?? 0) * 3;
    const ax = positions[a] ?? 0;
    const ay = positions[a + 1] ?? 0;
    const az = positions[a + 2] ?? 0;
    const e1x = (positions[b] ?? 0) - ax;
    const e1y = (positions[b + 1] ?? 0) - ay;
    const e1z = (positions[b + 2] ?? 0) - az;
    const e2x = (positions[c] ?? 0) - ax;
    const e2y = (positions[c + 1] ?? 0) - ay;
    const e2z = (positions[c + 2] ?? 0) - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    addNormal(normals, a, nx, ny, nz);
    addNormal(normals, b, nx, ny, nz);
    addNormal(normals, c, nx, ny, nz);
  }
  for (let v = 0; v + 2 < normals.length; v += 3) {
    const x = normals[v] ?? 0;
    const y = normals[v + 1] ?? 0;
    const z = normals[v + 2] ?? 0;
    const length = Math.hypot(x, y, z);
    if (length > 0 && Number.isFinite(length)) {
      normals[v] = x / length;
      normals[v + 1] = y / length;
      normals[v + 2] = z / length;
    } else {
      normals[v] = 0;
      normals[v + 1] = 0;
      normals[v + 2] = 1;
    }
  }
}

/** Head placement in scene units, derived from landmarks each tick. */
export interface HeadFrame {
  centerX: number;
  centerY: number;
  /** Cheek to cheek. */
  width: number;
  /** Forehead top to chin. */
  height: number;
  /** In-plane rotation in radians (scene space, counter-clockwise positive). */
  roll: number;
}

export function createHeadFrame(): HeadFrame {
  return { centerX: 0, centerY: 0, width: 0, height: 0, roll: 0 };
}

/**
 * Computes the head frame from scene-space positions written by
 * `writeFacePositions`. Returns false (and leaves `out` unchanged) when the
 * face is degenerate. Roll comes from the eye outer corners: landmark 33 is
 * the subject's right eye, on the left of the unmirrored frame, so the
 * vector 33 -> 263 points along +x for an upright head.
 */
export function computeHeadFrame(positions: Float32Array, out: HeadFrame): boolean {
  const H = GHOST_VISUAL.HEAD;
  const topX = coordinate(positions, H.TOP, 0);
  const topY = coordinate(positions, H.TOP, 1);
  const chinX = coordinate(positions, H.CHIN, 0);
  const chinY = coordinate(positions, H.CHIN, 1);
  const width = Math.hypot(
    coordinate(positions, H.RIGHT_CHEEK, 0) - coordinate(positions, H.LEFT_CHEEK, 0),
    coordinate(positions, H.RIGHT_CHEEK, 1) - coordinate(positions, H.LEFT_CHEEK, 1),
  );
  const height = Math.hypot(topX - chinX, topY - chinY);
  const eyeX = coordinate(positions, H.LEFT_EYE_OUTER, 0) - coordinate(positions, H.RIGHT_EYE_OUTER, 0);
  const eyeY = coordinate(positions, H.LEFT_EYE_OUTER, 1) - coordinate(positions, H.RIGHT_EYE_OUTER, 1);
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width + height + eyeX + eyeY)) return false;
  if (eyeX === 0 && eyeY === 0) return false;
  out.centerX = (topX + chinX) / 2;
  out.centerY = (topY + chinY) / 2;
  out.width = width;
  out.height = height;
  out.roll = Math.atan2(eyeY, eyeX);
  return true;
}

function coordinate(positions: Float32Array, vertex: number, axis: 0 | 1): number {
  return positions[vertex * 3 + axis] ?? 0;
}
