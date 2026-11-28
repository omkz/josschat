import { describe, expect, it } from "vitest";
import { EFFECT_DEFINITIONS, EFFECT_IDS } from "./effects";
import { FALLBACK_CONTROLS } from "./fallbackAvailability";
import { CONTROL_ONLY_GESTURE, describeGestureHint } from "./gestureHint";

describe("describeGestureHint (Requirement 7.4)", () => {
  it.each(EFFECT_IDS)("lists every Fallback_Control of %s exactly once, in control order", (effect) => {
    const rows = describeGestureHint(effect);
    expect(rows.map((r) => r.fallbackControl)).toEqual(FALLBACK_CONTROLS[effect].map((c) => c.label));
  });

  it.each(EFFECT_IDS)("gives every gesture-driven action of %s a gesture description", (effect) => {
    const rows = describeGestureHint(effect);
    EFFECT_DEFINITIONS[effect].gestures.forEach((entry, i) => {
      const row = rows[i]!;
      expect(row.action).toBe(entry.action);
      expect(row.gestureDriven).toBe(entry.gesture !== null);
      expect(row.gesture).toBe(entry.gesture ?? CONTROL_ONLY_GESTURE);
      expect(row.gesture.length).toBeGreaterThan(0);
    });
  });

  it("labels Ghost's Return to neutral as control-only", () => {
    const row = describeGestureHint("ghost").find((r) => r.fallbackControl === "Return to neutral");
    expect(row).toMatchObject({ gestureDriven: false, gesture: CONTROL_ONLY_GESTURE, provisional: false });
  });

  it("marks only the Shield binding as provisional (Requirement 10.4)", () => {
    const provisional = EFFECT_IDS.flatMap((e) => describeGestureHint(e)).filter((r) => r.provisional);
    expect(provisional.map((r) => r.fallbackControl)).toEqual(["Toggle Shield"]);
    expect(provisional[0]!.gesture).toMatch(/four fingers/i);
  });
});
