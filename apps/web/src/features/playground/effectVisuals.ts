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

export type EffectVisualFactories = Readonly<Record<ActiveEffectId, readonly (() => EffectVisual)[]>>;

export interface EffectVisualSwitcher {
  /**
   * Replaces the registered visuals with those of `effect`. A visual whose
   * creation or `init` throws is not registered; the error goes to `onError`
   * and the remaining visuals are still registered. Calling it with the
   * current effect re-registers nothing. No-op after dispose.
   */
  activate(effect: ActiveEffectId): void;
  /** Unregisters and disposes every registered visual. */
  dispose(): void;
}

export function createEffectVisualSwitcher(
  render: Pick<RenderEngine, "addEffectVisual" | "removeEffectVisual">,
  factories: EffectVisualFactories,
  onError: (cause: unknown) => void,
): EffectVisualSwitcher {
  let current: ActiveEffectId | null = null;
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
          const visual = create();
          render.addEffectVisual(visual);
          registered.push(visual.id);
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
