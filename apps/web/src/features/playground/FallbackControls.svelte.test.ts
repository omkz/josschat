// @vitest-environment jsdom
/**
 * FallbackControls component (task 22.3, Requirements 11.3-11.6, 17.14).
 *
 * jsdom has no layout and does not synthesize native button activation from
 * key presses, so this file checks what makes the controls operable (native
 * `<button type="button">`, focusable while unavailable, the click path that
 * keyboard, pointer and touch activation all reach) and the 44 x 44 CSS px
 * rule in the stylesheet. Real keyboard, touch and size checks in a browser
 * belong to the Playwright tests (task 31.3).
 */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it } from "vitest";
import tokensCss from "../../shared/styles/tokens.css?raw";
import componentSource from "./FallbackControls.svelte?raw";
import FallbackControls from "./FallbackControls.svelte";
import {
  applyFallback,
  computeFallbackAvailability,
  describeEffectStates,
  effectStateNames,
  FALLBACK_REASONS,
  type FallbackControlId,
  type FallbackControlView,
} from "./fallbackAvailability";
import type { CameraState } from "../../engines/camera/cameraController";
import { createEffectContexts, type EffectContexts, type LoopPhase } from "./orchestrator";
import type { ActiveEffectId } from "./effects";

interface Harness {
  readonly target: HTMLElement;
  readonly activations: FallbackControlId[];
  readonly props: { controls: readonly FallbackControlView[]; stateLine: string };
  button(id: FallbackControlId): HTMLButtonElement;
  describedBy(id: FallbackControlId): string | null;
}

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = "";
});

function render(
  controls: readonly FallbackControlView[],
  onactivate?: (id: FallbackControlId) => void,
  stateLine = "Fireball: ready. Shield: lowered.",
): Harness {
  const target = document.createElement("div");
  document.body.append(target);
  const activations: FallbackControlId[] = [];
  const props = $state({ controls, stateLine });
  mounted = mount(FallbackControls, {
    target,
    props: {
      get controls() {
        return props.controls;
      },
      get stateLine() {
        return props.stateLine;
      },
      onactivate: (id: FallbackControlId) => {
        activations.push(id);
        onactivate?.(id);
      },
    },
  });
  flushSync();
  const button = (id: FallbackControlId): HTMLButtonElement => {
    const el = target.querySelector<HTMLButtonElement>(`button[data-control="${id}"]`);
    if (!el) throw new Error(`no button for ${id}`);
    return el;
  };
  const describedBy = (id: FallbackControlId): string | null => {
    const ref = button(id).getAttribute("aria-describedby");
    if (ref === null) return null;
    return document.getElementById(ref)?.textContent?.trim() ?? null;
  };
  return { target, activations, props, button, describedBy };
}

const views = (
  cameraState: CameraState,
  phase: LoopPhase,
  effects: EffectContexts = createEffectContexts(),
  activeEffect: ActiveEffectId = "spell",
  now = 1000,
) => computeFallbackAvailability({ cameraState, phase, activeEffect, effects, now });

describe("FallbackControls: camera gate (11.3)", () => {
  it.each(["idle", "requesting", "denied", "unavailable", "lost", "stopped"] as const)(
    "marks every control unavailable with one shared visible reason while the camera is %s",
    (cameraState) => {
      const h = render(views(cameraState, "idle"));
      const buttons = [...h.target.querySelectorAll("button")];
      expect(buttons).toHaveLength(5);
      for (const b of buttons) {
        expect(b.getAttribute("aria-disabled")).toBe("true");
        expect(b.getAttribute("aria-describedby")).toBe("fallback-reason-shared");
      }
      expect(h.target.querySelector("#fallback-reason-shared")?.textContent).toBe(FALLBACK_REASONS.cameraNotActive);
      // The shared reason replaces the per-control reasons.
      expect(h.target.querySelectorAll(".reason:not(.shared)")).toHaveLength(0);
    },
  );

  it("ignores activation while the camera is not active", () => {
    const h = render(views("stopped", "idle"));
    for (const b of h.target.querySelectorAll("button")) b.click();
    expect(h.activations).toEqual([]);
  });

  it("enables the valid controls once the camera is active and the loop runs", () => {
    const h = render(views("idle", "idle"));
    h.props.controls = views("active", "running");
    flushSync();
    expect(h.button("fireball.summon").hasAttribute("aria-disabled")).toBe(false);
    expect(h.button("shield.toggle").hasAttribute("aria-disabled")).toBe(false);
    expect(h.target.querySelector("#fallback-reason-shared")).toBeNull();
  });
});

describe("FallbackControls: per-state validity (11.4)", () => {
  it("disables only the controls the reducer rejects, each with its own reason", () => {
    const h = render(views("active", "running"));
    expect(h.button("fireball.summon").hasAttribute("aria-disabled")).toBe(false);
    expect(h.button("fireball.summon").hasAttribute("aria-describedby")).toBe(false);
    expect(h.button("fireball.charge").getAttribute("aria-disabled")).toBe("true");
    expect(h.describedBy("fireball.charge")).toBe(FALLBACK_REASONS.fireballNone);
    expect(h.describedBy("fireball.release")).toBe(FALLBACK_REASONS.fireballNone);
    expect(h.describedBy("fireball.cancel")).toBe(FALLBACK_REASONS.fireballNothingToCancel);
  });

  it("calls onactivate for an available control and ignores an unavailable one", () => {
    const h = render(views("active", "running"));
    h.button("fireball.release").click();
    h.button("fireball.summon").click();
    expect(h.activations).toEqual(["fireball.summon"]);
  });

  it("updates availability and reasons when the effect state changes", () => {
    const h = render(views("active", "running"));
    const summoned = applyFallback(createEffectContexts(), "fireball.summon", 1000).effects;
    h.props.controls = views("active", "running", summoned);
    flushSync();
    expect(h.describedBy("fireball.summon")).toBe(FALLBACK_REASONS.fireballExists);
    expect(h.button("fireball.charge").hasAttribute("aria-disabled")).toBe(false);
    expect(h.describedBy("fireball.release")).toBe(FALLBACK_REASONS.fireballNotCharged);
  });

  it("disables the Ghost toggle during its cooldown", () => {
    const toggled = applyFallback(createEffectContexts(), "ghost.toggle", 1000).effects;
    const h = render(views("active", "running", toggled, "ghost", 1100));
    expect(h.describedBy("ghost.toggle")).toBe(FALLBACK_REASONS.ghostCooldown);
    expect(h.button("ghost.returnToNeutral").hasAttribute("aria-disabled")).toBe(false);
  });
});

describe("FallbackControls: operability (11.6)", () => {
  it("renders native type=button elements in the tab order, including unavailable ones", () => {
    const h = render(views("active", "running"));
    for (const b of h.target.querySelectorAll("button")) {
      expect(b.type).toBe("button");
      expect(b.disabled).toBe(false);
      expect(b.hasAttribute("tabindex")).toBe(false);
      expect(b.textContent?.trim()).not.toBe("");
    }
    const unavailable = h.button("fireball.release");
    unavailable.focus();
    expect(document.activeElement).toBe(unavailable);
  });

  it("keeps keyboard focus on a control that becomes unavailable after activation", () => {
    let effects = createEffectContexts();
    const h = render(views("active", "running", effects), (id) => {
      effects = applyFallback(effects, id, 1000).effects;
      h.props.controls = views("active", "running", effects);
    });
    const summon = h.button("fireball.summon");
    summon.focus();
    summon.click();
    flushSync();
    expect(h.activations).toEqual(["fireball.summon"]);
    expect(h.button("fireball.summon")).toBe(summon);
    expect(summon.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(summon);
  });

  it("activates on the click event that pointer, touch and keyboard activation of a button dispatch", () => {
    const h = render(views("active", "running"));
    // Mouse/touch tap (detail 1) and Enter/Space on a native button (detail 0).
    h.button("shield.toggle").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    h.button("fireball.summon").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 }));
    expect(h.activations).toEqual(["shield.toggle", "fireball.summon"]);
  });

  it("styles every button with a touch target of at least 44 x 44 CSS px", () => {
    const tokenMatch = /--target-min:\s*(\d+)px/.exec(tokensCss);
    expect(Number(tokenMatch?.[1])).toBeGreaterThanOrEqual(44);
    const buttonRule = /\n\s*button\s*\{([^}]*)\}/.exec(componentSource)?.[1] ?? "";
    expect(buttonRule).toMatch(/min-width:\s*var\(--target-min\)/);
    expect(buttonRule).toMatch(/min-height:\s*var\(--target-min\)/);
    expect(buttonRule).toMatch(/touch-action:\s*manipulation/);
  });

  it("announces the effect state line politely", () => {
    const h = render(views("active", "running"), undefined, "Fireball: charging. Shield: raised.");
    const status = h.target.querySelector('[data-testid="effect-state"]');
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.getAttribute("aria-live")).toBe("polite");
    expect(status?.textContent).toBe("Fireball: charging. Shield: raised.");
  });
});

describe("FallbackControls: without tracking models (11.2, 11.5)", () => {
  it("runs a full Manual_Sequence through the buttons with no tracking input at all", () => {
    let effects = createEffectContexts();
    let now = 1000;
    const update = (): void => {
      h.props.controls = views("active", "running", effects, "spell", now);
      h.props.stateLine = describeEffectStates("spell", effectStateNames(effects));
    };
    const h = render(views("active", "running", effects, "spell", now), (id) => {
      const result = applyFallback(effects, id, now);
      expect(result.accepted).toBe(true);
      effects = result.effects;
      update();
    });
    const press = (id: FallbackControlId): void => {
      now += 50;
      h.button(id).click();
      flushSync();
    };
    press("fireball.summon");
    press("fireball.charge");
    press("fireball.release");
    expect(effects.fireball.state).toBe("released");
    expect(h.target.querySelector('[data-testid="effect-state"]')?.textContent).toBe(
      "Fireball: in flight. Shield: lowered.",
    );
    expect(h.describedBy("fireball.summon")).toBe(FALLBACK_REASONS.fireballInFlight);
    press("shield.toggle");
    expect(effects.shield).toMatchObject({ state: "raised", raisedBy: "manual" });
    expect(h.activations).toEqual(["fireball.summon", "fireball.charge", "fireball.release", "shield.toggle"]);
  });
});
