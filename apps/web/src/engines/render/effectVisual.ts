/**
 * Contract between the Render_Engine and Effect visual modules (Ghost,
 * Fireball, Shield; implemented in task 18.x).
 *
 * Rules every module follows (Requirements 6.4, 6.8, 6.9, 19.8):
 * - `init` creates every geometry, material, texture and particle buffer the
 *   module will ever use, adds its objects to `context.scene`, and keeps the
 *   CPU-side data (attribute arrays, shader source, uniform values) on those
 *   objects. Nothing is allocated per tick.
 * - `update` only writes into existing buffers and uniforms. `deltaMs` is
 *   already clamped to `RENDER_TIMING.MAX_DELTA_MS`.
 * - `recreate` runs after `webglcontextrestored`. The renderer has already
 *   reset its GPU caches and re-uploads geometries, materials and textures
 *   from their CPU-side data on the next draw; the module marks anything it
 *   uploads manually as `needsUpdate` and redraws render-target contents.
 *   It must not rebuild objects it can keep.
 * - `dispose` releases every GPU object the module owns (geometries,
 *   materials, textures, render targets) and removes its objects from the
 *   scene. It must be idempotent. When the engine is re-initialized after an
 *   `error` (for example on a new canvas), `init` is called again on a
 *   disposed module with the new scene.
 * - No module calls `requestAnimationFrame` or imports Svelte.
 */
import type { OrthographicCamera, Scene } from "three";
import type { FireballContext } from "../effects/fireball";
import type { GhostContext } from "../effects/ghost";
import type { ShieldContext } from "../effects/shield";
import type { QualityTierName } from "../quality/qualityController";
import type { CompositeSize } from "./coordinates";
import type { EffectQuality } from "./renderEngine";

/** Effect ids as the effect picker names them. */
export type RenderEffectId = "ghost" | "spell" | "gesture";

/** Face_Filter ids with a visual (M5.1); "off" has none. */
export type RenderFaceFilterId = "sunglasses";

/** Smoothed landmark in normalized, unmirrored landmark space. */
export interface RenderLandmark {
  readonly x: number;
  readonly y: number;
  readonly z?: number;
}

/** One tracked hand for this tick, keyed by its application-level identity. */
export interface RenderHand {
  readonly id: number;
  readonly landmarks: readonly RenderLandmark[];
}

/**
 * Per-tick input from the Playground orchestrator. Effect contexts are the
 * reducer contexts; a module reads only the ones it needs. The camera frame
 * is not part of the input: the `VideoTexture` is bound once in `init`.
 */
export interface RenderInput {
  /** Orchestrator clock (`performance.now()` domain) for this tick. */
  readonly nowMs: number;
  readonly activeEffect: RenderEffectId | null;
  readonly reducedMotion: boolean;
  /** Face landmarks for this tick, or null when no face is tracked or the model is not loaded. */
  readonly face: readonly RenderLandmark[] | null;
  /** 0-2 tracked hands. */
  readonly hands: readonly RenderHand[];
  readonly ghost: GhostContext | null;
  readonly fireball: FireballContext | null;
  readonly shield: ShieldContext | null;
  /** Active Face_Filter (M5.1), `null` or absent when the filter is Off. */
  readonly faceFilter?: RenderFaceFilterId | null;
}

/**
 * Engine state shared with modules. The engine owns one instance and updates
 * it in place, so modules must read fields when they need them and not keep
 * copies across ticks.
 */
export interface EffectVisualContext {
  readonly scene: Scene;
  readonly camera: OrthographicCamera;
  /** Composite canvas size in pixels; one scene unit is one pixel. */
  readonly compositeSize: CompositeSize;
  readonly qualityTier: QualityTierName;
  readonly effectQuality: EffectQuality;
}

export interface EffectVisual {
  /** Unique per engine. */
  readonly id: string;
  init(context: EffectVisualContext): void;
  update(input: RenderInput, deltaMs: number, context: EffectVisualContext): void;
  recreate(context: EffectVisualContext): void;
  dispose(): void;
}
