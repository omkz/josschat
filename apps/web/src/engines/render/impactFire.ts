/**
 * Shared renderer for the Fireball Impact overlay (M7.1). Framework-independent.
 *
 * Modelled on `flightFlame.ts`: one lazily created, fixed-size WebGL surface draws the
 * Impact fire shader (`impactFireBackend.ts`, injected so this hub is testable with
 * fakes). Each running Impact is a sink with its own visible 2D canvas over its panel.
 * Per frame the hub renders the surface once per sink, at that sink's own time, seed and
 * aspect ratio, and the sink copies it with `drawImage` right away. One
 * requestAnimationFrame loop runs only while at least one sink is attached.
 *
 * Timing (design: Shader): flames rise over `IMPACT_RISE_MS`, hold, then fade from
 * `IMPACT_FLAMES_MS` to `IMPACT_TOTAL_MS`. The burst starts with the flames and is gone
 * after `IMPACT_BURST_MS`. Brightness flicker stays within `IMPACT_FLICKER_AMPLITUDE` and
 * below `IMPACT_FLICKER_MAX_HZ`, so nothing flashes.
 */

/** Fixed size of the shared surface, ignoring devicePixelRatio; CSS scales it to the panel. */
export const IMPACT_FIRE_WIDTH_PX = 256;
export const IMPACT_FIRE_HEIGHT_PX = 192;
/** Whole Impact: flames for 2 s, then a 500 ms fade-out (Requirement 1.3). */
export const IMPACT_TOTAL_MS = 2500;
/** End of the flame hold; the fade-out runs from here to `IMPACT_TOTAL_MS`. */
export const IMPACT_FLAMES_MS = 2000;
/** Rise of the flames at the start. */
export const IMPACT_RISE_MS = 250;
/** The burst is gone after this; at most 400 ms (glossary: Impact_Burst). */
export const IMPACT_BURST_MS = 380;
/** Peak of the burst; it then decays to zero at `IMPACT_BURST_MS`. */
export const IMPACT_BURST_PEAK_MS = 60;
/** Brightness flicker bound (±10%) and its highest frequency (below 3 Hz). */
export const IMPACT_FLICKER_AMPLITUDE = 0.08;
export const IMPACT_FLICKER_FREQUENCIES_HZ: readonly [number, number] = [1.1, 2.3];
export const IMPACT_FLICKER_MAX_HZ = 3;
/** Flame band height as a fraction of the panel height (Requirement glossary: 25–30%). */
export const IMPACT_FLAME_BAND_MIN = 0.25;
export const IMPACT_FLAME_BAND_MAX = 0.3;
/** At most one Impact per panel, two panels (design: Performance). */
export const IMPACT_FIRE_MAX_SINKS = 2;

function finiteMs(ms: number): number {
  return Number.isFinite(ms) ? ms : 0;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Flame envelope in [0, 1]: rise, hold, fade-out; 0 outside the Impact. */
export function impactEnvelope(elapsedMs: number): number {
  const t = finiteMs(elapsedMs);
  if (t <= 0 || t >= IMPACT_TOTAL_MS) return 0;
  if (t < IMPACT_RISE_MS) return smoothstep(0, IMPACT_RISE_MS, t);
  if (t <= IMPACT_FLAMES_MS) return 1;
  return 1 - smoothstep(IMPACT_FLAMES_MS, IMPACT_TOTAL_MS, t);
}

/** Burst strength in [0, 1]: a quick attack, then a decay that ends at `IMPACT_BURST_MS`. */
export function impactBurst(elapsedMs: number): number {
  const t = finiteMs(elapsedMs);
  if (t <= 0 || t >= IMPACT_BURST_MS) return 0;
  if (t < IMPACT_BURST_PEAK_MS) return smoothstep(0, IMPACT_BURST_PEAK_MS, t);
  return 1 - smoothstep(IMPACT_BURST_PEAK_MS, IMPACT_BURST_MS, t);
}

/** Burst progress in [0, 1] over `IMPACT_BURST_MS`; drives the expanding plasma. */
export function impactBurstProgress(elapsedMs: number): number {
  return Math.min(1, Math.max(0, finiteMs(elapsedMs) / IMPACT_BURST_MS));
}

/**
 * Slow brightness flicker: two low-frequency sines with seeded phases, weighted so the
 * sum stays within ±`IMPACT_FLICKER_AMPLITUDE`. No random steps, so it never flashes.
 */
export function impactFlicker(elapsedMs: number, seed: number): number {
  const t = finiteMs(elapsedMs) / 1000;
  const s = Number.isFinite(seed) ? seed : 0;
  const [f1, f2] = IMPACT_FLICKER_FREQUENCIES_HZ;
  const wave = 0.6 * Math.sin(2 * Math.PI * f1 * t + s * 6.283) + 0.4 * Math.sin(2 * Math.PI * f2 * t + s * 11.7);
  return 1 + IMPACT_FLICKER_AMPLITUDE * wave;
}

/** Panel width / height; a non-finite or non-positive ratio falls back to the surface's 4:3. */
export function clampImpactAspect(aspect: number): number {
  if (!Number.isFinite(aspect) || aspect <= 0) return IMPACT_FIRE_WIDTH_PX / IMPACT_FIRE_HEIGHT_PX;
  return Math.min(4, Math.max(0.25, aspect));
}

/**
 * Shader space of a panel uv point (both in [0, 1], y up): x is scaled by the aspect, so
 * one unit is the panel height on both axes. Mirrors `impactSpace` in the fragment shader;
 * the flames, embers, burst and heat ring all use it, so their shapes do not stretch.
 */
export function impactSpace(u: number, v: number, aspect: number): { x: number; y: number } {
  return { x: (u - 0.5) * clampImpactAspect(aspect), y: v };
}

/** Uniform values written into the Impact material each frame. */
export interface ImpactFireUniformValues {
  /** Seconds since the Impact started. */
  time: number;
  envelope: number;
  burst: number;
  burstProgress: number;
  waveProgress: number;
  sparkProgress: number;
  flicker: number;
  aspect: number;
  /** Per-Impact random seed in [0, 1). */
  seed: number;
}

export function createImpactFireUniformValues(): ImpactFireUniformValues {
  return { time: 0, envelope: 0, burst: 0, burstProgress: 0, waveProgress: 0, sparkProgress: 0, flicker: 1, aspect: 4 / 3, seed: 0 };
}

/** Writes the uniforms of one Impact at `elapsedMs`. Allocation-free. */
export function writeImpactFireUniforms(
  out: ImpactFireUniformValues,
  elapsedMs: number,
  seed: number,
  aspect: number,
): void {
  const t = Math.max(0, finiteMs(elapsedMs));
  out.time = t / 1000;
  out.envelope = impactEnvelope(t);
  out.burst = impactBurst(t);
  out.burstProgress = impactBurstProgress(t);
  out.waveProgress = Math.min(1, t / 600);
  out.sparkProgress = Math.min(1, t / 800);
  out.flicker = impactFlicker(t, seed);
  out.aspect = clampImpactAspect(aspect);
  out.seed = Number.isFinite(seed) ? seed - Math.floor(seed) : 0;
}

/** Whether the WebGL fire should be attempted. Reduced motion keeps the static CSS glow. */
export function shouldUseImpactFireGl(reducedMotion: boolean, hubAvailable: boolean): boolean {
  return !reducedMotion && hubAvailable;
}

export interface ImpactFireBackend {
  /** The drawing surface to copy from after `render`. */
  readonly source: CanvasImageSource;
  render(values: ImpactFireUniformValues): void;
  dispose(): void;
}

export interface ImpactFireBackendEvents {
  lost(): void;
  restored(): void;
}

export interface ImpactFireSink {
  /** Per-Impact random seed, so two Impacts never look alike. */
  readonly seed: number;
  /** Current panel width / height; read each frame. */
  readonly aspect: number;
  /** Copies the freshly rendered surface into this Impact's visible canvas. */
  paint(source: CanvasImageSource): void;
  /** The shared surface is gone (creation failed, render failed or context lost): use the CSS fire. */
  unavailable(): void;
}

export interface ImpactFireHandle {
  detach(): void;
}

export interface ImpactFireHubDeps {
  createBackend(events: ImpactFireBackendEvents): ImpactFireBackend;
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
  now(): number;
}

export type ImpactFireHubState = 'idle' | 'ready' | 'lost' | 'failed' | 'disposed';

export interface ImpactFireHub {
  /** Returns null when the WebGL fire is unavailable or both slots are taken; the caller uses CSS. */
  attach(sink: ImpactFireSink): ImpactFireHandle | null;
  state(): ImpactFireHubState;
  activeSinks(): number;
  dispose(): void;
}

interface SinkEntry {
  readonly sink: ImpactFireSink;
  readonly startMs: number;
}

export function createImpactFireHub(deps: ImpactFireHubDeps): ImpactFireHub {
  let state: ImpactFireHubState = 'idle';
  let backend: ImpactFireBackend | null = null;
  const sinks = new Set<SinkEntry>();
  const values = createImpactFireUniformValues();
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
        writeImpactFireUniforms(values, nowMs - entry.startMs, entry.sink.seed, entry.sink.aspect);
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
      if (sinks.size >= IMPACT_FIRE_MAX_SINKS) return null;
      if (!ensureBackend()) return null;
      const entry: SinkEntry = { sink, startMs: deps.now() };
      sinks.add(entry);
      if (frameId === null) frameId = deps.requestFrame(frame);
      let attached = true;
      return {
        detach() {
          if (!attached) return;
          attached = false;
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
