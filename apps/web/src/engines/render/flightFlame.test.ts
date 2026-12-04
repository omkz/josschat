// Pure logic and hub behaviour with injected fakes. No WebGL is exercised here: the Three.js
// backend (flightFlameBackend.ts) is not covered by Vitest.
import { describe, expect, it } from 'vitest';
import { fireballIntensity } from './effects/fireballMotion';
import { FIREBALL_RENDER } from './effects/fireballVisual';
import {
  clampFlightFlameOctaves,
  createFlightFlameHub,
  createFlightFlameUniformValues,
  flightFlameSwirl,
  flightFlameTimeS,
  shouldUseFlightFlameGl,
  writeFlightFlameUniforms,
  type FlameBackend,
  type FlameBackendEvents,
  type FlameSink,
  type FlightFlameUniformValues,
} from './flightFlame';

describe('flight flame uniforms', () => {
  it('uses the Spell full-charge look and wraps time and swirl', () => {
    const u = createFlightFlameUniformValues();
    writeFlightFlameUniforms(u, 1500, 0.5);
    expect(u.time).toBeCloseTo(2);
    expect(u.size).toBe(FIREBALL_RENDER.BODY_SIZE_MAX);
    expect(u.intensity).toBe(fireballIntensity(1));
    expect(u.octaves).toBe(3);
    expect(u.swirl).toBeCloseTo((2 * FIREBALL_RENDER.SWIRL_SPEED_MAX) % (Math.PI * 2));
    expect(flightFlameTimeS(FIREBALL_RENDER.TIME_WRAP_S * 1000 + 250, 0)).toBeCloseTo(0.25);
    expect(flightFlameSwirl(1000)).toBeLessThan(Math.PI * 2);
  });

  it('is monotonic in elapsed time and tolerates bad input', () => {
    expect(flightFlameTimeS(100, 0)).toBeLessThan(flightFlameTimeS(200, 0));
    expect(flightFlameTimeS(-5, Number.NaN)).toBe(0);
    expect(clampFlightFlameOctaves(Number.NaN)).toBe(1);
    expect(clampFlightFlameOctaves(9)).toBe(3);
    expect(clampFlightFlameOctaves(0)).toBe(1);
  });

  it('decides the fallback: reduced motion or an unavailable hub keeps CSS', () => {
    expect(shouldUseFlightFlameGl(false, true)).toBe(true);
    expect(shouldUseFlightFlameGl(true, true)).toBe(false);
    expect(shouldUseFlightFlameGl(false, false)).toBe(false);
  });
});

function harness(options: { failCreate?: boolean; failRender?: boolean } = {}) {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, () => void>();
  const log = { created: 0, disposed: 0, renders: [] as number[], cancelled: 0 };
  let events: FlameBackendEvents | null = null;
  const backend: FlameBackend = {
    source: {} as CanvasImageSource,
    render(v: FlightFlameUniformValues) {
      if (options.failRender) throw new Error('render failed');
      log.renders.push(v.time);
    },
    dispose() {
      log.disposed += 1;
    },
  };
  const hub = createFlightFlameHub({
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
  function tick(advanceMs: number): void {
    now += advanceMs;
    const cbs = [...pending.values()];
    pending.clear();
    for (const cb of cbs) cb();
  }
  function sink(phaseS = 0) {
    const s = { painted: 0, unavailable: 0 };
    const impl: FlameSink = {
      phaseS,
      paint: () => void (s.painted += 1),
      unavailable: () => void (s.unavailable += 1),
    };
    return { s, impl };
  }
  return { hub, tick, pending, log, sink, events: () => events! };
}

describe('flight flame hub', () => {
  it('creates the backend once, reuses it across throws and runs the loop only while attached', () => {
    const h = harness();
    expect(h.log.created).toBe(0);
    const a = h.sink();
    const handle = h.hub.attach(a.impl)!;
    expect(h.log.created).toBe(1);
    expect(h.pending.size).toBe(1);
    h.tick(16);
    h.tick(16);
    expect(a.s.painted).toBe(2);
    handle.detach();
    expect(h.pending.size).toBe(0);
    expect(h.hub.activeSinks()).toBe(0);
    const b = h.sink();
    h.hub.attach(b.impl);
    expect(h.log.created).toBe(1);
    h.tick(16);
    expect(b.s.painted).toBe(1);
  });

  it('draws two simultaneous flights with their own time from one backend', () => {
    const h = harness();
    const a = h.sink(0);
    h.hub.attach(a.impl);
    h.tick(1000);
    const b = h.sink(10);
    h.hub.attach(b.impl);
    h.tick(1000);
    expect(h.log.created).toBe(1);
    // Frame 2 renders A at 2 s and B (phase 10 s) at 11 s.
    expect(h.log.renders.slice(-2)).toEqual([2, 11]);
    expect(a.s.painted).toBe(2);
    expect(b.s.painted).toBe(1);
  });

  it('falls back when backend creation fails, and does not retry', () => {
    const h = harness({ failCreate: true });
    expect(h.hub.attach(h.sink().impl)).toBeNull();
    expect(h.hub.state()).toBe('failed');
    expect(h.hub.attach(h.sink().impl)).toBeNull();
    expect(h.pending.size).toBe(0);
  });

  it('notifies sinks, stops the loop and disposes when rendering throws', () => {
    const h = harness({ failRender: true });
    const a = h.sink();
    h.hub.attach(a.impl);
    h.tick(16);
    expect(a.s.unavailable).toBe(1);
    expect(h.hub.state()).toBe('failed');
    expect(h.log.disposed).toBe(1);
    expect(h.pending.size).toBe(0);
  });

  it('drops flights on context loss and accepts new ones after restore', () => {
    const h = harness();
    const a = h.sink();
    h.hub.attach(a.impl);
    h.events().lost();
    expect(a.s.unavailable).toBe(1);
    expect(h.pending.size).toBe(0);
    expect(h.hub.attach(h.sink().impl)).toBeNull();
    h.events().restored();
    const b = h.sink();
    expect(h.hub.attach(b.impl)).not.toBeNull();
    h.tick(16);
    expect(b.s.painted).toBe(1);
    expect(h.log.created).toBe(1);
  });

  it('dispose cancels the frame, releases the backend and refuses further flights', () => {
    const h = harness();
    h.hub.attach(h.sink().impl);
    h.hub.dispose();
    expect(h.pending.size).toBe(0);
    expect(h.log.disposed).toBe(1);
    expect(h.hub.attach(h.sink().impl)).toBeNull();
    h.hub.dispose();
    expect(h.log.disposed).toBe(1);
  });
});
