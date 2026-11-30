/**
 * Fallback_Controls: definitions, the single dispatch path into the
 * Action_Reducers, and availability (Requirements 11.1-11.5, 11.7).
 *
 * Pure: no Svelte, no DOM, no clock reads. Every function takes `now` (effect
 * time) explicitly.
 *
 * Same entry point (Requirement 11.7). `applyFallback` builds the reducer's
 * own `fallback` action and calls `reduceFireball`, `reduceGhost` or
 * `reduceShield`, the same functions the orchestrator's gesture routing calls.
 * No transition or guard is re-implemented here.
 *
 * Validity (Requirement 11.4). `evaluateFallbackValidity` dry-runs
 * `applyFallback` for each control of the Active_Effect and reads the
 * reducer's `accepted` flag. The reason text is only a description of the
 * current state for the user; it never decides validity.
 *
 * Gate (Requirements 11.3, 11.5, 15.4). `describeFallbackControls` disables
 * every control while the camera is not `active` or no effect loop exists, and
 * otherwise passes the reducer validity through. Tracking model status is
 * deliberately not an input: the controls keep working when the models are
 * missing or failed to load (Requirement 11.5), and after a tracking-stage
 * failure, which leaves the phase `running` (orchestrator.ts "Loop errors").
 * In the loop `error` phase (render-stage failure) the controls are disabled,
 * because every Fallback_Control depends on the failed loop: it renders the
 * result and drives the Fireball flight and cooldown timers, so an action
 * would change invisible state that cannot finish (Requirement 15.4). For the
 * same reason the controls are disabled while the WebGL context is lost and
 * after a render error (`RenderAvailability`, Requirement 6.8): the loop may
 * still run, but the result would not be drawn.
 */
import type { CameraState } from "../../engines/camera/cameraController";
import { reduceFireball, type FireballAction, type FireballState } from "../../engines/effects/fireball";
import { GHOST, reduceGhost, type GhostFallbackAction, type GhostState } from "../../engines/effects/ghost";
import { reduceShield, type ShieldState } from "../../engines/effects/shield";
import type { ActiveEffectId } from "./effects";
import type { EffectContexts, LoopPhase } from "./orchestrator";

export type FallbackControlId =
  | "ghost.toggle"
  | "ghost.returnToNeutral"
  | "fireball.summon"
  | "fireball.charge"
  | "fireball.release"
  | "fireball.cancel"
  | "shield.toggle";

export interface FallbackControlDefinition {
  readonly id: FallbackControlId;
  /** Same text as the matching `fallbackControl` in `effects.ts`, so the gesture hint names the real button. */
  readonly label: string;
}

/** One control per gesture-driven action of each Effect, in gesture-hint order (Requirement 11.1). */
export const FALLBACK_CONTROLS: Readonly<Record<ActiveEffectId, readonly FallbackControlDefinition[]>> = Object.freeze({
  none: Object.freeze<FallbackControlDefinition[]>([]),
  ghost: Object.freeze<FallbackControlDefinition[]>([
    { id: "ghost.toggle", label: "Toggle Ghost" },
    { id: "ghost.returnToNeutral", label: "Return to neutral" },
  ]),
  spell: Object.freeze<FallbackControlDefinition[]>([
    { id: "fireball.summon", label: "Summon fireball" },
    { id: "fireball.charge", label: "Charge fireball" },
    { id: "fireball.release", label: "Release fireball" },
    { id: "fireball.cancel", label: "Cancel fireball" },
    { id: "shield.toggle", label: "Toggle Shield" },
  ]),
  gesture: Object.freeze<FallbackControlDefinition[]>([]),
});

export function isFallbackControlOf(effect: ActiveEffectId, id: FallbackControlId): boolean {
  return FALLBACK_CONTROLS[effect].some((control) => control.id === id);
}

export interface FallbackApplyResult {
  readonly effects: EffectContexts;
  /** The reducer's own `accepted` flag. When false, `effects` is the input object. */
  readonly accepted: boolean;
}

const FIREBALL_ACTIONS: Readonly<Partial<Record<FallbackControlId, Extract<FireballAction, { type: "fallback" }>["action"]>>> =
  Object.freeze({
    "fireball.summon": "summon",
    "fireball.charge": "charge",
    "fireball.release": "release",
    "fireball.cancel": "cancel",
  });

const GHOST_ACTIONS: Readonly<Partial<Record<FallbackControlId, GhostFallbackAction>>> = Object.freeze({
  "ghost.toggle": "toggle",
  "ghost.returnToNeutral": "returnToNeutral",
});

/**
 * Submits one Fallback_Control activation to its Action_Reducer at effect
 * time `now`. The only place a control becomes a reducer action.
 */
export function applyFallback(effects: EffectContexts, id: FallbackControlId, now: number): FallbackApplyResult {
  const fireballAction = FIREBALL_ACTIONS[id];
  if (fireballAction !== undefined) {
    const result = reduceFireball(effects.fireball, { type: "fallback", action: fireballAction, now });
    return result.accepted ? { effects: { ...effects, fireball: result.context }, accepted: true } : { effects, accepted: false };
  }
  const ghostAction = GHOST_ACTIONS[id];
  if (ghostAction !== undefined) {
    const result = reduceGhost(effects.ghost, { type: "fallback", action: ghostAction, now });
    return result.accepted ? { effects: { ...effects, ghost: result.context }, accepted: true } : { effects, accepted: false };
  }
  const result = reduceShield(effects.shield, { type: "fallback", action: "toggle", now });
  return result.accepted ? { effects: { ...effects, shield: result.context }, accepted: true } : { effects, accepted: false };
}

/** Reducer validity of one control. `reason` is set exactly when `valid` is false. */
export interface FallbackValidity {
  readonly id: FallbackControlId;
  readonly label: string;
  readonly valid: boolean;
  readonly reason: string | null;
}

export const FALLBACK_REASONS = Object.freeze({
  cameraNotActive: "Start the camera to use these controls.",
  loopNotRunning: "Effects are not running, so these controls are unavailable.",
  loopError: "Effects stopped after an error. Stop the camera and start it again to use these controls.",
  renderRecovering: "Rendering is recovering. These controls return when the preview is back.",
  renderFailed: "The preview is not rendering, so these controls are unavailable.",
  ghostCooldown: "Wait a moment before toggling again.",
  ghostAlreadyNeutral: "Ghost is already neutral.",
  fireballExists: "A fireball is already summoned.",
  fireballNone: "Summon a fireball first.",
  fireballCharging: "The fireball is already charging.",
  fireballNotCharged: "Charge the fireball first.",
  fireballNothingToCancel: "There is no fireball to cancel.",
  fireballInFlight: "The fireball is in flight.",
  fireballCooldown: "The fireball is recharging.",
  unavailable: "Not available right now.",
});

/** Describes why the reducer rejected `id` in the current state. Never used to decide validity. */
function rejectionReason(id: FallbackControlId, effects: EffectContexts): string {
  if (id === "ghost.toggle") return FALLBACK_REASONS.ghostCooldown;
  if (id === "ghost.returnToNeutral") {
    return effects.ghost.state === "neutral" ? FALLBACK_REASONS.ghostAlreadyNeutral : FALLBACK_REASONS.unavailable;
  }
  if (id === "shield.toggle") return FALLBACK_REASONS.unavailable;
  const state = effects.fireball.state;
  if (state === "released") return FALLBACK_REASONS.fireballInFlight;
  if (state === "cooldown") return FALLBACK_REASONS.fireballCooldown;
  switch (id) {
    case "fireball.summon":
      return state === "summoned" || state === "charging" ? FALLBACK_REASONS.fireballExists : FALLBACK_REASONS.unavailable;
    case "fireball.charge":
      if (state === "idle") return FALLBACK_REASONS.fireballNone;
      return state === "charging" ? FALLBACK_REASONS.fireballCharging : FALLBACK_REASONS.unavailable;
    case "fireball.release":
      if (state === "idle") return FALLBACK_REASONS.fireballNone;
      return state === "summoned" ? FALLBACK_REASONS.fireballNotCharged : FALLBACK_REASONS.unavailable;
    case "fireball.cancel":
      return state === "idle" ? FALLBACK_REASONS.fireballNothingToCancel : FALLBACK_REASONS.unavailable;
    default:
      return FALLBACK_REASONS.unavailable;
  }
}

/** Dry-runs every control of `activeEffect` through `applyFallback` at effect time `now`. */
export function evaluateFallbackValidity(
  activeEffect: ActiveEffectId,
  effects: EffectContexts,
  now: number,
): readonly FallbackValidity[] {
  return Object.freeze(
    FALLBACK_CONTROLS[activeEffect].map(({ id, label }) => {
      const valid = applyFallback(effects, id, now).accepted;
      return Object.freeze({ id, label, valid, reason: valid ? null : rejectionReason(id, effects) });
    }),
  );
}

export function sameFallbackValidity(a: readonly FallbackValidity[], b: readonly FallbackValidity[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((entry, i) => {
    const other = b[i]!;
    return entry.id === other.id && entry.valid === other.valid && entry.reason === other.reason && entry.label === other.label;
  });
}

/**
 * The next effect time after `now` at which validity can change without any
 * action reaching a reducer, or null. Only the Ghost toggle cooldown has such
 * a time; Fireball timers advance through `tick` actions, which replace the
 * context and trigger a re-evaluation anyway.
 */
export function fallbackRecheckAt(activeEffect: ActiveEffectId, effects: EffectContexts, now: number): number | null {
  if (activeEffect !== "ghost" || effects.ghost.lastTransitionAt === null) return null;
  const at = effects.ghost.lastTransitionAt + GHOST.TOGGLE_COOLDOWN_MS;
  return at > now ? at : null;
}

/** Reducer state names, for an explicit state line in the UI. */
export interface EffectStateNames {
  readonly ghost: GhostState;
  readonly fireball: FireballState;
  readonly shield: ShieldState;
}

export function effectStateNames(effects: EffectContexts): EffectStateNames {
  return Object.freeze({ ghost: effects.ghost.state, fireball: effects.fireball.state, shield: effects.shield.state });
}

export function sameEffectStateNames(a: EffectStateNames, b: EffectStateNames): boolean {
  return a.ghost === b.ghost && a.fireball === b.fireball && a.shield === b.shield;
}

const FIREBALL_STATE_TEXT: Readonly<Record<FireballState, string>> = Object.freeze({
  idle: "ready",
  summoned: "summoned",
  charging: "charging",
  released: "in flight",
  cooldown: "recharging",
});

/** One-line state summary for the Active_Effect, for example "Fireball: charging. Shield: lowered." */
export function describeEffectStates(activeEffect: ActiveEffectId, states: EffectStateNames): string {
  if (activeEffect === "none") return "No effect.";
  if (activeEffect === "ghost") return `Ghost: ${states.ghost}.`;
  // No combo or gesture instructions: the combo is a secret (M3.2 Requirement 1.6).
  if (activeEffect === "gesture") return "Gestures on.";
  return `Fireball: ${FIREBALL_STATE_TEXT[states.fireball]}. Shield: ${states.shield}.`;
}

/** What the view renders for one control. `reason` is set exactly when `enabled` is false. */
export interface FallbackControlView {
  readonly id: FallbackControlId;
  readonly label: string;
  readonly enabled: boolean;
  readonly reason: string | null;
}

/**
 * Whether the Composite_Canvas is being drawn (Requirement 6.8):
 * - `ok`: no render problem;
 * - `recovering`: the WebGL context is lost and a restore is pending;
 * - `failed`: a render error is shown (restore failed, init failed or no WebGL).
 * Every Fallback_Control's result is only visible through rendering, so the
 * gate disables them while rendering is not `ok`.
 */
export type RenderAvailability = "ok" | "recovering" | "failed";

/** Reason that disables every control at once, or null when the reducer validity applies. */
export function fallbackGateReason(
  cameraState: CameraState,
  phase: LoopPhase,
  render: RenderAvailability = "ok",
): string | null {
  if (cameraState !== "active") return FALLBACK_REASONS.cameraNotActive;
  if (phase === "error") return FALLBACK_REASONS.loopError;
  if (render === "recovering") return FALLBACK_REASONS.renderRecovering;
  if (render === "failed") return FALLBACK_REASONS.renderFailed;
  if (phase !== "running" && phase !== "paused") return FALLBACK_REASONS.loopNotRunning;
  return null;
}

/** Applies the camera, loop and render gate to the reducer validity (Requirements 6.8, 11.3, 11.4). */
export function describeFallbackControls(
  validity: readonly FallbackValidity[],
  cameraState: CameraState,
  phase: LoopPhase,
  render: RenderAvailability = "ok",
): readonly FallbackControlView[] {
  const gate = fallbackGateReason(cameraState, phase, render);
  return validity.map(({ id, label, valid, reason }) =>
    gate !== null ? { id, label, enabled: false, reason: gate } : { id, label, enabled: valid, reason: valid ? null : reason },
  );
}

export interface FallbackAvailabilityInput {
  readonly cameraState: CameraState;
  readonly phase: LoopPhase;
  readonly activeEffect: ActiveEffectId;
  readonly effects: EffectContexts;
  /** Effect time, for time-based guards such as the Ghost toggle cooldown. */
  readonly now: number;
}

/** Per-control availability for the Active_Effect: the gate plus the reducers' own validity. */
export function computeFallbackAvailability(input: FallbackAvailabilityInput): readonly FallbackControlView[] {
  return describeFallbackControls(
    evaluateFallbackValidity(input.activeEffect, input.effects, input.now),
    input.cameraState,
    input.phase,
  );
}
