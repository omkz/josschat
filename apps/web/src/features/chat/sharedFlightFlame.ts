// Lazily created, page-wide flame hub for Throw Fireball flights. The WebGL surface is only
// created on the first flight that can use it (never under reduced motion).
import { createFlightFlameHub, type FlightFlameHub } from '../../engines/render/flightFlame';
import { createThreeFlameBackend } from '../../engines/render/flightFlameBackend';

let hub: FlightFlameHub | null = null;

export function getSharedFlightFlameHub(): FlightFlameHub {
  hub ??= createFlightFlameHub({
    createBackend: createThreeFlameBackend,
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (id) => cancelAnimationFrame(id),
    now: () => performance.now(),
  });
  return hub;
}

/** Disposes the shared surface (used on HMR; a later flight creates a new one). */
export function disposeSharedFlightFlameHub(): void {
  hub?.dispose();
  hub = null;
}

if (import.meta.hot) {
  import.meta.hot.dispose(disposeSharedFlightFlameHub);
}
