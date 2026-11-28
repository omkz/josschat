import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ShieldContext } from "../../effects/shield";
import type { RenderHand, RenderLandmark } from "../effectVisual";
import {
  SHIELD_VISUAL,
  advanceShieldTime,
  palmCentre,
  selectShieldAnchor,
  shieldActivationTarget,
  shieldDissolveWeight,
  shieldRadiusPx,
  stepShieldActivation,
} from "./shieldLogic";

function hand(id: number, x: number, y: number, count = 21): RenderHand {
  const landmarks: RenderLandmark[] = [];
  for (let i = 0; i < count; i += 1) landmarks.push({ x, y, z: 0 });
  return { id, landmarks };
}

const lowered: ShieldContext = { state: "lowered", raisedBy: null, raisedByHandId: null, enteredAt: 0 };
const manual: ShieldContext = { state: "raised", raisedBy: "manual", raisedByHandId: null, enteredAt: 0 };
const gesture = (handId: number): ShieldContext => ({
  state: "raised",
  raisedBy: "gesture",
  raisedByHandId: handId,
  enteredAt: 0,
});

describe("SHIELD_VISUAL constants", () => {
  it("places the Shield Fallback_Anchor at the centre of unmirrored space (Req 10.12)", () => {
    expect(SHIELD_VISUAL.FALLBACK_ANCHOR).toEqual({ x: 0.5, y: 0.5 });
  });
});

describe("shieldActivationTarget", () => {
  it("is 1 only while Spell is active and the Shield is raised", () => {
    expect(shieldActivationTarget("spell", manual)).toBe(1);
    expect(shieldActivationTarget("spell", gesture(1))).toBe(1);
    expect(shieldActivationTarget("spell", lowered)).toBe(0);
    expect(shieldActivationTarget("ghost", manual)).toBe(0);
    expect(shieldActivationTarget(null, manual)).toBe(0);
    expect(shieldActivationTarget("spell", null)).toBe(0);
  });
});

describe("stepShieldActivation", () => {
  it("takes RAISE_MS to raise and LOWER_MS to lower", () => {
    expect(stepShieldActivation(0, 1, SHIELD_VISUAL.RAISE_MS / 2, false)).toBeCloseTo(0.5);
    expect(stepShieldActivation(0, 1, SHIELD_VISUAL.RAISE_MS, false)).toBe(1);
    expect(stepShieldActivation(1, 0, SHIELD_VISUAL.LOWER_MS / 2, false)).toBeCloseTo(0.5);
    expect(stepShieldActivation(1, 0, SHIELD_VISUAL.LOWER_MS, false)).toBe(0);
  });

  it("uses the short opacity fade under Reduced_Motion", () => {
    expect(stepShieldActivation(0, 1, SHIELD_VISUAL.REDUCED_MOTION_FADE_MS, true)).toBe(1);
    expect(stepShieldActivation(1, 0, SHIELD_VISUAL.REDUCED_MOTION_FADE_MS, true)).toBe(0);
    expect(shieldDissolveWeight(true)).toBe(0);
    expect(shieldDissolveWeight(false)).toBe(1);
  });

  it("ignores non-finite or negative deltas", () => {
    expect(stepShieldActivation(0.4, 1, Number.NaN, false)).toBe(0.4);
    expect(stepShieldActivation(0.4, 1, -50, false)).toBe(0.4);
  });

  it("stays in [0,1] and moves monotonically toward the target", () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1, max: 2, noNaN: true }),
        fc.constantFrom<0 | 1>(0, 1),
        fc.double({ min: 0, max: 1000, noNaN: true }),
        fc.boolean(),
        (current, target, delta, reduced) => {
          const next = stepShieldActivation(current, target, delta, reduced);
          const from = Math.min(1, Math.max(0, current));
          expect(next).toBeGreaterThanOrEqual(0);
          expect(next).toBeLessThanOrEqual(1);
          if (target === 1) expect(next).toBeGreaterThanOrEqual(from);
          else expect(next).toBeLessThanOrEqual(from);
        },
      ),
    );
  });
});

describe("advanceShieldTime", () => {
  it("slows surface animation under Reduced_Motion and wraps", () => {
    expect(advanceShieldTime(0, 1000, false)).toBeCloseTo(1);
    expect(advanceShieldTime(0, 1000, true)).toBeCloseTo(SHIELD_VISUAL.REDUCED_MOTION_TIME_SCALE);
    expect(advanceShieldTime(SHIELD_VISUAL.TIME_WRAP_S - 0.5, 1000, false)).toBeCloseTo(0.5);
  });
});

describe("shieldRadiusPx", () => {
  it("scales with the shorter composite side", () => {
    expect(shieldRadiusPx({ width: 640, height: 480 })).toBeCloseTo(480 * SHIELD_VISUAL.RADIUS_FRACTION);
  });
});

describe("palmCentre", () => {
  it("averages wrist and MCP landmarks", () => {
    const h = hand(1, 0, 0);
    const pts = h.landmarks as RenderLandmark[];
    pts[0] = { x: 0.2, y: 0.4 };
    pts[5] = { x: 0.4, y: 0.4 };
    pts[9] = { x: 0.4, y: 0.6 };
    pts[17] = { x: 0.2, y: 0.6 };
    const out = { x: -1, y: -1 };
    expect(palmCentre(h, out)).toBe(true);
    expect(out.x).toBeCloseTo(0.3);
    expect(out.y).toBeCloseTo(0.5);
  });

  it("rejects incomplete or non-finite landmarks without writing", () => {
    const out = { x: -1, y: -1 };
    expect(palmCentre(hand(1, 0.3, 0.3, 5), out)).toBe(false);
    expect(palmCentre(hand(1, Number.NaN, 0.3), out)).toBe(false);
    expect(out).toEqual({ x: -1, y: -1 });
  });
});

describe("selectShieldAnchor (Req 10.11, 10.12)", () => {
  it("returns null while lowered", () => {
    expect(selectShieldAnchor(lowered, [hand(1, 0.3, 0.3)], { x: 0, y: 0 })).toBeNull();
    expect(selectShieldAnchor(null, [], { x: 0, y: 0 })).toBeNull();
  });

  it("anchors a gesture-raised Shield to the originating hand", () => {
    const out = { x: 0, y: 0 };
    expect(selectShieldAnchor(gesture(2), [hand(1, 0.1, 0.1), hand(2, 0.7, 0.3)], out)).toBe("landmark");
    expect(out.x).toBeCloseTo(0.7);
    expect(out.y).toBeCloseTo(0.3);
  });

  it("uses the Fallback_Anchor when the originating hand is missing, never another hand", () => {
    const out = { x: 0, y: 0 };
    expect(selectShieldAnchor(gesture(2), [hand(1, 0.1, 0.1)], out)).toBe("fallback");
    expect(out).toEqual(SHIELD_VISUAL.FALLBACK_ANCHOR);
    expect(selectShieldAnchor(gesture(2), [hand(2, 0.7, 0.3, 3)], out)).toBe("fallback");
  });

  it("uses the Fallback_Anchor for a manual raise even with hands visible", () => {
    const out = { x: 0, y: 0 };
    expect(selectShieldAnchor(manual, [hand(1, 0.1, 0.1)], out)).toBe("fallback");
    expect(out).toEqual(SHIELD_VISUAL.FALLBACK_ANCHOR);
  });
});
