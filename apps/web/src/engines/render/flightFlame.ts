/**
 * Shared flame renderer for the Throw Fireball flight overlay. Framework-independent.
 *
 * The flight draws the real Spell flame shader (`fireballShader.ts`) on one small, lazily
 * created WebGL surface that is reused for every throw. This module holds the logic that
 * does not need a GPU: uniform values at the Spell's full-charge look, the time mapping,
 * and a hub that owns the single backend, the requestAnimationFrame loop and the fallback
 * decision. The Three.js backend lives in `flightFlameBackend.ts` and is injected, so the
 * hub is testable with fakes.
 *
 * Each attached flight is a sink with its own visible 2D canvas. Per frame the hub renders
 * the shared surface once per sink (own time) and the sink copies it with `drawImage`
 * right away. This supports an outgoing and an incoming flight at once with one context.
 * The loop runs only while at least one sink is attached.
 */
import { fireballIntensity } from './effects/fireballMotion';
import { FIREBALL_RENDER } from './effects/fireballVisual';
import { FIREBALL_MAX_NOISE_OCTAVES } from './effects/fireballShader';

/** Fixed render size (square) of the shared surface; CSS scales it. */
export const FLIGHT_FLAME_RESOLUTION_PX = 128;

/** Uniform values written into the Spell core material each frame. */
export interface FlightFlameUniformValues {
  time: number;
  swirl: number;
  size: number;
  intensity: number;
  octaves: number;
}

export function createFlightFlameUniformValues(): FlightFlameUniformValues {
  return { time: 0, swirl: 0, size: FIREBALL_RENDER.BODY_SIZE_MAX, intensity: 0, octaves: FIREBALL_MAX_NOISE_OCTAVES };
}

/** Shader time in seconds: flight-elapsed time plus a per-flight phase, wrapped like the Spell. */
export function flightFlameTimeS(elapsedMs: number, phaseS: number): number {
  const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs / 1000 : 0;
  const phase = Number.isFinite(phaseS) && phaseS > 0 ? phaseS : 0;
  return (elapsed + phase) % FIREBALL_RENDER.TIME_WRAP_S;
}

/** Swirl angle at the Spell's full-charge swirl speed, wrapped to one revolution. */
export function flightFlameSwirl(timeS: number): number {
  return (timeS * FIREBALL_RENDER.SWIRL_SPEED_MAX) % (Math.PI * 2);
}

/** Spell noise octaves are an integer in [1, MAX]. */
export function clampFlightFlameOctaves(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(FIREBALL_MAX_NOISE_OCTAVES, Math.max(1, Math.round(value)));
}

/** Writes the full-charge (released) Spell look for a flight at `elapsedMs`. Allocation-free. */
export function writeFlightFlameUniforms(
  out: FlightFlameUniformValues,
  elapsedMs: number,
  phaseS: number,
  octaves: number = FIREBALL_MAX_NOISE_OCTAVES,
): void {
  const t = flightFlameTimeS(elapsedMs, phaseS);
  out.time = t;
  out.swirl = flightFlameSwirl(t);
  out.size = FIREBALL_RENDER.BODY_SIZE_MAX;
  out.intensity = fireballIntensity(1);
  out.octaves = clampFlightFlameOctaves(octaves);
}

/** Whether the WebGL flame should be attempted at all. Reduced motion keeps the static CSS look. */
export function shouldUseFlightFlameGl(reducedMotion: boolean, hubAvailable: boolean): boolean {
  return !reducedMotion && hubAvailable;
}

export interface FlameBackend {
  /** The drawing surface to copy from after `render`. */
  readonly source: CanvasImageSource;
  render(values: FlightFlameUniformValues): void;
  dispose(): void;
}

export interface FlameBackendEvents {
  lost(): void;
  restored(): void;
}

export interface FlameSink {
  /** Per-flight time offset in seconds, so simultaneous flights do not flicker in lockstep. */
  readonly phaseS: number;
  /** Copies the freshly rendered surface into this flight's visible canvas. */
  paint(source: CanvasImageSource): void;
  /** The shared surface is gone (creation failed, render failed or context lost): use the CSS flame. */
  unavailable(): void;
}

export interface FlameHandle {
  detach(): void;
}

export interface FlightFlameHubDeps {
  createBackend(events: FlameBackendEvents): FlameBackend;
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
  now(): number;
}

export type FlightFlameHubState = 'idle' | 'ready' | 'lost' | 'failed' | 'disposed';

export interface FlightFlameHub {
  /** Returns null when the WebGL flame is unavailable; the caller keeps the CSS flame. */
  attach(sink: FlameSink): FlameHandle | null;
  state(): FlightFlameHubState;
  activeSinks(): number;
  dispose(): void;
}

interface SinkEntry {
  readonly sink: FlameSink;
  readonly startMs: number;
}

export function createFlightFlameHub(deps: FlightFlameHubDeps): FlightFlameHub {
  let state: FlightFlameHubState = 'idle';
  let backend: FlameBackend | null = null;
  const sinks = new Set<SinkEntry>();
  const values = createFlightFlameUniformValues();
  let frameId: number | null = null;

  function stopLoop(): void {
    if (frameId !== null) {
      deps.cancelFrame(frameId);
      frameId = null;
    }
  }

  function dropAllSinks(): void {
    stopLoop();
    const entries = [...sinks];
    sinks.clear();
    for (const entry of entries) entry.sink.unavailable();
  }

  function releaseBackend(): void {
    const b = backend;
    backend = null;
    try {
      b?.dispose();
    } catch {
      // Disposal is best-effort; the surface is being abandoned anyway.
    }
  }

  function fail(): void {
    state = 'failed';
    dropAllSinks();
    releaseBackend();
  }

  function frame(): void {
    frameId = null;
    if (state !== 'ready' || backend === null || sinks.size === 0) return;
    const nowMs = deps.now();
    try {
      for (const entry of sinks) {
        writeFlightFlameUniforms(values, nowMs - entry.startMs, entry.sink.phaseS);
        backend.render(values);
        entry.sink.paint(backend.source);
      }
    } catch {
      fail();
      return;
    }
    frameId = deps.requestFrame(frame);
  }

  function ensureBackend(): boolean {
    if (backend !== null) return true;
    try {
      backend = deps.createBackend({
        lost() {
          if (state !== 'ready') return;
          state = 'lost';
          dropAllSinks();
        },
        restored() {
          if (state === 'lost') state = 'ready';
        },
      });
    } catch {
      state = 'failed';
      return false;
    }
    state = 'ready';
    return true;
  }

  return {
    attach(sink) {
      if (state === 'failed' || state === 'lost' || state === 'disposed') return null;
      if (!ensureBackend()) return null;
      const entry: SinkEntry = { sink, startMs: deps.now() };
      sinks.add(entry);
      if (frameId === null) frameId = deps.requestFrame(frame);
      return {
        detach() {
          sinks.delete(entry);
          if (sinks.size === 0) stopLoop();
        },
      };
    },
    state: () => state,
    activeSinks: () => sinks.size,
    dispose() {
      if (state === 'disposed') return;
      state = 'disposed';
      stopLoop();
      sinks.clear();
      releaseBackend();
    },
  };
}
