// Pure logic and hub behaviour with injected fakes. No WebGL is exercised here: the Three.js
// backend (impactFireBackend.ts) is not covered by Vitest.
import { describe, expect, it } from 'vitest';
import {
  IMPACT_BURST_MS,
  IMPACT_FIRE_HEIGHT_PX,
  IMPACT_FIRE_MAX_SINKS,
  IMPACT_FIRE_WIDTH_PX,
  IMPACT_FLAMES_MS,
  IMPACT_FLICKER_AMPLITUDE,
  IMPACT_FLICKER_FREQUENCIES_HZ,
  IMPACT_FLICKER_MAX_HZ,
  IMPACT_RISE_MS,
  IMPACT_TOTAL_MS,
  clampImpactAspect,
  createImpactFireHub,
  createImpactFireUniformValues,
  impactBurst,
  impactEnvelope,
  impactFlicker,
  impactSpace,
  shouldUseImpactFireGl,
  writeImpactFireUniforms,
  type ImpactFireBackend,
  type ImpactFireBackendEvents,
  type ImpactFireSink,
  type ImpactFireUniformValues,
} from './impactFire';

describe('impact timing', () => {
  it('keeps the 2.5 s total with a 2 s flame hold and a 500 ms fade', () => {
    expect(IMPACT_TOTAL_MS).toBe(2500);
    expect(IMPACT_FLAMES_MS).toBe(2000);
    expect(IMPACT_RISE_MS).toBe(250);
    expect(IMPACT_FIRE_WIDTH_PX).toBe(256);
    expect(IMPACT_FIRE_HEIGHT_PX).toBe(192);
  });

  it('envelope rises over 250 ms, holds, fades from 2.0 s to 2.5 s', () => {
    expect(impactEnvelope(0)).toBe(0);
    expect(impactEnvelope(IMPACT_RISE_MS / 2)).toBeGreaterThan(0);
    expect(impactEnvelope(IMPACT_RISE_MS / 2)).toBeLessThan(1);
    expect(impactEnvelope(IMPACT_RISE_MS)).toBe(1);
    expect(impactEnvelope(1000)).toBe(1);
    expect(impactEnvelope(IMPACT_FLAMES_MS)).toBe(1);
    expect(impactEnvelope(2250)).toBeCloseTo(0.5);
    expect(impactEnvelope(IMPACT_TOTAL_MS)).toBe(0);
    expect(impactEnvelope(5000)).toBe(0);
    expect(impactEnvelope(Number.NaN)).toBe(0);
    // Monotonic decline through the fade.
    let previous = 1;
    for (let t = IMPACT_FLAMES_MS; t <= IMPACT_TOTAL_MS; t += 25) {
      const value = impactEnvelope(t);
      expect(value).toBeLessThanOrEqual(previous);
      previous = value;
    }
  });

  it('burst starts with the flames and is gone within 400 ms', () => {
    expect(IMPACT_BURST_MS).toBeLessThanOrEqual(400);
    expect(impactBurst(0)).toBe(0);
    expect(impactBurst(30)).toBeGreaterThan(0);
    let peak = 0;
    for (let t = 0; t <= 600; t += 5) {
      const value = impactBurst(t);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
      if (t >= 400) expect(value).toBe(0);
      peak = Math.max(peak, value);
    }
    expect(peak).toBe(1);
  });

  it('flicker stays within ±10% and below 3 Hz for any seed', () => {
    expect(IMPACT_FLICKER_AMPLITUDE).toBeLessThanOrEqual(0.1);
    for (const f of IMPACT_FLICKER_FREQUENCIES_HZ) expect(f).toBeLessThan(IMPACT_FLICKER_MAX_HZ);
    for (const seed of [0, 0.17, 0.5, 0.93]) {
      for (let t = 0; t <= IMPACT_TOTAL_MS; t += 7) {
        const value = impactFlicker(t, seed);
        expect(value).toBeGreaterThanOrEqual(0.9);
        expect(value).toBeLessThanOrEqual(1.1);
      }
    }
    expect(impactFlicker(Number.NaN, Number.NaN)).toBe(1);
  });

  it('flicker changes slowly: no step between 60 Hz frames is a flash', () => {
    // Max slope of the weighted sines, times one 60 Hz frame, bounds the per-frame change.
    const [f1, f2] = IMPACT_FLICKER_FREQUENCIES_HZ;
    const maxStep = IMPACT_FLICKER_AMPLITUDE * 2 * Math.PI * (0.6 * f1 + 0.4 * f2) * (1 / 60);
    for (let t = 0; t < IMPACT_TOTAL_MS; t += 1000 / 60) {
      expect(Math.abs(impactFlicker(t + 1000 / 60, 0.3) - impactFlicker(t, 0.3))).toBeLessThanOrEqual(maxStep + 1e-9);
    }
    expect(maxStep).toBeLessThan(0.02);
  });

  it('reduced motion or no hub keeps the CSS look', () => {
    expect(shouldUseImpactFireGl(false, true)).toBe(true);
    expect(shouldUseImpactFireGl(true, true)).toBe(false);
    expect(shouldUseImpactFireGl(false, false)).toBe(false);
  });
});

describe('impact aspect correction', () => {
  it('maps uv so the burst radius is equal on both axes in panel pixels', () => {
    for (const [width, height] of [
      [640, 480],
      [360, 640],
      [1280, 540],
    ] as const) {
      const aspect = width / height;
      const centre = impactSpace(0.5, 0.5, aspect);
      const radiusPx = 60;
      const right = impactSpace(0.5 + radiusPx / width, 0.5, aspect);
      const up = impactSpace(0.5, 0.5 + radiusPx / height, aspect);
      const dx = Math.hypot(right.x - centre.x, right.y - centre.y);
      const dy = Math.hypot(up.x - centre.x, up.y - centre.y);
      expect(dx).toBeCloseTo(dy, 10);
    }
  });

  it('clamps bad aspect ratios', () => {
    expect(clampImpactAspect(Number.NaN)).toBeCloseTo(4 / 3);
    expect(clampImpactAspect(0)).toBeCloseTo(4 / 3);
    expect(clampImpactAspect(100)).toBe(4);
    expect(clampImpactAspect(0.01)).toBe(0.25);
  });

  it('writes per-Impact uniforms without allocating', () => {
    const u = createImpactFireUniformValues();
    writeImpactFireUniforms(u, 100, 1.25, 9 / 16);
    expect(u.time).toBeCloseTo(0.1);
    expect(u.seed).toBeCloseTo(0.25);
    expect(u.aspect).toBeCloseTo(9 / 16);
    expect(u.burst).toBe(impactBurst(100));
    expect(u.envelope).toBe(impactEnvelope(100));
    const before = { ...u };
    writeImpactFireUniforms(u, 100, 1.25, 9 / 16);
    expect(u).toEqual(before);
  });
});

function harness(options: { failCreate?: boolean; failRender?: boolean } = {}) {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, () => void>();
  const log = { created: 0, disposed: 0, renders: [] as ImpactFireUniformValues[], valuesObjects: new Set<object>(), cancelled: 0 };
  let events: ImpactFireBackendEvents | null = null;
  const backend: ImpactFireBackend = {
    source: {} as CanvasImageSource,
    render(v) {
      if (options.failRender) throw new Error('render failed');
      log.valuesObjects.add(v);
      log.renders.push({ ...v });
    },
    dispose() {
      log.disposed += 1;
    },
  };
  const hub = createImpactFireHub({
    createBackend(e) {
      if (options.failCreate) throw new Error('no webgl');
      log.created += 1;
      events = e;
      return backend;
    },
    requestFrame(cb) {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      if (pending.delete(id)) log.cancelled += 1;
    },
    now: () => now,
  });
  function step(ms = 16): void {
    now += ms;
    const callbacks = [...pending.values()];
    pending.clear();
    for (const cb of callbacks) cb();
  }
  function sink(seed: number, aspect: number) {
    const record = { paints: 0, unavailable: 0 };
    const s: ImpactFireSink = {
      seed,
      aspect,
      paint() {
        record.paints += 1;
      },
      unavailable() {
        record.unavailable += 1;
      },
    };
    return { sink: s, record };
  }
  return { hub, log, step, sink, pending, lost: () => events?.lost(), restored: () => events?.restored() };
}

describe('impact fire hub', () => {
  it('shares one backend and one loop for two sinks, each with its own aspect', () => {
    const h = harness();
    const a = h.sink(0.1, 16 / 9);
    const b = h.sink(0.7, 9 / 16);
    const ha = h.hub.attach(a.sink);
    h.step(100);
    const hb = h.hub.attach(b.sink);
    expect(h.log.created).toBe(1);
    expect(h.pending.size).toBe(1);
    h.step(16);
    expect(a.record.paints).toBe(2);
    expect(b.record.paints).toBe(1);
    const last = h.log.renders.slice(-2);
    expect(last[0]!.aspect).toBeCloseTo(16 / 9);
    expect(last[1]!.aspect).toBeCloseTo(9 / 16);
    // Each sink runs on its own time.
    expect(last[0]!.time).toBeCloseTo(0.116);
    expect(last[1]!.time).toBeCloseTo(0.016);
    ha?.detach();
    h.step();
    expect(h.pending.size).toBe(1);
    hb?.detach();
    expect(h.pending.size).toBe(0);
    expect(h.hub.activeSinks()).toBe(0);
  });

  it('reuses one uniform object for every render (no per-frame allocation)', () => {
    const h = harness();
    h.hub.attach(h.sink(0.2, 1).sink);
    h.hub.attach(h.sink(0.4, 1).sink);
    for (let i = 0; i < 10; i += 1) h.step();
    expect(h.log.renders.length).toBe(20);
    expect(h.log.valuesObjects.size).toBe(1);
  });

  it('accepts at most two sinks', () => {
    const h = harness();
    expect(h.hub.attach(h.sink(0, 1).sink)).not.toBeNull();
    expect(h.hub.attach(h.sink(0, 1).sink)).not.toBeNull();
    expect(IMPACT_FIRE_MAX_SINKS).toBe(2);
    expect(h.hub.attach(h.sink(0, 1).sink)).toBeNull();
  });

  it('detach is idempotent and never removes another sink', () => {
    const h = harness();
    const first = h.hub.attach(h.sink(0, 1).sink);
    first?.detach();
    const second = h.sink(0, 1);
    h.hub.attach(second.sink);
    first?.detach();
    expect(h.hub.activeSinks()).toBe(1);
    h.step();
    expect(second.record.paints).toBe(1);
  });

  it('falls back when the backend cannot be created', () => {
    const h = harness({ failCreate: true });
    expect(h.hub.attach(h.sink(0, 1).sink)).toBeNull();
    expect(h.hub.state()).toBe('failed');
    expect(h.hub.attach(h.sink(0, 1).sink)).toBeNull();
  });

  it('a render failure switches every sink to the fallback and releases the surface', () => {
    const h = harness({ failRender: true });
    const a = h.sink(0, 1);
    const b = h.sink(0, 1);
    h.hub.attach(a.sink);
    h.hub.attach(b.sink);
    h.step();
    expect(a.record.unavailable).toBe(1);
    expect(b.record.unavailable).toBe(1);
    expect(h.log.disposed).toBe(1);
    expect(h.pending.size).toBe(0);
    expect(h.hub.state()).toBe('failed');
  });

  it('context loss drops sinks; after restore a new Impact can attach', () => {
    const h = harness();
    const a = h.sink(0, 1);
    h.hub.attach(a.sink);
    h.lost();
    expect(a.record.unavailable).toBe(1);
    expect(h.hub.attach(h.sink(0, 1).sink)).toBeNull();
    h.restored();
    expect(h.hub.attach(h.sink(0, 1).sink)).not.toBeNull();
  });

  it('dispose stops the loop and releases the backend', () => {
    const h = harness();
    h.hub.attach(h.sink(0, 1).sink);
    h.hub.dispose();
    expect(h.pending.size).toBe(0);
    expect(h.log.disposed).toBe(1);
    expect(h.hub.attach(h.sink(0, 1).sink)).toBeNull();
  });
});

it('times plasma, shockwave and debris independently of the flame hold', () => {
  const frame = createImpactFireUniformValues();
  for (const ms of [0, 60, 379, 380, 400, 599, 600, 799, 800, 2500]) {
    writeImpactFireUniforms(frame, ms, 0.2, 0.75);
    expect(frame.burst === 1).toBe(ms === 60);
    expect(frame.burstProgress === 1).toBe(ms >= 380);
    expect(frame.waveProgress).toBe(Math.min(1, ms / 600));
    expect(frame.sparkProgress).toBe(Math.min(1, ms / 800));
    if (ms >= 380) expect(frame.envelope).toBe(ms === 2500 ? 0 : 1);
  }
});
