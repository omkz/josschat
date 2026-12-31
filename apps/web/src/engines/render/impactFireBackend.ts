/**
 * Three.js backend for the Fireball Impact fire (see `impactFire.ts`). One small
 * transparent WebGL 2 surface of `IMPACT_FIRE_WIDTH_PX` x `IMPACT_FIRE_HEIGHT_PX`, one
 * camera-filling quad with the Impact fire `ShaderMaterial`. Not exercised by Vitest (no
 * WebGL there).
 *
 * The quad covers the whole target panel (uv in [0, 1], y up). The fragment shader maps uv
 * through `impactSpace` (x scaled by `uAspect`, one unit = panel height), so the flames,
 * embers, burst and heat ring keep their shape on any panel although the surface is a
 * fixed 4:3.
 *
 * Output is premultiplied alpha written without blending onto a cleared target, as the 2D
 * canvas that copies it expects.
 */
import {
  Color,
  Mesh,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  SRGBColorSpace,
  WebGLRenderer,
  type IUniform,
} from 'three';
import { FIREBALL_RENDER } from './effects/fireballVisual';
import {
  IMPACT_FIRE_HEIGHT_PX,
  IMPACT_FIRE_WIDTH_PX,
  IMPACT_FLAME_BAND_MAX,
  IMPACT_FLAME_BAND_MIN,
  type ImpactFireBackend,
  type ImpactFireBackendEvents,
} from './impactFire';
import { acquireWebGL2Context } from './webgl';

/** Number of hashed sparks (design: about 24). */
export const IMPACT_EMBER_COUNT = 24;

const CONTEXT_ATTRIBUTES: WebGLContextAttributes = Object.freeze({
  alpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  powerPreference: 'low-power',
});

const glslFloat = (value: number): string => (Number.isInteger(value) ? `${value}.0` : `${value}`);

export const IMPACT_FIRE_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const IMPACT_FIRE_FRAGMENT_SHADER = /* glsl */ `
#define EMBER_COUNT ${IMPACT_EMBER_COUNT}
#define BAND_MIN ${glslFloat(IMPACT_FLAME_BAND_MIN)}
#define BAND_MAX ${glslFloat(IMPACT_FLAME_BAND_MAX)}
uniform float uTime;
uniform float uEnvelope;
uniform float uBurst;
uniform float uBurstProgress;
uniform float uFlicker;
uniform float uAspect;
uniform float uSeed;
uniform vec3 uHotColor;
uniform vec3 uMidColor;
uniform vec3 uEdgeColor;
varying vec2 vUv;

float hash11(float x) {
  return fract(sin(x * 127.1 + 311.7) * 43758.5453);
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
  return mix(
    mix(mix(hash31(i), hash31(i + vec3(1.0, 0.0, 0.0)), f.x),
        mix(hash31(i + vec3(0.0, 1.0, 0.0)), hash31(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
    mix(mix(hash31(i + vec3(0.0, 0.0, 1.0)), hash31(i + vec3(1.0, 0.0, 1.0)), f.x),
        mix(hash31(i + vec3(0.0, 1.0, 1.0)), hash31(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
    f.z
  );
}
float fbm(vec3 p) {
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += amp * valueNoise(p);
    p = p * 2.03 + vec3(3.1, 1.7, 5.3);
    amp *= 0.5;
  }
  return sum / 0.9375;
}
// Panel uv -> isotropic space: one unit is the panel height on both axes (impactFire.ts).
vec2 impactSpace(vec2 uv) {
  return vec2((uv.x - 0.5) * uAspect, uv.y);
}

void main() {
  vec2 p = impactSpace(vUv);
  float t = uTime;
  vec3 seed = vec3(uSeed * 37.0, uSeed * 11.0, uSeed * 23.0);

  // Flame band height per column: slow low-frequency noise, 25-30% of the panel height.
  float column = valueNoise(vec3(p.x * 2.2 + seed.x, t * 0.35, seed.y));
  float detail = valueNoise(vec3(p.x * 5.5 + seed.z, t * 0.8, 1.7));
  float bandH = mix(BAND_MIN, BAND_MAX, column) * (0.86 + 0.14 * detail);
  // The flames grow during the rise and sink while they fade.
  bandH *= 0.45 + 0.55 * uEnvelope;

  // Domain-warped fbm advected upward (noise space scrolls down, so features rise).
  vec3 q = vec3(p * 3.0, t * 0.45) + seed;
  vec2 warp = vec2(
    fbm(q + vec3(0.0, -t * 1.2, 0.0)),
    fbm(q + vec3(5.2, -t * 1.45, 1.3))
  ) - 0.5;
  float turb = fbm(vec3(p * vec2(4.2, 2.8) + warp * 1.25 + vec2(0.0, -t * 1.7), t * 0.55) + seed.zxy);

  float h = p.y / max(bandH, 1e-3);
  // Separate licks: narrow columns of rising noise push tongue tips up or pull them down.
  float licks = valueNoise(vec3(p.x * 9.0 + seed.y, p.y * 3.0 - t * 2.1, t * 0.5 + seed.z));
  float tongue = 1.0 - smoothstep(0.1, 1.0, h + (turb - 0.5) * 1.0 + (0.5 - licks) * 0.55);
  float bed = 1.0 - smoothstep(0.0, 0.18, h);
  float flame = clamp(tongue * (0.35 + 0.65 * turb) + bed * 0.12, 0.0, 1.0);

  // Temperature: hottest low in the licks, cooling toward the tips; noise keeps the base uneven.
  float temp = clamp(flame * (1.05 - 0.9 * h) * (0.8 + 0.35 * turb), 0.0, 1.0);
  vec3 color = mix(uEdgeColor * 0.55, uEdgeColor, smoothstep(0.05, 0.3, temp));
  color = mix(color, uMidColor, smoothstep(0.3, 0.68, temp));
  color = mix(color, uHotColor, smoothstep(0.82, 1.0, temp));
  float flameA = smoothstep(0.06, 0.5, flame) * uEnvelope;

  // Embers: hashed sparks rising with jitter, each with its own start and lifetime.
  float emberA = 0.0;
  for (int i = 0; i < EMBER_COUNT; i++) {
    float fi = float(i) + uSeed * 97.0;
    float life = mix(0.9, 1.7, hash11(fi * 1.31));
    float start = hash11(fi * 2.17) * 1.4;
    float age = (t - start) / life;
    if (age <= 0.0 || age >= 1.0) continue;
    vec2 pos = vec2(
      (hash11(fi * 3.73) - 0.5) * uAspect * 0.92,
      mix(0.03, 0.14, hash11(fi * 4.19)) + age * mix(0.22, 0.42, hash11(fi * 5.03))
    );
    pos.x += sin(t * mix(1.4, 2.8, hash11(fi * 6.11)) + fi) * 0.018 * age;
    vec2 d = p - pos;
    float r = mix(0.0035, 0.008, hash11(fi * 7.07));
    emberA += exp(-dot(d, d) / (r * r)) * (1.0 - age) * smoothstep(0.0, 0.12, age);
  }
  emberA = clamp(emberA * uEnvelope, 0.0, 1.0);

  // Burst at the panel centre (the arrival point): a radial flare and an expanding heat ring.
  vec2 c = p - vec2(0.0, 0.5);
  float dc = length(c);
  float flareR = 0.08 + 0.14 * uBurstProgress;
  float flare = exp(-(dc * dc) / (flareR * flareR)) * uBurst;
  float ringR = mix(0.05, 0.45, uBurstProgress);
  float ringW = 0.025 + 0.03 * uBurstProgress;
  float ringNoise = valueNoise(vec3(c * 6.0 + seed.xy, t * 2.0));
  float ring = exp(-pow((dc - ringR) / ringW, 2.0)) * uBurst * (0.7 + 0.3 * ringNoise);

  // Flames are opaque-ish light without extra glow; additive glow only for the burst and ember cores.
  vec3 rgb = color * flameA * uFlicker;
  float alpha = flameA;
  vec3 glow = uHotColor * flare + mix(uMidColor, uHotColor, 0.4) * ring * 0.75 + mix(uMidColor, uHotColor, emberA) * emberA;
  float glowA = clamp(flare + ring * 0.75 + emberA, 0.0, 1.0);
  rgb += glow;
  alpha = clamp(alpha + glowA * (1.0 - alpha), 0.0, 1.0);
  gl_FragColor = vec4(min(rgb, vec3(alpha)), alpha);
  #include <colorspace_fragment>
}
`;

interface ImpactUniforms {
  [uniform: string]: IUniform;
  uTime: IUniform<number>;
  uEnvelope: IUniform<number>;
  uBurst: IUniform<number>;
  uBurstProgress: IUniform<number>;
  uFlicker: IUniform<number>;
  uAspect: IUniform<number>;
  uSeed: IUniform<number>;
  uHotColor: IUniform<Color>;
  uMidColor: IUniform<Color>;
  uEdgeColor: IUniform<Color>;
}

/** Creates the shared surface. Throws when WebGL 2 or the renderer is unavailable. */
export function createThreeImpactFireBackend(events: ImpactFireBackendEvents): ImpactFireBackend {
  const canvas = document.createElement('canvas');
  canvas.width = IMPACT_FIRE_WIDTH_PX;
  canvas.height = IMPACT_FIRE_HEIGHT_PX;
  const context = acquireWebGL2Context<WebGL2RenderingContext>(canvas, CONTEXT_ATTRIBUTES);
  const renderer = new WebGLRenderer({ canvas, context });
  const geometry = new PlaneGeometry(2, 2);
  const uniforms: ImpactUniforms = {
    uTime: { value: 0 },
    uEnvelope: { value: 0 },
    uBurst: { value: 0 },
    uBurstProgress: { value: 0 },
    uFlicker: { value: 1 },
    uAspect: { value: IMPACT_FIRE_WIDTH_PX / IMPACT_FIRE_HEIGHT_PX },
    uSeed: { value: 0 },
    uHotColor: { value: new Color(FIREBALL_RENDER.HOT_COLOR) },
    uMidColor: { value: new Color(FIREBALL_RENDER.MID_COLOR) },
    uEdgeColor: { value: new Color(FIREBALL_RENDER.EDGE_COLOR) },
  };
  const material = new ShaderMaterial({
    name: 'FireballImpactFire',
    uniforms,
    vertexShader: IMPACT_FIRE_VERTEX_SHADER,
    fragmentShader: IMPACT_FIRE_FRAGMENT_SHADER,
    transparent: true,
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new Mesh(geometry, material);
  quad.frustumCulled = false;
  const scene = new Scene();
  scene.add(quad);
  const camera = new OrthographicCamera(-1, 1, 1, -1, -1, 1);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(1);
  renderer.setSize(IMPACT_FIRE_WIDTH_PX, IMPACT_FIRE_HEIGHT_PX, false);

  const onLost = (event: Event): void => {
    // Required so the browser may fire `webglcontextrestored`.
    event.preventDefault();
    events.lost();
  };
  const onRestored = (): void => events.restored();
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestored);

  return {
    source: canvas,
    render(values) {
      uniforms.uTime.value = values.time;
      uniforms.uEnvelope.value = values.envelope;
      uniforms.uBurst.value = values.burst;
      uniforms.uBurstProgress.value = values.burstProgress;
      uniforms.uFlicker.value = values.flicker;
      uniforms.uAspect.value = values.aspect;
      uniforms.uSeed.value = values.seed;
      renderer.render(scene, camera);
    },
    dispose() {
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
      scene.remove(quad);
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
