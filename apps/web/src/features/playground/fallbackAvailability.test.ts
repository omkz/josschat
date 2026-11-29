import { describe, expect, it } from "vitest";
import { reduceFireball, type FireballContext } from "../../engines/effects/fireball";
import { GHOST, reduceGhost } from "../../engines/effects/ghost";
import { EFFECT_DEFINITIONS, EFFECT_IDS } from "./effects";
import {
  applyFallback,
  computeFallbackAvailability,
  describeFallbackControls,
  evaluateFallbackValidity,
  FALLBACK_CONTROLS,
  FALLBACK_REASONS,
  fallbackGateReason,
  fallbackRecheckAt,
  type FallbackAvailabilityInput,
} from "./fallbackAvailability";
import { createEffectContexts, type EffectContexts } from "./orchestrator";

const base = (overrides: Partial<FallbackAvailabilityInput> = {}): FallbackAvailabilityInput => ({
  cameraState: "active",
  phase: "running",
  activeEffect: "spell",
  effects: createEffectContexts(),
  now: 1000,
  ...overrides,
});

const byId = (views: readonly { id: string; enabled: boolean; reason: string | null }[]) =>
  Object.fromEntries(views.map((v) => [v.id, { enabled: v.enabled, reason: v.reason }]));

function withFireball(fireball: FireballContext): EffectContexts {
  return { ...createEffectContexts(), fireball };
}

describe("FALLBACK_CONTROLS (11.1)", () => {
  it("has one control per gesture-driven action, labelled like the gesture hint", () => {
    for (const effect of EFFECT_IDS) {
      expect(FALLBACK_CONTROLS[effect].map((c) => c.label)).toEqual(
        EFFECT_DEFINITIONS[effect].gestures.map((g) => g.fallbackControl),
      );
    }
    expect(FALLBACK_CONTROLS.ghost.map((c) => c.id)).toEqual(["ghost.toggle", "ghost.returnToNeutral"]);
    expect(FALLBACK_CONTROLS.spell.map((c) => c.id)).toEqual([
      "fireball.summon",
      "fireball.charge",
      "fireball.release",
      "fireball.cancel",
      "shield.toggle",
    ]);
  });
});

describe("applyFallback (11.2, 11.7)", () => {
  it("produces exactly the reducer's result for the fallback action", () => {
    const effects = createEffectContexts();
    const viaControl = applyFallback(effects, "fireball.summon", 50);
    const direct = reduceFireball(effects.fireball, { type: "fallback", action: "summon", now: 50 });
    expect(viaControl.accepted).toBe(true);
    expect(viaControl.effects.fireball).toEqual(direct.context);
    expect(viaControl.effects.ghost).toBe(effects.ghost);
    expect(viaControl.effects.shield).toBe(effects.shield);
  });

  it("returns the same contexts object when the reducer rejects", () => {
    const effects = createEffectContexts();
    const result = applyFallback(effects, "fireball.release", 50);
    expect(result).toEqual({ effects, accepted: false });
    expect(result.effects).toBe(effects);
  });

  it("marks a manually raised Shield and toggles it back", () => {
    const raised = applyFallback(createEffectContexts(), "shield.toggle", 10).effects;
    expect(raised.shield).toMatchObject({ state: "raised", raisedBy: "manual", raisedByHandId: null });
    expect(applyFallback(raised, "shield.toggle", 20).effects.shield.state).toBe("lowered");
  });
});

describe("computeFallbackAvailability gate (11.3, 11.5)", () => {
  it.each(["idle", "requesting", "denied", "unavailable", "lost", "stopped"] as const)(
    "disables every control with a reason while the camera is %s",
    (cameraState) => {
      const views = computeFallbackAvailability(base({ cameraState, phase: "idle" }));
      expect(views).toHaveLength(5);
      for (const v of views) expect(v).toMatchObject({ enabled: false, reason: FALLBACK_REASONS.cameraNotActive });
    },
  );

  it("disables every control when the camera is active but no loop runs, or the loop failed", () => {
    for (const v of computeFallbackAvailability(base({ phase: "idle" }))) {
      expect(v).toMatchObject({ enabled: false, reason: FALLBACK_REASONS.loopNotRunning });
    }
    for (const v of computeFallbackAvailability(base({ phase: "error" }))) {
      expect(v).toMatchObject({ enabled: false, reason: FALLBACK_REASONS.loopError });
    }
  });

  it("does not depend on tracking: controls are enabled with an active camera and a running loop", () => {
    const views = byId(computeFallbackAvailability(base({ phase: "paused" })));
    expect(views["fireball.summon"]).toEqual({ enabled: true, reason: null });
    expect(views["shield.toggle"]).toEqual({ enabled: true, reason: null });
  });

  it("shows only the Active_Effect's controls", () => {
    expect(computeFallbackAvailability(base({ activeEffect: "ghost" })).map((v) => v.id)).toEqual([
      "ghost.toggle",
      "ghost.returnToNeutral",
    ]);
  });
});

describe("reducer validity (11.4)", () => {
  it("follows the Fireball state", () => {
    const idle = byId(computeFallbackAvailability(base()));
    expect(idle["fireball.summon"]!.enabled).toBe(true);
    expect(idle["fireball.charge"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballNone });
    expect(idle["fireball.release"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballNone });
    expect(idle["fireball.cancel"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballNothingToCancel });

    const summonedEffects = applyFallback(createEffectContexts(), "fireball.summon", 10).effects;
    const summoned = byId(computeFallbackAvailability(base({ effects: summonedEffects })));
    expect(summoned["fireball.summon"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballExists });
    expect(summoned["fireball.charge"]!.enabled).toBe(true);
    expect(summoned["fireball.release"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballNotCharged });
    expect(summoned["fireball.cancel"]!.enabled).toBe(true);

    const chargingEffects = applyFallback(summonedEffects, "fireball.charge", 20).effects;
    const charging = byId(computeFallbackAvailability(base({ effects: chargingEffects })));
    expect(charging["fireball.charge"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballCharging });
    expect(charging["fireball.release"]!.enabled).toBe(true);
    expect(charging["fireball.cancel"]!.enabled).toBe(true);

    const released = byId(
      computeFallbackAvailability(base({ effects: withFireball({ ...chargingEffects.fireball, state: "released" }) })),
    );
    const cooldown = byId(
      computeFallbackAvailability(base({ effects: withFireball({ ...chargingEffects.fireball, state: "cooldown" }) })),
    );
    for (const id of ["fireball.summon", "fireball.charge", "fireball.release", "fireball.cancel"]) {
      expect(released[id]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballInFlight });
      expect(cooldown[id]).toEqual({ enabled: false, reason: FALLBACK_REASONS.fireballCooldown });
    }
    // Shield stays available whatever the Fireball does.
    expect(released["shield.toggle"]!.enabled).toBe(true);
  });

  it("allows a manual takeover of a Gesture_Driven_Sequence", () => {
    const gestureSummoned = reduceFireball(createEffectContexts().fireball, {
      type: "gesture",
      pose: "openPalm",
      handId: 1,
      phase: "start",
      now: 10,
    }).context;
    const views = byId(computeFallbackAvailability(base({ effects: withFireball(gestureSummoned) })));
    expect(views["fireball.charge"]!.enabled).toBe(true);
    expect(views["fireball.cancel"]!.enabled).toBe(true);
  });

  it("disables the Ghost toggle during its cooldown and return-to-neutral while neutral", () => {
    const neutral = byId(computeFallbackAvailability(base({ activeEffect: "ghost" })));
    expect(neutral["ghost.toggle"]!.enabled).toBe(true);
    expect(neutral["ghost.returnToNeutral"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.ghostAlreadyNeutral });

    const transformed = { ...createEffectContexts(), ghost: reduceGhost(createEffectContexts().ghost, { type: "fallback", action: "toggle", now: 1000 }).context };
    const during = byId(computeFallbackAvailability(base({ activeEffect: "ghost", effects: transformed, now: 1100 })));
    expect(during["ghost.toggle"]).toEqual({ enabled: false, reason: FALLBACK_REASONS.ghostCooldown });
    // Return to neutral has no cooldown (8.6).
    expect(during["ghost.returnToNeutral"]).toEqual({ enabled: true, reason: null });

    const after = byId(
      computeFallbackAvailability(base({ activeEffect: "ghost", effects: transformed, now: 1000 + GHOST.TOGGLE_COOLDOWN_MS })),
    );
    expect(after["ghost.toggle"]!.enabled).toBe(true);
  });

  it("matches the gate-free validity when the gate is open", () => {
    const effects = applyFallback(createEffectContexts(), "fireball.summon", 10).effects;
    const validity = evaluateFallbackValidity("spell", effects, 20);
    expect(describeFallbackControls(validity, "active", "running").map((v) => v.enabled)).toEqual(
      validity.map((v) => v.valid),
    );
  });
});

describe("fallbackRecheckAt", () => {
  it("returns the Ghost cooldown end only while it is in the future", () => {
    const toggled = applyFallback(createEffectContexts(), "ghost.toggle", 1000).effects;
    expect(fallbackRecheckAt("ghost", toggled, 1100)).toBe(1000 + GHOST.TOGGLE_COOLDOWN_MS);
    expect(fallbackRecheckAt("ghost", toggled, 1000 + GHOST.TOGGLE_COOLDOWN_MS)).toBeNull();
    expect(fallbackRecheckAt("spell", toggled, 1100)).toBeNull();
    expect(fallbackRecheckAt("ghost", createEffectContexts(), 1100)).toBeNull();
  });
});

describe("render availability gate (6.8; task 34.4)", () => {
  const validity = () => evaluateFallbackValidity("spell", createEffectContexts(), 1000);

  it("disables every control while rendering recovers or has failed, each with its own reason", () => {
    for (const [render, reason] of [
      ["recovering", FALLBACK_REASONS.renderRecovering],
      ["failed", FALLBACK_REASONS.renderFailed],
    ] as const) {
      expect(fallbackGateReason("active", "running", render)).toBe(reason);
      expect(fallbackGateReason("active", "paused", render)).toBe(reason);
      const views = describeFallbackControls(validity(), "active", "running", render);
      expect(views.length).toBe(FALLBACK_CONTROLS.spell.length);
      for (const view of views) expect(view).toMatchObject({ enabled: false, reason });
    }
  });

  it("defaults to ok, so the reducer validity applies when rendering works", () => {
    expect(fallbackGateReason("active", "running")).toBeNull();
    expect(fallbackGateReason("active", "running", "ok")).toBeNull();
    expect(describeFallbackControls(validity(), "active", "running", "ok")).toEqual(
      describeFallbackControls(validity(), "active", "running"),
    );
  });

  it("keeps the camera and loop-error reasons ahead of the render reasons", () => {
    expect(fallbackGateReason("stopped", "idle", "failed")).toBe(FALLBACK_REASONS.cameraNotActive);
    expect(fallbackGateReason("active", "error", "recovering")).toBe(FALLBACK_REASONS.loopError);
  });
});
