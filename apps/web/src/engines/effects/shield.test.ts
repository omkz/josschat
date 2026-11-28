import { describe, expect, it } from "vitest";
import { createShieldContext, reduceShield, type ShieldAction, type ShieldContext } from "./shield";

const start = (handId: number, now: number) =>
  ({ type: "gesture", pose: "shieldPose", handId, phase: "start", now }) as const;
const end = (handId: number, now: number) =>
  ({ type: "gesture", pose: "shieldPose", handId, phase: "end", now }) as const;
const toggle = (now: number) => ({ type: "fallback", action: "toggle", now }) as const;

function raisedByHand(handId: number): ShieldContext {
  return reduceShield(createShieldContext(), start(handId, 10)).context;
}

describe("reduceShield", () => {
  it("gesture start raises with the originating hand recorded", () => {
    const r = reduceShield(createShieldContext(), start(1, 10));
    expect(r.accepted).toBe(true);
    expect(r.context).toEqual({ state: "raised", raisedBy: "gesture", raisedByHandId: 1, enteredAt: 10 });
  });

  it("only the originating hand's pose end or loss lowers a gesture-raised Shield", () => {
    const raised = raisedByHand(1);
    for (const action of [end(2, 20), { type: "handLost", handId: 2, now: 20 } as const]) {
      const r = reduceShield(raised, action);
      expect(r.accepted).toBe(false);
      expect(r.context).toBe(raised);
    }
    expect(reduceShield(raised, end(1, 20)).context.state).toBe("lowered");
    expect(reduceShield(raised, { type: "handLost", handId: 1, now: 20 }).context.state).toBe("lowered");
  });

  it("manual raise has no originating hand and ignores every pose end and hand loss", () => {
    let ctx = reduceShield(createShieldContext(), toggle(5)).context;
    expect(ctx).toEqual({ state: "raised", raisedBy: "manual", raisedByHandId: null, enteredAt: 5 });
    for (const action of [end(0, 6), end(1, 7), start(1, 8), { type: "handLost", handId: 0, now: 9 } as const]) {
      const r = reduceShield(ctx, action);
      expect(r.accepted).toBe(false);
      expect(r.context).toBe(ctx);
      ctx = r.context;
    }
    expect(ctx.raisedByHandId).toBeNull();
    expect(reduceShield(ctx, toggle(10)).context.state).toBe("lowered");
  });

  it("reset lowers from any raised state", () => {
    for (const ctx of [raisedByHand(3), reduceShield(createShieldContext(), toggle(1)).context]) {
      const r = reduceShield(ctx, { type: "reset", reason: "cameraStopped", now: 50 });
      expect(r.accepted).toBe(true);
      expect(r.context).toEqual({ state: "lowered", raisedBy: null, raisedByHandId: null, enteredAt: 50 });
    }
  });

  it("rejects invalid actions without changing state", () => {
    const lowered = createShieldContext();
    expect(reduceShield(lowered, end(1, 1))).toEqual({ context: lowered, accepted: false });
    expect(reduceShield(lowered, { type: "handLost", handId: 1, now: 1 }).accepted).toBe(false);
    expect(reduceShield(lowered, toggle(Number.NaN)).accepted).toBe(false);
    const raised = raisedByHand(1);
    expect(reduceShield(raised, start(2, 20)).context).toBe(raised);
  });
});

const lost = (handId: number, now: number) => ({ type: "handLost", handId, now }) as const;
const reset = (reason: "effectChanged" | "cameraStopped", now: number) => ({ type: "reset", reason, now }) as const;
const LOWERED_LITERAL = { state: "lowered", raisedBy: null, raisedByHandId: null } as const;

function trace(actions: ShieldAction[], from: ShieldContext = createShieldContext()) {
  let ctx = from;
  return actions.map((action) => {
    const r = reduceShield(ctx, action);
    ctx = r.context;
    return { accepted: r.accepted, context: ctx };
  });
}

describe("reduceShield: invalid-action rejection (11.9)", () => {
  const LOWERED = createShieldContext();
  const GESTURE_RAISED = raisedByHand(1);
  const MANUAL_RAISED = reduceShield(LOWERED, toggle(5)).context;

  const fixtures: Array<[string, ShieldContext, ShieldAction]> = [
    ["lowered: pose end", LOWERED, end(1, 20)],
    ["lowered: handLost", LOWERED, lost(1, 20)],
    ["gesture-raised: start from the same hand", GESTURE_RAISED, start(1, 20)],
    ["gesture-raised: start from another hand", GESTURE_RAISED, start(2, 20)],
    ["gesture-raised: end from another hand", GESTURE_RAISED, end(2, 20)],
    ["gesture-raised: loss of another hand", GESTURE_RAISED, lost(2, 20)],
    ["manual-raised: start", MANUAL_RAISED, start(1, 20)],
    ["manual-raised: end", MANUAL_RAISED, end(1, 20)],
    ["manual-raised: handLost", MANUAL_RAISED, lost(0, 20)],
    ["negative hand id", LOWERED, start(-1, 20)],
    ["non-integer hand id", LOWERED, start(0.5, 20)],
    ["non-finite now", GESTURE_RAISED, end(1, Number.POSITIVE_INFINITY)],
  ];

  it.each(fixtures)("rejects %s and returns the same context", (_name, context, action) => {
    const snapshot = structuredClone(context);
    const r = reduceShield(context, action);
    expect(r.accepted).toBe(false);
    expect(r.context).toBe(context);
    expect(context).toEqual(snapshot);
  });
});

describe("reduceShield: raise and lower rules (10.1, 10.2, 10.5, 10.6)", () => {
  it("fallback toggle alternates lowered and raised (10.1)", () => {
    const steps = trace([toggle(1), toggle(2), toggle(3)]);
    expect(steps.map((s) => s.context.state)).toEqual(["raised", "lowered", "raised"]);
    expect(steps.every((s) => s.accepted)).toBe(true);
  });

  it("gesture start raises and the originating hand's end lowers (10.2)", () => {
    const steps = trace([start(4, 10), end(4, 20)]);
    expect(steps[0]!.context).toEqual({ state: "raised", raisedBy: "gesture", raisedByHandId: 4, enteredAt: 10 });
    expect(steps[1]!.context).toEqual({ ...LOWERED_LITERAL, enteredAt: 20 });
  });

  it("the originating hand's loss lowers a gesture-raised Shield, another hand's does not (10.5)", () => {
    const steps = trace([start(1, 10), lost(2, 20), end(2, 25), lost(1, 30)]);
    expect(steps.map((s) => [s.accepted, s.context.state])).toEqual([
      [true, "raised"],
      [false, "raised"],
      [false, "raised"],
      [true, "lowered"],
    ]);
  });

  it.each(["effectChanged", "cameraStopped"] as const)("reset (%s) lowers and clears the originating hand (10.6)", (reason) => {
    for (const ctx of [raisedByHand(2), reduceShield(createShieldContext(), toggle(1)).context]) {
      expect(reduceShield(ctx, reset(reason, 40)).context).toEqual({ ...LOWERED_LITERAL, enteredAt: 40 });
    }
    const lowered = createShieldContext();
    const r = reduceShield(lowered, reset(reason, 40));
    expect(r.accepted).toBe(true);
    expect(r.context).toBe(lowered);
  });

  it("a fallback toggle lowers a gesture-raised Shield and the later pose end is rejected (11.10)", () => {
    const steps = trace([start(1, 10), toggle(20), end(1, 30)]);
    expect(steps.map((s) => [s.accepted, s.context.state])).toEqual([
      [true, "raised"],
      [true, "lowered"],
      [false, "lowered"],
    ]);
  });
});

describe("reduceShield: manually raised Shield (11.12)", () => {
  it("keeps raisedByHandId === null for its whole lifetime, whatever arrives", () => {
    const actions: ShieldAction[] = [
      toggle(1),
      start(0, 2),
      end(0, 3),
      start(1, 4),
      lost(1, 5),
      end(1, 6),
      lost(0, 60_000),
    ];
    const steps = trace(actions);
    expect(steps[0]!.accepted).toBe(true);
    for (const step of steps) {
      expect(step.context).toEqual({ state: "raised", raisedBy: "manual", raisedByHandId: null, enteredAt: 1 });
    }
    expect(steps.slice(1).every((s) => !s.accepted)).toBe(true);
    // Only a toggle or a reset lowers it.
    const last = steps.at(-1)!.context;
    expect(reduceShield(last, toggle(70_000)).context.state).toBe("lowered");
    expect(reduceShield(last, reset("effectChanged", 70_000)).context.state).toBe("lowered");
  });

  it("a gesture can raise again only after the manual Shield is lowered, recording the new hand", () => {
    const steps = trace([toggle(1), start(3, 2), toggle(3), start(3, 4)]);
    expect(steps.map((s) => s.accepted)).toEqual([true, false, true, true]);
    expect(steps.at(-1)!.context).toMatchObject({ raisedBy: "gesture", raisedByHandId: 3 });
  });
});

describe("reduceShield: arrival order (11.8)", () => {
  it("applies each action against the result of the previous one", () => {
    // end before start: end rejected, start raises.
    expect(trace([end(1, 1), start(1, 2)]).map((s) => [s.accepted, s.context.state])).toEqual([
      [false, "lowered"],
      [true, "raised"],
    ]);
    // start before end: raise then lower.
    expect(trace([start(1, 1), end(1, 2)]).map((s) => [s.accepted, s.context.state])).toEqual([
      [true, "raised"],
      [true, "lowered"],
    ]);
    // The first raise wins; a later start from another hand cannot steal the Shield.
    const steps = trace([start(1, 1), start(2, 2), end(1, 3)]);
    expect(steps.map((s) => s.accepted)).toEqual([true, false, true]);
    expect(steps[1]!.context.raisedByHandId).toBe(1);
  });
});
