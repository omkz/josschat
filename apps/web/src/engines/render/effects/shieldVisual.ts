/**
 * Shield Effect visual (design: Shield rendering; Requirements 10.3,
 * 10.11-10.13, 19.3, 19.4, 19.6, 19.7, 19.8).
 *
 * A reused `SphereGeometry` drawn with a procedural hex-cell `ShaderMaterial`
 * (fresnel rim, noise surface detail). `uActivation` dissolves the field in on
 * raise and out on lower. The field sits on the Shield hand's palm centre
 * (Landmark_Anchor) or on `SHIELD_VISUAL.FALLBACK_ANCHOR`, and moves between
 * them through the shared Anchor_Transition.
 *
 * All objects are created in `init` and reused; `update` writes uniforms and
 * the mesh transform only.
 */
import { Color, Mesh, NormalBlending, ShaderMaterial, SphereGeometry, type IUniform } from "three";
import { createAnchorTransitionState, resetAnchor, stepAnchor } from "../anchorTransition";
import { normalizedToComposite, compositeToScene, type MutablePoint2 } from "../coordinates";
import type { EffectVisual, EffectVisualContext, RenderInput } from "../effectVisual";
import {
  SHIELD_VISUAL,
  advanceShieldTime,
  selectShieldAnchor,
  shieldActivationTarget,
  shieldDissolveWeight,
  shieldRadiusPx,
  stepShieldActivation,
} from "./shieldLogic";
import { SHIELD_FRAGMENT_SHADER, SHIELD_MAX_NOISE_OCTAVES, SHIELD_VERTEX_SHADER } from "./shieldShader";

/** Scene and look constants for the Shield mesh. Colours are restrained cool blue-cyan. */
export const SHIELD_RENDER = Object.freeze({
  ID: "shield",
  /** Drawn above the video background and Fireball core. */
  RENDER_ORDER: 30,
  Z: 0,
  WIDTH_SEGMENTS: 48,
  HEIGHT_SEGMENTS: 32,
  CORE_COLOR: 0x1d6f9c,
  EDGE_COLOR: 0x9cefff,
  RIM_COLOR: 0xb8c6ff,
});

interface ShieldUniforms {
  [uniform: string]: IUniform;
  uTime: IUniform<number>;
  uActivation: IUniform<number>;
  uDissolve: IUniform<number>;
  uOctaves: IUniform<number>;
  uCoreColor: IUniform<Color>;
  uEdgeColor: IUniform<Color>;
  uRimColor: IUniform<Color>;
}

/** Read-only view of the visual's CPU state, for tests and diagnostics. */
export interface ShieldVisualSnapshot {
  readonly activation: number;
  readonly visible: boolean;
  readonly anchorSource: "landmark" | "fallback" | null;
  /** Anchor in composite pixels (y down). */
  readonly anchorX: number;
  readonly anchorY: number;
}

export interface ShieldVisual extends EffectVisual {
  /** Current CPU-side state. Returns the same object each call; read fields, do not keep it. */
  snapshot(): ShieldVisualSnapshot;
  /** The mesh, or null before `init` / after `dispose`. */
  mesh(): Mesh | null;
}

function clampOctaves(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(SHIELD_MAX_NOISE_OCTAVES, Math.max(1, Math.round(value)));
}

export function createShieldVisual(): ShieldVisual {
  let geometry: SphereGeometry | null = null;
  let material: ShaderMaterial | null = null;
  let mesh: Mesh | null = null;
  let uniforms: ShieldUniforms | null = null;

  let activation = 0;
  let timeS = 0;
  const anchor = createAnchorTransitionState();
  let anchorSource: "landmark" | "fallback" | null = null;
  /** Composite size the anchor position was computed in. */
  let anchorWidth = 0;
  let anchorHeight = 0;
  const target: MutablePoint2 = { x: 0, y: 0 };
  const scratch: MutablePoint2 = { x: 0, y: 0 };
  const state = { activation: 0, visible: false, anchorSource: null as ShieldVisualSnapshot["anchorSource"], anchorX: 0, anchorY: 0 };

  function hide(): void {
    if (mesh) mesh.visible = false;
  }

  return {
    id: SHIELD_RENDER.ID,

    init(context: EffectVisualContext) {
      if (mesh) return;
      geometry = new SphereGeometry(1, SHIELD_RENDER.WIDTH_SEGMENTS, SHIELD_RENDER.HEIGHT_SEGMENTS);
      uniforms = {
        uTime: { value: timeS },
        uActivation: { value: activation },
        uDissolve: { value: 1 },
        uOctaves: { value: clampOctaves(context.effectQuality.noiseOctaves) },
        uCoreColor: { value: new Color(SHIELD_RENDER.CORE_COLOR) },
        uEdgeColor: { value: new Color(SHIELD_RENDER.EDGE_COLOR) },
        uRimColor: { value: new Color(SHIELD_RENDER.RIM_COLOR) },
      };
      material = new ShaderMaterial({
        name: "ShieldField",
        uniforms,
        vertexShader: SHIELD_VERTEX_SHADER,
        fragmentShader: SHIELD_FRAGMENT_SHADER,
        transparent: true,
        blending: NormalBlending,
        depthTest: false,
        depthWrite: false,
      });
      mesh = new Mesh(geometry, material);
      mesh.name = "ShieldField";
      mesh.renderOrder = SHIELD_RENDER.RENDER_ORDER;
      mesh.frustumCulled = false;
      mesh.visible = activation > 0;
      context.scene.add(mesh);
    },

    update(input: RenderInput, deltaMs: number, context: EffectVisualContext) {
      if (!mesh || !uniforms) return;
      const goal = shieldActivationTarget(input.activeEffect, input.shield);
      activation = stepShieldActivation(activation, goal, deltaMs, input.reducedMotion);
      state.activation = activation;

      if (activation <= 0) {
        // Fully lowered: hide and forget the anchor so the next raise starts at its own target.
        hide();
        resetAnchor(anchor);
        anchorSource = null;
        state.visible = false;
        state.anchorSource = null;
        return;
      }

      const size = context.compositeSize;
      if (anchor.initialized && (size.width !== anchorWidth || size.height !== anchorHeight) && anchorWidth > 0 && anchorHeight > 0) {
        // Render_Scale changed: keep the same normalized position instead of sliding.
        anchor.x *= size.width / anchorWidth;
        anchor.y *= size.height / anchorHeight;
      }
      anchorWidth = size.width;
      anchorHeight = size.height;
      const source = selectShieldAnchor(input.shield, input.hands, target);
      // While lowering (source null) the field dissolves in place. The
      // `!anchor.initialized` branch is defensive: activation only rises on a
      // raised tick, which always initializes the anchor.
      if (source !== null || !anchor.initialized) {
        const effective = source ?? "fallback";
        if (source === null) {
          target.x = SHIELD_VISUAL.FALLBACK_ANCHOR.x;
          target.y = SHIELD_VISUAL.FALLBACK_ANCHOR.y;
        }
        normalizedToComposite(target.x, target.y, size, scratch);
        stepAnchor(
          anchor,
          scratch.x,
          scratch.y,
          effective,
          deltaMs,
          SHIELD_VISUAL.ANCHOR_TRANSITION_MS,
          Math.hypot(size.width, size.height),
        );
        anchorSource = effective;
      }

      compositeToScene(anchor.x, anchor.y, size, scratch);
      mesh.position.set(scratch.x, scratch.y, SHIELD_RENDER.Z);
      mesh.scale.setScalar(shieldRadiusPx(size));
      mesh.visible = true;

      timeS = advanceShieldTime(timeS, deltaMs, input.reducedMotion);
      uniforms.uTime.value = timeS;
      uniforms.uActivation.value = activation;
      uniforms.uDissolve.value = shieldDissolveWeight(input.reducedMotion);
      uniforms.uOctaves.value = clampOctaves(context.effectQuality.noiseOctaves);

      state.visible = true;
      state.anchorSource = anchorSource;
      state.anchorX = anchor.x;
      state.anchorY = anchor.y;
    },

    recreate() {
      // The renderer re-uploads geometry and recompiles the material from the
      // CPU-side data on the next draw; uniforms keep their values.
      if (material) material.needsUpdate = true;
    },

    dispose() {
      if (mesh) mesh.removeFromParent();
      geometry?.dispose();
      material?.dispose();
      geometry = null;
      material = null;
      mesh = null;
      uniforms = null;
      activation = 0;
      timeS = 0;
      resetAnchor(anchor);
      anchorSource = null;
      anchorWidth = 0;
      anchorHeight = 0;
      state.activation = 0;
      state.visible = false;
      state.anchorSource = null;
    },

    snapshot() {
      return state;
    },

    mesh() {
      return mesh;
    },
  };
}
