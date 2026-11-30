import { describe, expect, it } from "vitest";
import {
  COMBO,
  COMBO_FIREBALL_TIMING,
  FIREBALL,
  M1_FIREBALL_TIMING,
  createFireballContext,
  reduceFireball,
  type FireballAction,
  type FireballContext,
  type FireballTiming,
} from "./fireball";

function run(
  actions: FireballAction[],
  start: FireballContext = createFireballContext(),
  timing: FireballTiming = M1_FIREBALL_TIMING,
): FireballContext {
  return actions.reduce((ctx, action) => reduceFireball(ctx, action, timing).context, start);
}

const palm = (handId: number, now: number): FireballAction => ({ type: "gesture", pose: "openPalm", phase: "start", handId, now });
const fist = (handId: number, now: number): FireballAction => ({ type: "gesture", pose: "fist", phase: "start", handId, now });

describe("reduceFireball", () => {
  it("runs a full gesture-driven cast and returns to idle with the lock cleared", () => {
    const t1 = 100;
    const t2 = 200;
    const t3 = 300;
    const t4 = t3 + FIREBALL.FLIGHT_DURATION_MS;
    const t5 = t4 + FIREBALL.COOLDOWN_MS;
    let ctx = run([palm(1, t1)]);
    expect(ctx).toEqual({ state: "summoned", lockedHandId: 1, sequenceKind: "gesture", enteredAt: t1 });
    ctx = run([fist(1, t2), palm(1, t3)], ctx);
    expect(ctx.state).toBe("released");
    ctx = run([{ type: "tick", now: t4 - 1 }], ctx);
    expect(ctx.state).toBe("released");
    ctx = run([{ type: "tick", now: t4 }, { type: "tick", now: t5 }], ctx);
    expect(ctx).toEqual({ state: "idle", lockedHandId: null, sequenceKind: "none", enteredAt: t5 });
  });

  it("rejects gestures from a hand other than the Locked_Hand and returns the same context", () => {
    const summoned = run([palm(1, 0)]);
    const result = reduceFireball(summoned, fist(2, 10));
    expect(result.accepted).toBe(false);
    expect(result.context).toBe(summoned);
  });

  it("converts to a Manual_Sequence on a fallback action mid-sequence, one way", () => {
    const takeover = reduceFireball(run([palm(1, 0)]), { type: "fallback", action: "charge", now: 10 });
    expect(takeover.rule).toBe("summoned.charge.takeover");
    expect(takeover.context).toMatchObject({ state: "charging", lockedHandId: null, sequenceKind: "manual" });
    // Gestures and hand loss no longer affect the sequence.
    expect(reduceFireball(takeover.context, palm(1, 20)).accepted).toBe(false);
    expect(reduceFireball(takeover.context, { type: "handLost", handId: 1, now: 5000 }).accepted).toBe(false);
  });

  it("cancels a Gesture_Driven_Sequence when the Locked_Hand is lost, but not for another hand", () => {
    const summoned = run([palm(1, 0)]);
    expect(reduceFireball(summoned, { type: "handLost", handId: 2, now: 10 }).accepted).toBe(false);
    const lost = reduceFireball(summoned, { type: "handLost", handId: 1, now: 10 });
    expect(lost.context).toEqual({ state: "idle", lockedHandId: null, sequenceKind: "none", enteredAt: 10 });
  });

  it("ignores gestures and fallbacks during released and cooldown, and reset returns to idle", () => {
    const released = run([{ type: "fallback", action: "summon", now: 0 }, { type: "fallback", action: "charge", now: 1 }, { type: "fallback", action: "release", now: 2 }]);
    expect(released.state).toBe("released");
    for (const action of [palm(1, 3), { type: "fallback", action: "cancel", now: 3 } as const]) {
      expect(reduceFireball(released, action).context).toBe(released);
    }
    expect(reduceFireball(released, { type: "reset", now: 4 }).context.state).toBe("idle");
    const idle = createFireballContext();
    expect(reduceFireball(idle, { type: "reset", now: 4 }).context).toBe(idle);
  });
});

const palmEnd = (handId: number, now: number): FireballAction => ({ type: "gesture", pose: "openPalm", phase: "end", handId, now });
const fistEnd = (handId: number, now: number): FireballAction => ({ type: "gesture", pose: "fist", phase: "end", handId, now });
const fb = (action: "summon" | "charge" | "release" | "cancel", now: number): FireballAction => ({ type: "fallback", action, now });
const lost = (handId: number, now: number): FireballAction => ({ type: "handLost", handId, now });
const tick = (now: number): FireballAction => ({ type: "tick", now });

const IDLE = createFireballContext();
const SUMMONED_GESTURE = run([palm(1, 0)]);
const SUMMONED_MANUAL = run([fb("summon", 0)]);
const CHARGING_GESTURE = run([palm(1, 0), fist(1, 10)]);
const CHARGING_MANUAL = run([fb("summon", 0), fb("charge", 10)]);
const RELEASED = run([fb("summon", 0), fb("charge", 10), fb("release", 20)]);
const COOLDOWN = run([tick(20 + FIREBALL.FLIGHT_DURATION_MS)], RELEASED);

describe("reduceFireball: invalid-action rejection (11.9)", () => {
  const fixtures: Array<[string, FireballContext, FireballAction]> = [
    ["idle: fist start", IDLE, fist(1, 1)],
    ["idle: gesture end", IDLE, palmEnd(1, 1)],
    ["idle: fallback charge", IDLE, fb("charge", 1)],
    ["idle: fallback release", IDLE, fb("release", 1)],
    ["idle: fallback cancel", IDLE, fb("cancel", 1)],
    ["idle: handLost", IDLE, lost(1, 1)],
    ["idle: tick", IDLE, tick(1)],
    ["summoned/gesture: palm start again", SUMMONED_GESTURE, palm(1, 5)],
    ["summoned/gesture: fist from another hand", SUMMONED_GESTURE, fist(2, 5)],
    ["summoned/gesture: palm end", SUMMONED_GESTURE, palmEnd(1, 5)],
    ["summoned/gesture: fallback summon", SUMMONED_GESTURE, fb("summon", 5)],
    ["summoned/gesture: fallback release", SUMMONED_GESTURE, fb("release", 5)],
    ["summoned/gesture: handLost of another hand", SUMMONED_GESTURE, lost(2, 5)],
    ["summoned/gesture: tick", SUMMONED_GESTURE, tick(1e6)],
    ["summoned/manual: fist start", SUMMONED_MANUAL, fist(1, 5)],
    ["summoned/manual: handLost", SUMMONED_MANUAL, lost(0, 5)],
    ["charging/gesture: palm from another hand", CHARGING_GESTURE, palm(2, 20)],
    ["charging/gesture: fist start again", CHARGING_GESTURE, fist(1, 20)],
    ["charging/gesture: fist end", CHARGING_GESTURE, fistEnd(1, 20)],
    ["charging/gesture: fallback charge", CHARGING_GESTURE, fb("charge", 20)],
    ["charging/manual: palm start", CHARGING_MANUAL, palm(1, 20)],
    ["charging/manual: fallback summon", CHARGING_MANUAL, fb("summon", 20)],
    ["released: tick before flight ends", RELEASED, tick(20 + FIREBALL.FLIGHT_DURATION_MS - 1)],
    ["released: fallback summon", RELEASED, fb("summon", 30)],
    ["released: palm start", RELEASED, palm(1, 30)],
    ["cooldown: tick before cooldown ends", COOLDOWN, tick(COOLDOWN.enteredAt + FIREBALL.COOLDOWN_MS - 1)],
    ["cooldown: fallback summon", COOLDOWN, fb("summon", COOLDOWN.enteredAt + 1)],
    ["cooldown: palm start", COOLDOWN, palm(1, COOLDOWN.enteredAt + 1)],
    ["cooldown: fallback cancel", COOLDOWN, fb("cancel", COOLDOWN.enteredAt + 1)],
  ];

  it.each(fixtures)("rejects %s and returns the same context", (_name, context, action) => {
    const snapshot = structuredClone(context);
    const result = reduceFireball(context, action);
    expect(result).toEqual({ context, accepted: false, rule: null });
    expect(result.context).toBe(context);
    expect(context).toEqual(snapshot);
  });
});

describe("reduceFireball: arrival order (11.8)", () => {
  function trace(actions: FireballAction[]) {
    let ctx = createFireballContext();
    return actions.map((action) => {
      const r = reduceFireball(ctx, action);
      ctx = r.context;
      return r.rule;
    });
  }

  it("applies each action against the result of the previous one", () => {
    expect(trace([fb("summon", 0), fb("charge", 1), fb("release", 2)])).toEqual([
      "idle.summon.fallback",
      "summoned.charge.fallback",
      "charging.release.fallback",
    ]);
    // Same actions, different arrival order: out-of-order ones are rejected, not reordered.
    expect(trace([fb("release", 0), fb("charge", 1), fb("summon", 2)])).toEqual([null, null, "idle.summon.fallback"]);
    expect(trace([fb("summon", 0), fb("release", 1), fb("charge", 2)])).toEqual([
      "idle.summon.fallback",
      null,
      "summoned.charge.fallback",
    ]);
  });

  it("a cancel arriving before a release prevents the cast; after it, the cancel is rejected", () => {
    expect(run([fb("cancel", 30), fb("release", 31)], CHARGING_MANUAL).state).toBe("idle");
    expect(run([fb("release", 30), fb("cancel", 31)], CHARGING_MANUAL).state).toBe("released");
  });
});

describe("reduceFireball: gesture end and retrigger after a manual action (11.10, 11.11)", () => {
  it("gesture-end events after a manual takeover leave the manual result unchanged", () => {
    const charging = reduceFireball(SUMMONED_GESTURE, fb("charge", 10)).context;
    for (const action of [palmEnd(1, 11), fistEnd(1, 12)]) {
      expect(reduceFireball(charging, action).context).toBe(charging);
    }
    const released = reduceFireball(CHARGING_GESTURE, fb("release", 20)).context;
    expect(released).toMatchObject({ state: "released", lockedHandId: null, sequenceKind: "manual" });
    for (const action of [palmEnd(1, 21), fistEnd(1, 22)]) {
      expect(reduceFireball(released, action).context).toBe(released);
    }
  });

  it("the formerly locked hand cannot drive a Manual_Sequence after takeover", () => {
    const charging = reduceFireball(SUMMONED_GESTURE, fb("charge", 10)).context;
    // A held open palm re-reported by the old Locked_Hand does not release the manual charge.
    expect(reduceFireball(charging, palm(1, 11)).accepted).toBe(false);
    expect(reduceFireball(charging, fist(1, 11)).accepted).toBe(false);
  });
});

describe("reduceFireball: Tracking_Loss, Manual_Sequence vs Gesture_Driven_Sequence (9.10, 9.17-9.19, 9.22)", () => {
  const LONG_AFTER = 60_000; // far beyond any loss grace period

  it.each([
    ["summoned", SUMMONED_GESTURE],
    ["charging", CHARGING_GESTURE],
  ] as const)("a Gesture_Driven_Sequence %s cancels to idle when the Locked_Hand is lost", (_s, ctx) => {
    const r = reduceFireball(ctx, lost(1, LONG_AFTER));
    expect(r.accepted).toBe(true);
    expect(r.context).toEqual({ state: "idle", lockedHandId: null, sequenceKind: "none", enteredAt: LONG_AFTER });
  });

  it("the Locked_Hand loss cancels even while another hand is visible and gesturing (9.17)", () => {
    // Hand 2 is visible and opens its palm; it cannot take over the lock.
    let ctx = CHARGING_GESTURE;
    expect(reduceFireball(ctx, palm(2, 50)).accepted).toBe(false);
    ctx = reduceFireball(ctx, lost(1, 60)).context;
    expect(ctx.state).toBe("idle");
  });

  it.each([
    ["summoned", SUMMONED_MANUAL],
    ["charging", CHARGING_MANUAL],
  ] as const)("a Manual_Sequence %s survives any hand loss and ticks of any duration", (_s, ctx) => {
    let current = ctx;
    for (const action of [lost(0, 100), lost(1, 200), tick(LONG_AFTER), lost(7, LONG_AFTER * 2), tick(LONG_AFTER * 3)]) {
      const r = reduceFireball(current, action);
      expect(r.accepted).toBe(false);
      expect(r.context).toBe(current);
      current = r.context;
    }
    expect(current).toBe(ctx);
  });

  it("a Manual_Sequence stays operable through Fallback_Controls after the loss", () => {
    const afterLoss = run([lost(1, 100), tick(LONG_AFTER)], SUMMONED_MANUAL);
    const released = run([fb("charge", LONG_AFTER + 1), fb("release", LONG_AFTER + 2)], afterLoss);
    expect(released).toMatchObject({ state: "released", sequenceKind: "manual", lockedHandId: null });
  });

  it("a gesture sequence converted by a manual takeover becomes immune to the old hand's loss", () => {
    const converted = reduceFireball(SUMMONED_GESTURE, fb("charge", 10)).context;
    expect(reduceFireball(converted, lost(1, LONG_AFTER)).context).toBe(converted);
  });

  it("exposes the anchor source the Render_Engine needs: Locked_Hand for gesture, none for manual (9.18, 9.19)", () => {
    // Reducer-observable half only: Render_Engine uses lockedHandId when sequenceKind is
    // "gesture" and the Fallback_Anchor otherwise. Anchor placement and the
    // Anchor_Transition are covered by render tests.
    for (const ctx of [SUMMONED_GESTURE, CHARGING_GESTURE]) {
      expect(ctx).toMatchObject({ sequenceKind: "gesture", lockedHandId: 1 });
    }
    for (const ctx of [SUMMONED_MANUAL, CHARGING_MANUAL, reduceFireball(SUMMONED_GESTURE, fb("charge", 10)).context]) {
      expect(ctx).toMatchObject({ sequenceKind: "manual", lockedHandId: null });
    }
    expect(FIREBALL.FALLBACK_ANCHOR).toEqual({ x: 0.5, y: 0.85 });
  });
});

describe("reduceFireball: combo timing (M3.2 Requirements 2.3, 2.4, 5.2-5.4, 5.8)", () => {
  const T = COMBO_FIREBALL_TIMING;
  const combo = (ctx: FireballContext, action: FireballAction) => reduceFireball(ctx, action, T);
  const comboRun = (actions: FireballAction[], start?: FireballContext) => run(actions, start, T);
  const IDLE_AT_0 = createFireballContext();
  const CHARGED_AT_100 = comboRun([palm(1, 0), fist(1, 100)]);

  it("a full combo yields exactly one charging.release.gesture", () => {
    const actions = [palm(1, 0), fist(1, 100), palm(1, 100 + COMBO.MIN_CHARGE_MS), palm(1, 600), tick(700)];
    let ctx = IDLE_AT_0;
    const rules = actions.map((action) => {
      const r = combo(ctx, action);
      ctx = r.context;
      return r.rule;
    });
    expect(rules.filter((rule) => rule === "charging.release.gesture")).toHaveLength(1);
    expect(rules.slice(0, 3)).toEqual(["idle.summon.gesture", "summoned.charge.gesture", "charging.release.gesture"]);
    expect(ctx.state).toBe("released");
  });

  it("a release before the Minimum_Charge resets to idle", () => {
    const r = combo(CHARGED_AT_100, palm(1, 100 + COMBO.MIN_CHARGE_MS - 1));
    expect(r.rule).toBe("charging.release.early");
    expect(r.context).toEqual({ state: "idle", lockedHandId: null, sequenceKind: "none", enteredAt: 499 });
  });

  it("resets on the summon timeout at 2000 ms and the charge timeout at 4000 ms", () => {
    const summoned = comboRun([palm(1, 0)]);
    expect(combo(summoned, tick(COMBO.SUMMON_TIMEOUT_MS - 1)).accepted).toBe(false);
    expect(combo(summoned, tick(COMBO.SUMMON_TIMEOUT_MS))).toMatchObject({ rule: "summoned.timeout", context: { state: "idle" } });
    expect(combo(CHARGED_AT_100, tick(100 + COMBO.CHARGE_TIMEOUT_MS - 1)).accepted).toBe(false);
    expect(combo(CHARGED_AT_100, tick(100 + COMBO.CHARGE_TIMEOUT_MS))).toMatchObject({
      rule: "charging.timeout",
      context: { state: "idle", lockedHandId: null, sequenceKind: "none" },
    });
  });

  it("rejects a new summon until 1500 ms after the release", () => {
    const releaseAt = 600;
    const released = comboRun([palm(1, releaseAt)], CHARGED_AT_100);
    expect(released.state).toBe("released");
    const cooldown = comboRun([tick(releaseAt + FIREBALL.FLIGHT_DURATION_MS)], released);
    expect(cooldown.state).toBe("cooldown");
    const justBefore = releaseAt + COMBO.COOLDOWN_MS - 1;
    expect(combo(cooldown, palm(2, justBefore)).accepted).toBe(false);
    expect(combo(cooldown, tick(justBefore)).accepted).toBe(false);
    const idle = comboRun([tick(releaseAt + COMBO.COOLDOWN_MS)], cooldown);
    expect(idle.state).toBe("idle");
    expect(combo(idle, palm(2, releaseAt + COMBO.COOLDOWN_MS)).rule).toBe("idle.summon.gesture");
  });

  it("deadline first: a Fist after 2000 ms with no tick in between resets instead of charging", () => {
    const r = combo(comboRun([palm(1, 0)]), fist(1, COMBO.SUMMON_TIMEOUT_MS));
    expect(r.rule).toBe("summoned.timeout");
    expect(r.context.state).toBe("idle");
  });

  it("deadline first: an Open_Palm after 4000 ms with no tick in between resets instead of releasing", () => {
    const r = combo(CHARGED_AT_100, palm(1, 100 + COMBO.CHARGE_TIMEOUT_MS));
    expect(r.rule).toBe("charging.timeout");
    expect(r.context.state).toBe("idle");
  });

  it("M1 timing never applies the timeout or early-release rows", () => {
    const late = 1e6;
    const summoned = run([palm(1, 0)]);
    expect(reduceFireball(summoned, tick(late)).accepted).toBe(false);
    const charging = reduceFireball(summoned, fist(1, late));
    expect(charging.rule).toBe("summoned.charge.gesture");
    expect(reduceFireball(charging.context, tick(late * 2)).accepted).toBe(false);
    expect(reduceFireball(charging.context, palm(1, late + 1)).rule).toBe("charging.release.gesture");
    expect(reduceFireball(charging.context, palm(1, late * 3)).rule).toBe("charging.release.gesture");
  });
});
