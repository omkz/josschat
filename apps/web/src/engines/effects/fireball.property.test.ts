/**
 * Feature: m1-local-ar-playground, Property 1: Fireball ends in a defined state
 * with at most one release per summon, the lock is consistent with sequence
 * kind, and a manual takeover is irreversible and un-cancellable by hand loss.
 *
 * **Validates: Requirements 9.14, 5.14, 5.17, 9.22** (and the model-based
 * check of Requirement 9.15).
 *
 * The reducer interprets `FIREBALL_TRANSITIONS`, so the reference model below
 * is written independently from design.md's "Fireball transition table" as a
 * plain switch and does not read the table.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  FIREBALL,
  createFireballContext,
  reduceFireball,
  type FireballAction,
  type FireballContext,
  type FireballState,
} from "./fireball";

const STATES: readonly FireballState[] = ["idle", "summoned", "charging", "released", "cooldown"];

interface ModelResult {
  readonly context: FireballContext;
  readonly accepted: boolean;
}

/** Independent reference model of the design.md Fireball transition table. */
function referenceModel(ctx: FireballContext, a: FireballAction): ModelResult {
  const reject: ModelResult = { context: ctx, accepted: false };
  const go = (
    state: FireballState,
    lockedHandId: number | null,
    sequenceKind: FireballContext["sequenceKind"],
  ): ModelResult => ({ context: { state, lockedHandId, sequenceKind, enteredAt: a.now }, accepted: true });
  const toIdle = (): ModelResult => go("idle", null, "none");
  const isLockedHand = (handId: number): boolean =>
    ctx.sequenceKind === "gesture" && ctx.lockedHandId === handId;
  const isStart = (pose: "openPalm" | "fist"): boolean =>
    a.type === "gesture" && a.phase === "start" && a.pose === pose;

  // Requirement 9.12: effect change or camera stop ends any active sequence.
  if (a.type === "reset") {
    return ctx.state === "idle" ? reject : toIdle();
  }

  switch (ctx.state) {
    case "idle":
      if (a.type === "gesture" && isStart("openPalm")) return go("summoned", a.handId, "gesture");
      if (a.type === "fallback" && a.action === "summon") return go("summoned", null, "manual");
      return reject;

    case "summoned":
    case "charging": {
      const next: FireballState = ctx.state === "summoned" ? "charging" : "released";
      const advancePose = ctx.state === "summoned" ? "fist" : "openPalm";
      const advanceFallback = ctx.state === "summoned" ? "charge" : "release";
      if (a.type === "gesture" && isStart(advancePose) && isLockedHand(a.handId)) {
        return go(next, ctx.lockedHandId, ctx.sequenceKind);
      }
      if (a.type === "fallback" && a.action === advanceFallback) {
        // Manual continues; gesture is converted to manual (one-way takeover).
        return go(next, null, "manual");
      }
      if (a.type === "fallback" && a.action === "cancel") return toIdle();
      if (a.type === "handLost" && isLockedHand(a.handId)) return toIdle();
      return reject;
    }

    case "released":
      if (a.type === "tick" && a.now - ctx.enteredAt >= FIREBALL.FLIGHT_DURATION_MS) {
        return go("cooldown", ctx.lockedHandId, ctx.sequenceKind);
      }
      return reject;

    case "cooldown":
      if (a.type === "tick" && a.now - ctx.enteredAt >= FIREBALL.COOLDOWN_MS) return toIdle();
      return reject;
  }
}

// ---------------------------------------------------------------------------
// Generators: arbitrary action sequences with monotonic `now`.
// ---------------------------------------------------------------------------

type Step =
  | { kind: "gesture"; pose: "openPalm" | "fist"; phase: "start" | "end"; handId: number }
  | { kind: "fallback"; action: "summon" | "charge" | "release" | "cancel" }
  | { kind: "handLost"; handId: number }
  | { kind: "tick" }
  | { kind: "reset" };

const handIdArb = fc.integer({ min: 1, max: 3 });

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("gesture" as const),
      pose: fc.constantFrom("openPalm" as const, "fist" as const),
      phase: fc.constantFrom("start" as const, "start" as const, "end" as const),
      handId: handIdArb,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("fallback" as const),
      action: fc.constantFrom("summon" as const, "charge" as const, "release" as const, "cancel" as const),
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("handLost" as const), handId: handIdArb }) },
  { weight: 3, arbitrary: fc.constant({ kind: "tick" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "reset" as const }) },
);

/** Time advance per step; spans both sides of the flight and cooldown thresholds. */
const deltaArb = fc.oneof(
  fc.integer({ min: 0, max: 50 }),
  fc.integer({ min: 0, max: FIREBALL.FLIGHT_DURATION_MS + 200 }),
);

const actionsArb: fc.Arbitrary<FireballAction[]> = fc
  .array(fc.tuple(deltaArb, stepArb), { minLength: 0, maxLength: 80 })
  .map((pairs) => {
    let now = 0;
    return pairs.map(([delta, step]): FireballAction => {
      now += delta;
      switch (step.kind) {
        case "gesture":
          return { type: "gesture", pose: step.pose, phase: step.phase, handId: step.handId, now };
        case "fallback":
          return { type: "fallback", action: step.action, now };
        case "handLost":
          return { type: "handLost", handId: step.handId, now };
        case "tick":
          return { type: "tick", now };
        case "reset":
          return { type: "reset", now };
      }
    });
  });

// ---------------------------------------------------------------------------
// Property
// ---------------------------------------------------------------------------

describe("Property 1: Fireball invariant", () => {
  it("holds for arbitrary action sequences and matches the reference model", () => {
    let takeovers = 0;
    let releases = 0;

    fc.assert(
      fc.property(actionsArb, (actions) => {
        let ctx = createFireballContext();
        let model = createFireballContext();
        let releasedInSpan = false;

        for (const action of actions) {
          const prev = ctx;
          const result = reduceFireball(prev, action);
          const next = result.context;

          // Requirement 9.15: deterministic, matches the independent reference model.
          const expected = referenceModel(model, action);
          expect(result.accepted).toBe(expected.accepted);
          expect(next).toEqual(expected.context);
          model = expected.context;

          // Rejections leave the context unchanged (same object).
          if (!result.accepted) expect(next).toBe(prev);

          // Defined state (9.14).
          expect(STATES).toContain(next.state);

          // Lock consistency (5.14, 5.17).
          if (next.state === "idle") {
            expect(next.lockedHandId).toBeNull();
            expect(next.sequenceKind).toBe("none");
          }
          if (next.sequenceKind === "gesture") expect(next.lockedHandId).not.toBeNull();
          if (next.sequenceKind === "manual") expect(next.lockedHandId).toBeNull();
          if (next.sequenceKind === "none") expect(next.state).toBe("idle");

          // One-way manual conversion within a sequence (9.22, glossary Manual_Sequence).
          if (prev.sequenceKind === "manual" && next.state !== "idle") {
            expect(next.sequenceKind).toBe("manual");
            expect(next.lockedHandId).toBeNull();
          }
          if (prev.sequenceKind === "gesture" && next.sequenceKind === "manual") takeovers += 1;

          // Hand loss never affects a Manual_Sequence (9.22).
          if (action.type === "handLost" && prev.sequenceKind === "manual") {
            expect(result.accepted).toBe(false);
            expect(next.state).toBe(prev.state);
          }

          // At most one release per summon (9.14): a second entry into `released`
          // requires an intervening return to idle.
          if (prev.state !== "released" && next.state === "released") {
            expect(releasedInSpan).toBe(false);
            releasedInSpan = true;
            releases += 1;
          }
          if (next.state === "idle") releasedInSpan = false;

          ctx = next;
        }

        expect(STATES).toContain(ctx.state);
      }),
      { numRuns: 500 },
    );

    // Guard against a vacuous generator: the interesting paths must be exercised.
    expect(takeovers).toBeGreaterThan(0);
    expect(releases).toBeGreaterThan(0);
  });
});
