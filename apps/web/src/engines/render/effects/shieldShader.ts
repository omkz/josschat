/**
 * GLSL for the Shield energy field (design: Shield rendering; Requirements
 * 19.3, 19.4, 19.6, 19.7). Original procedural shader, no textures.
 *
 * - Hex cells: standard axial hex-cell function evaluated on the sphere's
 *   angular coordinates, so cells compress toward the rim and read as a dome.
 * - Surface detail: value-noise fBm with `uOctaves` octaves (quality tier
 *   lowers it, Requirement 19.6) plus a slow per-cell pulse.
 * - Fresnel rim: view-space normal facing term brightens the silhouette.
 * - Activation: `uActivation` (0..1) moves a radial dissolve threshold
 *   through the same noise, growing from the centre on raise and shrinking
 *   on lower. `uDissolve` = 0 (Reduced_Motion) replaces it with a plain
 *   opacity fade.
 *
 * Written against Three.js `ShaderMaterial` conventions: Three.js prepends
 * the GLSL ES 3.0 compatibility defines, the built-in matrices and the
 * `position`/`normal` attributes.
 */

/** Upper bound of the fBm loop; `uOctaves` is clamped to it in the material. */
export const SHIELD_MAX_NOISE_OCTAVES = 3;

export const SHIELD_VERTEX_SHADER = /* glsl */ `
varying vec3 vObj;
varying vec3 vNormalView;

void main() {
  vObj = normalize(position);
  vNormalView = normalize(normalMatrix * normal);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const SHIELD_FRAGMENT_SHADER = /* glsl */ `
#define MAX_OCTAVES ${SHIELD_MAX_NOISE_OCTAVES}
#define TAU 6.28318530718

uniform float uTime;
uniform float uActivation;
uniform float uDissolve;
uniform int uOctaves;
uniform vec3 uCoreColor;
uniform vec3 uEdgeColor;
uniform vec3 uRimColor;

varying vec3 vObj;
varying vec3 vNormalView;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float hash31(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

float valueNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash31(i);
  float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash31(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z
  );
}

float fbm(vec3 p) {
  float sum = 0.0;
  float norm = 0.0;
  float amp = 0.5;
  for (int i = 0; i < MAX_OCTAVES; i++) {
    if (i >= uOctaves) break;
    sum += amp * valueNoise(p);
    norm += amp;
    p = p * 2.03 + vec3(1.7, 9.2, 3.1);
    amp *= 0.5;
  }
  return sum / max(norm, 1e-4);
}

// Axial hex-cell decomposition: xy = offset from cell centre, zw = cell id.
vec4 hexCell(vec2 uv) {
  const vec2 r = vec2(1.0, 1.7320508);
  vec2 h = r * 0.5;
  vec2 a = mod(uv, r) - h;
  vec2 b = mod(uv - h, r) - h;
  vec2 gv = dot(a, a) < dot(b, b) ? a : b;
  return vec4(gv, uv - gv);
}

// 0 at the cell centre, 0.5 on the cell border.
float hexDist(vec2 p) {
  p = abs(p);
  return max(dot(p, vec2(0.5, 0.8660254)), p.x);
}

void main() {
  vec3 n = normalize(vNormalView);
  float facing = clamp(n.z, 0.0, 1.0);
  float fresnel = pow(1.0 - facing, 2.5);

  // Angular coordinates on the front hemisphere.
  vec2 sph = asin(clamp(vObj.xy, -0.999, 0.999));
  vec4 cell = hexCell(sph * 4.0);
  float d = hexDist(cell.xy);
  float border = smoothstep(0.40, 0.49, d);

  float t = uTime;
  float surface = fbm(vec3(vObj.xy * 2.5, t * 0.35));
  float pulse = 0.5 + 0.5 * sin(t * (TAU / 4.0) + hash21(cell.zw) * TAU);
  float cellGlow = mix(0.12, 0.55, surface) * mix(0.55, 1.0, pulse);

  // Radial dissolve threshold driven by uActivation, edged by static noise.
  float field = length(vObj.xy) * 0.65 + fbm(vec3(vObj.xy * 3.1, 7.3)) * 0.35;
  const float band = 0.06;
  float threshold = uActivation * (1.0 + 2.0 * band);
  float dissolveMask = 1.0 - smoothstep(threshold - band, threshold, field);
  float dissolveEdge = (smoothstep(threshold - 2.0 * band, threshold - band, field) - smoothstep(threshold - band, threshold, field))
    * step(uActivation, 0.999);
  float mask = mix(uActivation, dissolveMask, uDissolve);
  float edgeGlow = max(dissolveEdge, 0.0) * uDissolve;

  vec3 color = uCoreColor * cellGlow
    + uEdgeColor * border * mix(0.45, 0.9, pulse)
    + uRimColor * fresnel * 1.2
    + uEdgeColor * edgeGlow * 1.6;
  float alpha = clamp(0.08 + cellGlow * 0.25 + border * 0.4 + fresnel * 0.7 + edgeGlow, 0.0, 1.0) * mask;

  gl_FragColor = vec4(color, alpha);
  #include <colorspace_fragment>
}
`;
