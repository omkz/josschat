// Lazily created, page-wide fire hub for Fireball Impacts (M7.1). The WebGL surface is only
// created on the first Impact that can use it (never under reduced motion).
import { createImpactFireHub, type ImpactFireHub } from '../../engines/render/impactFire';
import { createThreeImpactFireBackend } from '../../engines/render/impactFireBackend';

let hub: ImpactFireHub | null = null;

export function getSharedImpactFireHub(): ImpactFireHub {
  hub ??= createImpactFireHub({
    createBackend: createThreeImpactFireBackend,
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (id) => cancelAnimationFrame(id),
    now: () => performance.now(),
  });
  return hub;
}

/** Disposes the shared surface (used on HMR; a later Impact creates a new one). */
export function disposeSharedImpactFireHub(): void {
  hub?.dispose();
  hub = null;
}

if (import.meta.hot) {
  import.meta.hot.dispose(disposeSharedImpactFireHub);
}
