/**
 * GLSL for the Ghost visual (design: Ghost rendering; Requirements 8.3, 8.8,
 * 8.10, 19.1, 19.4, 19.6, 19.7). Original procedural shaders, no textures.
 *
 * The camera frame is not available to Effect visuals, so the Ghost alters
 * the video with blending instead of sampling it:
 * - "Pallor" passes multiply the frame (`dst * src`): a cold, pale tint on
 *   the face with hollow eye sockets, and a cold full-frame grade with an
 *   animated vignette (Ghost_Fallback_Grade).
 * - "Glow" passes add light (`dst + src`): fresnel rim, drifting inner
 *   shimmer, glowing iris cores, the faint wireframe, aura ribbons and the
 *   frame mist.
 * Both keep the destination alpha.
 *
 * Shared inputs: `uTime` (already slowed under Reduced_Motion), `uOctaves`
 * (fBm octaves from the quality tier, Requirement 19.6), `uTransition`
 * (eased 0..1) and `uDissolve` (1 = noise dissolve, 0 = plain opacity change
 * under Reduced_Motion, Requirement 8.8).
 *
 * Written against Three.js `ShaderMaterial` conventions: Three.js prepends
 * the GLSL ES 3.0 compatibility defines, precision, the built-in matrices
 * and the `position`/`normal`/`uv` attributes.
 */

/** Upper bound of the fBm loop; `uOctaves` is clamped to it in the material. */
export const GHOST_MAX_NOISE_OCTAVES = 3;

const NOISE_GLSL = /* glsl */ `
#define MAX_OCTAVES ${GHOST_MAX_NOISE_OCTAVES}
#define REVEAL_SOFTNESS 0.18

// Integer lattice hash -> [0, 1].
float ghostHash(ivec3 cell) {
  uvec3 q = uvec3(cell);
  uint h = q.x * 0x8da6b343u ^ q.y * 0xd8163841u ^ q.z * 0xcb1ab31fu;
  h ^= h >> 15u;
  h *= 0x2c1b3c6du;
  h ^= h >> 12u;
  h *= 0x297a2d39u;
  h ^= h >> 15u;
  return float(h) * (1.0 / 4294967295.0);
}

// Quintic-interpolated value noise -> [-1, 1].
float ghostNoise(vec3 p) {
  vec3 fl = floor(p);
  ivec3 i = ivec3(fl);
  vec3 f = p - fl;
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float x00 = mix(ghostHash(i), ghostHash(i + ivec3(1, 0, 0)), u.x);
  float x10 = mix(ghostHash(i + ivec3(0, 1, 0)), ghostHash(i + ivec3(1, 1, 0)), u.x);
  float x01 = mix(ghostHash(i + ivec3(0, 0, 1)), ghostHash(i + ivec3(1, 0, 1)), u.x);
  float x11 = mix(ghostHash(i + ivec3(0, 1, 1)), ghostHash(i + ivec3(1, 1, 1)), u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z) * 2.0 - 1.0;
}

// fBm normalized by its total amplitude, so fewer octaves keep the same range.
float ghostFbm(vec3 p, float octaves) {
  float sum = 0.0;
  float amplitude = 0.5;
  float norm = 0.0;
  for (int k = 0; k < MAX_OCTAVES; k++) {
    if (float(k) >= octaves) break;
    sum += amplitude * ghostNoise(p);
    norm += amplitude;
    p = p * 2.03 + vec3(19.7, 7.3, 3.1);
    amplitude *= 0.5;
  }
  return norm > 0.0 ? sum / norm : 0.0;
}

// x: reveal factor, y: bright band at the dissolve front.
// t = 0 hides everything and t = 1 shows everything for any n01 in [0, 1].
vec2 ghostReveal(float n01, float t, float dissolve) {
  float front = t * (1.0 + 2.0 * REVEAL_SOFTNESS) - REVEAL_SOFTNESS;
  float revealed = smoothstep(n01 - REVEAL_SOFTNESS, n01, front);
  float band = revealed * (1.0 - revealed) * 4.0;
  return vec2(mix(t, revealed, dissolve), band * dissolve);
}
`;

const SHARED_UNIFORMS_GLSL = /* glsl */ `
uniform float uTime;
uniform float uOctaves;
uniform float uTransition;
uniform float uDissolve;
`;

/** Face mesh: per-vertex mask, facing term and face-relative noise coordinates. */
export const GHOST_FACE_VERTEX_SHADER = /* glsl */ `
attribute vec3 aMask;
uniform vec2 uFaceCenter;
uniform float uNoiseScale;
varying vec3 vMask;
varying float vFacing;
varying vec2 vPlane;
void main() {
  vMask = aMask;
  vec3 n = normalize(normalMatrix * normal);
  // Orthographic camera looking down -z: |n.z| is the facing term, independent of winding.
  vFacing = abs(n.z);
  vPlane = (position.xy - uFaceCenter) * uNoiseScale;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/** Multiply pass on the face: cold pallor, mottling, hollow sockets, sunken silhouette. */
export const GHOST_PALLOR_FRAGMENT_SHADER = /* glsl */ `
${SHARED_UNIFORMS_GLSL}
uniform float uVisibility;
uniform vec3 uPallor;
varying vec3 vMask;
varying float vFacing;
varying vec2 vPlane;
${NOISE_GLSL}
void main() {
  float n = ghostFbm(vec3(vPlane * 3.0, uTime * 0.2), uOctaves);
  vec2 reveal = ghostReveal(n * 0.5 + 0.5, uTransition, uDissolve);
  float amount = reveal.x * uVisibility * smoothstep(0.0, 1.0, vMask.z);
  vec3 tint = uPallor * (0.93 + 0.07 * n);
  tint *= 1.0 - 0.68 * vMask.x;
  tint *= mix(0.84, 1.0, smoothstep(0.25, 0.85, vFacing));
  gl_FragColor = vec4(mix(vec3(1.0), tint, amount), 1.0);
}
`;

/** Additive pass on the face: fresnel rim, drifting shimmer, iris glow, dissolve front. */
export const GHOST_GLOW_FRAGMENT_SHADER = /* glsl */ `
${SHARED_UNIFORMS_GLSL}
uniform float uVisibility;
uniform float uFlicker;
uniform vec3 uGlowColor;
uniform vec3 uEyeColor;
varying vec3 vMask;
varying float vFacing;
varying vec2 vPlane;
${NOISE_GLSL}
void main() {
  float n = ghostFbm(vec3(vPlane * 3.0, uTime * 0.2), uOctaves);
  vec2 reveal = ghostReveal(n * 0.5 + 0.5, uTransition, uDissolve);
  float rim = pow(1.0 - smoothstep(0.2, 0.95, vFacing), 1.5);
  float drift = ghostFbm(vec3(vPlane * 5.0 + vec2(0.0, -uTime * 0.35), uTime * 0.3 + 11.0), uOctaves) * 0.5 + 0.5;
  vec3 color = uGlowColor * (rim * 0.5 + drift * drift * 0.09);
  float core = vMask.y * vMask.y * vMask.y;
  float flicker = 1.0 - uFlicker * 0.18 * (0.5 + 0.5 * sin(uTime * 6.3 + n * 5.0));
  color += uEyeColor * core * 0.9 * flicker;
  color += uGlowColor * reveal.y * 0.6;
  color *= reveal.x * uVisibility * smoothstep(0.0, 1.0, vMask.z);
  gl_FragColor = vec4(color, 1.0);
}
`;

/** Wireframe: same vertices, no normals needed. */
export const GHOST_WIRE_VERTEX_SHADER = /* glsl */ `
attribute vec3 aMask;
uniform vec2 uFaceCenter;
uniform float uNoiseScale;
varying vec3 vMask;
varying vec2 vPlane;
void main() {
  vMask = aMask;
  vPlane = (position.xy - uFaceCenter) * uNoiseScale;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/** Additive faint mesh lines with a slow travelling pulse, dimmed over the eye sockets. */
export const GHOST_WIRE_FRAGMENT_SHADER = /* glsl */ `
${SHARED_UNIFORMS_GLSL}
uniform float uVisibility;
uniform vec3 uLineColor;
varying vec3 vMask;
varying vec2 vPlane;
${NOISE_GLSL}
void main() {
  float n = ghostFbm(vec3(vPlane * 3.0, uTime * 0.2), uOctaves);
  vec2 reveal = ghostReveal(n * 0.5 + 0.5, uTransition, uDissolve);
  float pulse = ghostFbm(vec3(vPlane * 1.6 + vec2(0.0, -uTime * 0.25), uTime * 0.15 + 5.0), uOctaves) * 0.5 + 0.5;
  float strength = 0.10 + 0.22 * smoothstep(0.45, 0.85, pulse);
  strength *= reveal.x * uVisibility * smoothstep(0.0, 1.0, vMask.z) * (1.0 - 0.7 * vMask.x);
  gl_FragColor = vec4(uLineColor * strength, 1.0);
}
`;

/** Plain quad with UVs: aura ribbons and the full-frame layers. */
export const GHOST_QUAD_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/**
 * Additive aura ribbon around the head. The quad is sized from the head
 * frame so the face edge sits near r = 0.5; the halo starts just outside it,
 * reaches higher above the head and rises through scrolling noise. Each
 * ribbon has its own seed, speed and colours for a layered look.
 */
export const GHOST_AURA_FRAGMENT_SHADER = /* glsl */ `
${SHARED_UNIFORMS_GLSL}
uniform float uIntensity;
uniform float uSpeed;
uniform float uSeed;
uniform vec3 uColorA;
uniform vec3 uColorB;
varying vec2 vUv;
${NOISE_GLSL}
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  // Grows outward while transforming; static under Reduced_Motion.
  p /= mix(1.0, mix(0.72, 1.0, uTransition), uDissolve);
  float r = length(p);
  float n = ghostFbm(vec3(p * 2.6 + vec2(0.0, -uTime * uSpeed), uTime * 0.15 + uSeed), uOctaves);
  float n01 = n * 0.5 + 0.5;
  float inner = smoothstep(0.40, 0.56, r + n * 0.10);
  float outer = 1.0 - smoothstep(0.55, 0.98, r + n * 0.30 - max(p.y, 0.0) * 0.25);
  float wisps = smoothstep(0.35, 0.85, n01);
  float above = mix(0.55, 1.0, smoothstep(-0.5, 0.6, p.y));
  vec2 border = abs(vUv * 2.0 - 1.0);
  float frame = 1.0 - smoothstep(0.88, 1.0, max(border.x, border.y));
  float strength = inner * outer * mix(0.35, 1.0, wisps) * above * frame * uIntensity;
  gl_FragColor = vec4(mix(uColorA, uColorB, wisps) * strength, 1.0);
}
`;

/** Multiply full-frame grade: cold tint plus a vignette whose edge breathes with noise. */
export const GHOST_GRADE_FRAGMENT_SHADER = /* glsl */ `
${SHARED_UNIFORMS_GLSL}
uniform float uLevel;
uniform float uAspect;
uniform vec3 uTint;
varying vec2 vUv;
${NOISE_GLSL}
void main() {
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
  float r = length(p) / (0.5 * length(vec2(uAspect, 1.0)));
  vec2 dir = p / max(length(p), 1e-4);
  float wobble = ghostFbm(vec3(dir * 1.5, uTime * 0.12), uOctaves) * 0.08;
  float vignette = smoothstep(0.45, 1.05, r + wobble);
  vec3 tint = uTint * (1.0 - 0.6 * vignette);
  gl_FragColor = vec4(mix(vec3(1.0), tint, uLevel), 1.0);
}
`;

/** Additive full-frame mist rising from the lower edge and the corners. */
export const GHOST_MIST_FRAGMENT_SHADER = /* glsl */ `
${SHARED_UNIFORMS_GLSL}
uniform float uLevel;
uniform float uAspect;
uniform vec3 uMistColor;
varying vec2 vUv;
${NOISE_GLSL}
void main() {
  vec2 q = vec2(vUv.x * uAspect, vUv.y);
  float n = ghostFbm(vec3(q * 2.2 + vec2(0.0, -uTime * 0.05), uTime * 0.07), uOctaves) * 0.5 + 0.5;
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
  float r = length(p) / (0.5 * length(vec2(uAspect, 1.0)));
  float weight = smoothstep(0.35, 1.0, r) + (1.0 - smoothstep(0.0, 0.45, vUv.y)) * 0.6;
  float mist = smoothstep(0.45, 0.9, n) * weight;
  gl_FragColor = vec4(uMistColor * mist * uLevel * 0.35, 1.0);
}
`;
