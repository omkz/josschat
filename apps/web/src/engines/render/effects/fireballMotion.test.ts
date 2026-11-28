import { describe, expect, it } from "vitest";
import { FIREBALL, type FireballContext } from "../../effects/fireball";
import type { RenderHand } from "../effectVisual";
import {
  FIREBALL_VISUAL,
  activeEmberCount,
  activeTrailSamples,
  createTrailRing,
  fireballCoreRadiusPx,
  fireballFlightOpacity,
  fireballFlightPosition,
  fireballFlightProgress,
  fireballIntensity,
  fireballVisualEnabled,
  selectFireballAnchor,
  trailPush,
  trailSlot,
  type MutableAnchorTarget,
} from "./fireballMotion";

function hand(id: number, x: number, y: number): RenderHand {
  return { id, landmarks: Array.from({ length: 21 }, () => ({ x, y, z: 0 })) };
}
const ctx = (partial: Partial<FireballContext>): FireballContext => ({
  state: "summoned",
  lockedHandId: null,
  sequenceKind: "none",
  enteredAt: 0,
  ...partial,
});

describe("selectFireballAnchor", () => {
  const out: MutableAnchorTarget = { x: 0, y: 0, source: "fallback" };

  it("uses the Locked_Hand palm for a gesture-driven sequence and ignores other hands", () => {
    selectFireballAnchor(ctx({ sequenceKind: "gesture", lockedHandId: 2 }), [hand(1, 0.1, 0.1), hand(2, 0.3, 0.4)], out);
    expect(out).toEqual({ x: 0.3, y: 0.4, source: "landmark" });
  });

  it("falls back when the Locked_Hand is missing or the sequence is manual", () => {
    selectFireballAnchor(ctx({ sequenceKind: "gesture", lockedHandId: 2 }), [hand(1, 0.1, 0.1)], out);
    expect(out).toEqual({ ...FIREBALL.FALLBACK_ANCHOR, source: "fallback" });
    selectFireballAnchor(ctx({ sequenceKind: "manual" }), [hand(1, 0.1, 0.1)], out);
    expect(out).toEqual({ ...FIREBALL.FALLBACK_ANCHOR, source: "fallback" });
  });
});

describe("charge curve", () => {
  it("grows monotonically from the base size to the defined maximum", () => {
    let prevR = -1;
    let prevI = -1;
    for (let p = 0; p <= 1.0001; p += 0.05) {
      const r = fireballCoreRadiusPx(p, 480);
      const i = fireballIntensity(p);
      expect(r).toBeGreaterThanOrEqual(prevR);
      expect(i).toBeGreaterThanOrEqual(prevI);
      prevR = r;
      prevI = i;
    }
    const base = FIREBALL_VISUAL.BASE_RADIUS_FRACTION * 480;
    expect(fireballCoreRadiusPx(0, 480)).toBeCloseTo(base);
    expect(fireballCoreRadiusPx(1, 480)).toBeCloseTo(base * FIREBALL_VISUAL.MAX_CHARGE_SCALE);
    expect(fireballCoreRadiusPx(5, 480)).toBeCloseTo(base * FIREBALL_VISUAL.MAX_CHARGE_SCALE);
    expect(fireballIntensity(1)).toBeCloseTo(FIREBALL_VISUAL.MAX_INTENSITY);
  });
});

describe("flight", () => {
  it("runs a finite duration from the anchor to the upper-centre target", () => {
    const released = ctx({ state: "released", enteredAt: 1000 });
    expect(fireballFlightProgress(released, 1000)).toBe(0);
    expect(fireballFlightProgress(released, 1000 + FIREBALL.FLIGHT_DURATION_MS)).toBe(1);
    expect(fireballFlightProgress(released, 99999)).toBe(1);
    expect(fireballFlightProgress(ctx({ state: "charging" }), 1500)).toBe(0);

    const p = { x: 0, y: 0 };
    fireballFlightPosition(0, 320, 400, 320, 77, p);
    expect(p).toEqual({ x: 320, y: 400 });
    fireballFlightPosition(1, 100, 400, 320, 77, p);
    expect(p.x).toBeCloseTo(320);
    expect(p.y).toBeCloseTo(77);
    // Moves upward (y decreasing in composite space) through the flight.
    let prevY = 401;
    for (let t = 0; t <= 1.0001; t += 0.1) {
      fireballFlightPosition(t, 100, 400, 320, 77, p);
      expect(p.y).toBeLessThan(prevY);
      prevY = p.y;
    }
    expect(fireballFlightOpacity(0)).toBe(1);
    expect(fireballFlightOpacity(1)).toBe(0);
  });
});

describe("quality and ring buffer", () => {
  it("derives active ember and trail counts from Effect quality within capacity", () => {
    expect(activeEmberCount({ emberCount: 128 }, 128)).toBe(128);
    expect(activeEmberCount({ emberCount: 24 }, 128)).toBe(24);
    expect(activeEmberCount({ emberCount: 999 }, 128)).toBe(128);
    expect(activeEmberCount({ emberCount: Number.NaN }, 128)).toBe(0);
    const cap = FIREBALL_VISUAL.TRAIL_CAPACITY;
    expect(activeTrailSamples({ emberCount: 128 }, cap)).toBe(cap);
    const low = activeTrailSamples({ emberCount: 24 }, cap);
    expect(low).toBeGreaterThanOrEqual(FIREBALL_VISUAL.MIN_TRAIL_SAMPLES);
    expect(low).toBeLessThan(cap);
  });

  it("wraps the trail ring and addresses samples by age", () => {
    const ring = createTrailRing();
    expect(trailSlot(ring, 0, 4)).toBe(-1);
    for (let i = 0; i < 6; i++) trailPush(ring, 4);
    expect(ring.count).toBe(4);
    expect(ring.head).toBe(1);
    expect(trailSlot(ring, 0, 4)).toBe(1);
    expect(trailSlot(ring, 1, 4)).toBe(0);
    expect(trailSlot(ring, 2, 4)).toBe(3);
    expect(trailSlot(ring, 3, 4)).toBe(2);
    expect(trailSlot(ring, 4, 4)).toBe(-1);
  });

  it("enables the visual only for the Spell with a context", () => {
    expect(fireballVisualEnabled("spell", ctx({}))).toBe(true);
    expect(fireballVisualEnabled("ghost", ctx({}))).toBe(false);
    expect(fireballVisualEnabled("spell", null)).toBe(false);
  });
});
