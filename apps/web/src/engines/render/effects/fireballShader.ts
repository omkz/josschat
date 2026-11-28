/**
 * GLSL for the Fireball visual (design: Fireball rendering; Requirements
 * 19.2, 19.4, 19.6, 19.7). Original procedural shaders, no textures.
 *
 * - Flame core: a camera-facing quad (the orthographic camera looks down -z,
 *   so an unrotated quad is always billboarded). The fragment shader builds a
 *   radial flame from domain-warped value-noise fBm with `uOctaves` octaves,
 *   biased upward (scene y is up) so tongues lick above the core, and
 *   colour-ramps white-hot centre -> amber -> deep red edge. `uSize` widens
 *   the flame body, `uIntensity` brightens it, `uSwirl` rotates the noise
 *   domain. Additive blending makes it read as emitted light.
 * - Embers: `Points` with per-vertex `aSize` and `aAlpha`; soft round sprite.
 * - Trail: a triangle-strip ribbon with per-vertex `aAlpha` and `aSide`
 *   (-1/+1 across the ribbon) for a soft edge.
 *
 * Written against Three.js `ShaderMaterial` conventions: Three.js prepends
 * the built-in matrices and the `position`/`uv` attributes.
 */

/** Upper bound of the fBm loop; `uOctaves` is clamped to it in the material. */
export const FIREBALL_MAX_NOISE_OCTAVES = 3;

export const FIREBALL_CORE_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;

void main() {
  vUv = uv * 2.0 - 1.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const FIREBALL_CORE_FRAGMENT_SHADER = /* glsl */ `
#define MAX_OCTAVES ${FIREBALL_MAX_NOISE_OCTAVES}

uniform float uTime;
uniform float uSize;
uniform float uIntensity;
uniform float uSwirl;
uniform float uOpacity;
uniform int uOctaves;
uniform vec3 uHotColor;
uniform vec3 uMidColor;
uniform vec3 uEdgeColor;

varying vec2 vUv;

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
    p = p * 2.07 + vec3(3.1, 1.7, 5.3);
    amp *= 0.5;
  }
  return sum / max(norm, 1e-4);
}

void main() {
  // vUv spans [-1, 1]; the flame body radius is uSize of that span.
  vec2 p = vUv / max(uSize, 1e-3);
  float c = cos(uSwirl);
  float s = sin(uSwirl);
  vec2 q = mat2(c, -s, s, c) * p;
  float t = uTime;
  // Domain warp, scrolling downward in noise space so features rise.
  vec2 warp = vec2(
    fbm(vec3(q * 1.8 + vec2(0.0, -t * 1.1), t * 0.4)),
    fbm(vec3(q * 1.8 + vec2(5.2, -t * 1.3), t * 0.4 + 2.0))
  ) - 0.5;
  float turb = fbm(vec3(q * 2.6 + warp * 1.4 + vec2(0.0, -t * 1.6), t * 0.6));
  // Stretch the field upward so tongues reach above the core.
  vec2 shaped = vec2(p.x, p.y > 0.0 ? p.y * 0.62 : p.y * 1.08);
  float r = length(shaped) + (turb - 0.5) * 0.55;
  float body = 1.0 - smoothstep(0.55, 1.0, r);
  float core = 1.0 - smoothstep(0.0, 0.42, length(p) + (turb - 0.5) * 0.2);
  float heat = clamp(core * 0.85 + body * turb * 0.9, 0.0, 1.0);
  vec3 color = mix(uEdgeColor, uMidColor, smoothstep(0.15, 0.6, heat));
  color = mix(color, uHotColor, smoothstep(0.62, 0.95, heat));
  // Soft outer glow so the flame sits in light rather than on a hard cutout.
  float glow = exp(-2.6 * length(p)) * 0.35;
  float alpha = clamp(body * (0.35 + 0.65 * heat) + glow, 0.0, 1.0) * uOpacity;
  gl_FragColor = vec4(color * uIntensity * alpha, alpha);
  #include <colorspace_fragment>
}
`;

export const FIREBALL_EMBER_VERTEX_SHADER = /* glsl */ `
attribute float aSize;
attribute float aAlpha;
varying float vAlpha;

void main() {
  vAlpha = aAlpha;
  gl_PointSize = aSize;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const FIREBALL_EMBER_FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uHotColor;
uniform vec3 uEdgeColor;
varying float vAlpha;

void main() {
  vec2 d = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(d, d);
  if (r2 > 1.0) discard;
  float fall = 1.0 - r2;
  float a = fall * fall * vAlpha;
  vec3 color = mix(uEdgeColor, uHotColor, fall * vAlpha);
  gl_FragColor = vec4(color * a, a);
  #include <colorspace_fragment>
}
`;

export const FIREBALL_TRAIL_VERTEX_SHADER = /* glsl */ `
attribute float aAlpha;
attribute float aSide;
varying float vAlpha;
varying float vSide;

void main() {
  vAlpha = aAlpha;
  vSide = aSide;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const FIREBALL_TRAIL_FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uHotColor;
uniform vec3 uEdgeColor;
varying float vAlpha;
varying float vSide;

void main() {
  float edge = 1.0 - vSide * vSide;
  float a = edge * vAlpha;
  vec3 color = mix(uEdgeColor, uHotColor, edge * vAlpha);
  gl_FragColor = vec4(color * a, a);
  #include <colorspace_fragment>
}
`;
