/**
 * Keeps only the Active_Effect's visuals registered with the Render_Engine
 * (Requirements 7.3, 9.12, 15.2). `activate(next)` disposes and unregisters
 * the previous Effect's visuals, so their GPU objects are released and
 * nothing of the previous Effect is drawn, then creates and registers the
 * visuals of `next`. The Render_Engine initializes a registered visual now
 * when it holds a scene, otherwise at its own `init`.
 *
 * Pure orchestration: no Svelte, no DOM.
 */
import type { EffectVisual } from "../../engines/render/effectVisual";
import type { RenderEngine } from "../../engines/render/renderEngine";
import type { ActiveEffectId } from "./effects";

export type EffectVisualFactories<K extends string = ActiveEffectId> = Readonly<Record<K, readonly (() => EffectVisual)[]>>;

export interface EffectVisualSwitcherOptions {
  /**
   * M5.1 failure isolation for Face_Filters: every visual is wrapped in a
   * guard. A throw from its `init`, `update` or `recreate` is caught, the
   * visual is disposed and unregistered, and `onError` is called once. The
   * throw never reaches the Render_Engine, so its error state, the camera
   * loop and the other visuals are unaffected.
   */
  readonly isolate?: boolean;
}

export interface EffectVisualSwitcher<K extends string = ActiveEffectId> {
  /**
   * Replaces the registered visuals with those of `effect`. A visual whose
   * creation or `init` throws is not registered; the error goes to `onError`
   * and the remaining visuals are still registered. Calling it with the
   * current effect re-registers nothing. No-op after dispose.
   */
  activate(effect: K): void;
  /** Unregisters and disposes every registered visual. */
  dispose(): void;
}

/**
 * Wraps `visual` so a throw from `init`, `update` or `recreate` disposes it,
 * makes it inert and calls `onFailure` once. `dispose` never throws.
 */
export function guardEffectVisual(visual: EffectVisual, onFailure: (cause: unknown) => void): EffectVisual & { readonly failed: boolean } {
  let failed = false;
  function fail(cause: unknown): void {
    if (failed) return;
    failed = true;
    try {
      visual.dispose();
    } catch {
      // Already failing; the visual is inert from now on.
    }
    onFailure(cause);
  }
  return {
    id: visual.id,
    get failed() {
      return failed;
    },
    init(context) {
      if (failed) return;
      try {
        visual.init(context);
      } catch (cause: unknown) {
        fail(cause);
      }
    },
    update(input, deltaMs, context) {
      if (failed) return;
      try {
        visual.update(input, deltaMs, context);
      } catch (cause: unknown) {
        fail(cause);
      }
    },
    recreate(context) {
      if (failed) return;
      try {
        visual.recreate(context);
      } catch (cause: unknown) {
        fail(cause);
      }
    },
    dispose() {
      if (failed) return;
      try {
        visual.dispose();
      } catch {
        // Disposal must not throw into the engine's teardown.
      }
    },
  };
}

export function createEffectVisualSwitcher<K extends string = ActiveEffectId>(
  render: Pick<RenderEngine, "addEffectVisual" | "removeEffectVisual">,
  factories: EffectVisualFactories<K>,
  onError: (cause: unknown) => void,
  options: EffectVisualSwitcherOptions = {},
): EffectVisualSwitcher<K> {
  let current: K | null = null;
  let registered: string[] = [];
  let disposed = false;

  function removeAll(): void {
    for (const id of registered) render.removeEffectVisual(id);
    registered = [];
  }

  return {
    activate(effect) {
      if (disposed || effect === current) return;
      removeAll();
      current = effect;
      for (const create of factories[effect]) {
        try {
          const created = create();
          if (!options.isolate) {
            render.addEffectVisual(created);
            registered.push(created.id);
            continue;
          }
          let added = false;
          const guarded = guardEffectVisual(created, (cause) => {
            // Unregister now when registered; a failure inside `addEffectVisual` is handled below.
            if (added) {
              render.removeEffectVisual(guarded.id);
              registered = registered.filter((id) => id !== guarded.id);
            }
            onError(cause);
          });
          render.addEffectVisual(guarded);
          added = true;
          if (guarded.failed) render.removeEffectVisual(guarded.id);
          else registered.push(guarded.id);
        } catch (cause: unknown) {
          onError(cause);
        }
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      removeAll();
      current = null;
    },
  };
}
