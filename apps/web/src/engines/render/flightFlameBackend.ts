/**
 * Three.js backend for the shared flight flame (see `flightFlame.ts`). One small transparent
 * WebGL 2 surface, one camera-filling quad with the unmodified Spell core `ShaderMaterial`
 * sources and palette. Not exercised by Vitest (no WebGL there).
 *
 * Blending: the Spell uses additive blending over an opaque composite. Here the surface must
 * keep alpha so it can be copied onto a transparent 2D canvas, so the colour term keeps the
 * Spell's `SRC_ALPHA, ONE` and the alpha term accumulates as `ONE, ONE_MINUS_SRC_ALPHA`.
 * Against a cleared (0,0,0,0) target this yields colour `rgb * alpha` (premultiplied, as the
 * canvas expects) and coverage `alpha`.
 */
import {
  AddEquation,
  Color,
  CustomBlending,
  Mesh,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  SrcAlphaFactor,
  SRGBColorSpace,
  WebGLRenderer,
  type IUniform,
} from 'three';
import { FIREBALL_RENDER } from './effects/fireballVisual';
import { FIREBALL_CORE_FRAGMENT_SHADER, FIREBALL_CORE_VERTEX_SHADER } from './effects/fireballShader';
import { FLIGHT_FLAME_RESOLUTION_PX, type FlameBackend, type FlameBackendEvents } from './flightFlame';
import { acquireWebGL2Context } from './webgl';

const CONTEXT_ATTRIBUTES: WebGLContextAttributes = Object.freeze({
  alpha: true,
  antialias: false,
  depth: false,
  stencil: false,
  premultipliedAlpha: true,
  preserveDrawingBuffer: false,
  powerPreference: 'low-power',
});

interface CoreUniforms {
  [uniform: string]: IUniform;
  uTime: IUniform<number>;
  uSize: IUniform<number>;
  uIntensity: IUniform<number>;
  uSwirl: IUniform<number>;
  uOpacity: IUniform<number>;
  uOctaves: IUniform<number>;
  uHotColor: IUniform<Color>;
  uMidColor: IUniform<Color>;
  uEdgeColor: IUniform<Color>;
}

/** Creates the shared surface. Throws when WebGL 2 or the renderer is unavailable. */
export function createThreeFlameBackend(events: FlameBackendEvents): FlameBackend {
  const canvas = document.createElement('canvas');
  canvas.width = FLIGHT_FLAME_RESOLUTION_PX;
  canvas.height = FLIGHT_FLAME_RESOLUTION_PX;
  const context = acquireWebGL2Context<WebGL2RenderingContext>(canvas, CONTEXT_ATTRIBUTES);
  const renderer = new WebGLRenderer({ canvas, context });
  const geometry = new PlaneGeometry(2, 2);
  const uniforms: CoreUniforms = {
    uTime: { value: 0 },
    uSize: { value: FIREBALL_RENDER.BODY_SIZE_MAX },
    uIntensity: { value: 1 },
    uSwirl: { value: 0 },
    uOpacity: { value: 1 },
    uOctaves: { value: 3 },
    uHotColor: { value: new Color(FIREBALL_RENDER.HOT_COLOR) },
    uMidColor: { value: new Color(FIREBALL_RENDER.MID_COLOR) },
    uEdgeColor: { value: new Color(FIREBALL_RENDER.EDGE_COLOR) },
  };
  const material = new ShaderMaterial({
    name: 'FlightFlameCore',
    uniforms,
    vertexShader: FIREBALL_CORE_VERTEX_SHADER,
    fragmentShader: FIREBALL_CORE_FRAGMENT_SHADER,
    transparent: true,
    blending: CustomBlending,
    blendEquation: AddEquation,
    blendSrc: SrcAlphaFactor,
    blendDst: OneFactor,
    blendSrcAlpha: OneFactor,
    blendDstAlpha: OneMinusSrcAlphaFactor,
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
  renderer.setSize(FLIGHT_FLAME_RESOLUTION_PX, FLIGHT_FLAME_RESOLUTION_PX, false);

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
      uniforms.uSwirl.value = values.swirl;
      uniforms.uSize.value = values.size;
      uniforms.uIntensity.value = values.intensity;
      uniforms.uOctaves.value = values.octaves;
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
