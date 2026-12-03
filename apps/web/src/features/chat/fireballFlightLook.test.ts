import { describe, expect, it } from 'vitest';
import { FIREBALL_RENDER } from '../../engines/render/effects/fireballVisual';
import { createFlameLook, createFlightLook, easeInProgress, FLIGHT_EMBER_COUNT } from './fireballFlightLook';

describe('fireballFlightLook', () => {
  it('easeInProgress is monotonic from 0 to 1', () => {
    expect(easeInProgress(0)).toBeCloseTo(0, 5);
    expect(easeInProgress(1)).toBeCloseTo(1, 5);
    let prev = -1;
    for (let t = 0; t <= 1.0001; t += 0.05) {
      const v = easeInProgress(t);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
    expect(easeInProgress(0.5)).toBeLessThan(0.5);
  });

  it('is deterministic, bounded and uses the reference ember ranges', () => {
    const a = createFlightLook(10, 300, 10, 20, 1200, 1, 42);
    const b = createFlightLook(10, 300, 10, 20, 1200, 1, 42);
    expect(a).toEqual(b);
    expect(a.embers).toHaveLength(FLIGHT_EMBER_COUNT);
    expect(a.angleDeg).toBeCloseTo(-90);
    expect(a.lengthPx).toBeCloseTo(280);
    for (const e of a.embers) {
      expect(e.lifeMs).toBeGreaterThanOrEqual(FIREBALL_RENDER.EMBER_LIFE_MIN_MS);
      expect(e.lifeMs).toBeLessThanOrEqual(FIREBALL_RENDER.EMBER_LIFE_MAX_MS);
      expect(e.delayMs).toBeGreaterThanOrEqual(0);
      expect(e.delayMs).toBeLessThan(1200);
      expect(e.dy).toBeLessThan(0);
    }
  });
  it('derives the flame look from the Spell shader constants', () => {
    const f = createFlameLook();
    expect(f.upExtent).toBeGreaterThan(f.downExtent);
    expect(f.stops[0]).toBe(0);
    expect(f.stops[1]).toBeLessThan(f.stops[2]);
    expect(f.stops[2]).toBeLessThan(f.stops[3]);
    expect(f.lickFastMs).toBe(625);
    expect(f.lickSlowMs).toBe(909);
    expect(f.swayMs).toBe(Math.round((2 * Math.PI * 1000) / FIREBALL_RENDER.SWIRL_SPEED_MAX));
  });
});
