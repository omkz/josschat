/**
 * Fireball Action_Reducer (Requirements 9, 11.7, 11.9).
 *
 * A single pure transition function shared by gestures and Fallback_Controls.
 * The Fireball context is the sole owner of `lockedHandId` and `sequenceKind`;
 * the Gesture_Engine only reads a snapshot of them.
 *
 * The reducer interprets `FIREBALL_TRANSITIONS`, a declarative copy of the
 * transition table in design.md. Any action without a matching row is
 * rejected: the same context object is returned with `accepted: false`.
 */

/** Application-assigned hand id, as produced by the Tracking_Engine. */
type TrackedHandId = number;

/** Named Fireball constants. PROVISIONAL values need real-device tuning (Requirement 18). */
export const FIREBALL = {
  /** Charge visual grows from 0 to its maximum over this duration (Requirement 9.4). PROVISIONAL */
  CHARGE_MAX_MS: 1200,
  /** Projectile flight time before cooldown (Requirement 9.6). PROVISIONAL */
  FLIGHT_DURATION_MS: 600,
  /** Time in cooldown before returning to idle (Requirement 9.8). PROVISIONAL */
  COOLDOWN_MS: 500,
  /** Lower-centre of unmirrored camera space (Requirement 9.19). */
  FALLBACK_ANCHOR: { x: 0.5, y: 0.85 },
  /** Anchor_Transition duration (Requirement 9.20). PROVISIONAL */
  ANCHOR_TRANSITION_MS: 250,
} as const;

/**
 * Timing profile for the reducer. The M1 profile disables the step timeouts and
 * the Minimum_Charge; the combo profile is used by Gesture_Mode (M3.2).
 */
export interface FireballTiming {
  /** Summon-to-Fist deadline for a Gesture_Driven_Sequence. M1: Infinity. */
  readonly summonTimeoutMs: number;
  /** Fist-to-release deadline for a Gesture_Driven_Sequence. M1: Infinity. */
  readonly chargeTimeoutMs: number;
  /** Minimum time in `charging` before a gesture release. M1: 0 (guard disabled). */
  readonly minChargeMs: number;
  /** Time in `cooldown` before returning to idle. */
  readonly cooldownMs: number;
}

/** M1 timing: no step timeouts, no Minimum_Charge (Requirement 5.8). */
export const M1_FIREBALL_TIMING: FireballTiming = {
  summonTimeoutMs: Number.POSITIVE_INFINITY,
  chargeTimeoutMs: Number.POSITIVE_INFINITY,
  minChargeMs: 0,
  cooldownMs: FIREBALL.COOLDOWN_MS,
};

/** Gesture_Mode combo constants (Requirement 5.7). PROVISIONAL, tuned on real devices. */
export const COMBO = {
  /** Combo_Timeout from the summon to the Fist. PROVISIONAL */
  SUMMON_TIMEOUT_MS: 2000,
  /** Combo_Timeout from the charge step to the release. PROVISIONAL */
  CHARGE_TIMEOUT_MS: 4000,
  /** Minimum_Charge before a release counts. PROVISIONAL */
  MIN_CHARGE_MS: 400,
  /** Combo_Cooldown, measured from the Combo_Release. PROVISIONAL */
  COOLDOWN_MS: 1500,
} as const;

/** Combo timing for Gesture_Mode. */
export const COMBO_FIREBALL_TIMING: FireballTiming = {
  summonTimeoutMs: COMBO.SUMMON_TIMEOUT_MS,
  chargeTimeoutMs: COMBO.CHARGE_TIMEOUT_MS,
  minChargeMs: COMBO.MIN_CHARGE_MS,
  // `released` lasts FLIGHT_DURATION_MS, then `cooldown`: 600 + 900 = 1500 ms after the release.
  cooldownMs: COMBO.COOLDOWN_MS - FIREBALL.FLIGHT_DURATION_MS,
};

export type FireballState = "idle" | "summoned" | "charging" | "released" | "cooldown";
export type FireballSequenceKind = "none" | "gesture" | "manual";

export type FireballAction =
  | {
      readonly type: "gesture";
      readonly pose: "openPalm" | "fist";
      readonly handId: TrackedHandId;
      readonly phase: "start" | "end";
      readonly now: number;
    }
  | {
      readonly type: "fallback";
      readonly action: "summon" | "charge" | "release" | "cancel";
      readonly now: number;
    }
  | { readonly type: "handLost"; readonly handId: TrackedHandId; readonly now: number }
  /** Drives the flight and cooldown timers. */
  | { readonly type: "tick"; readonly now: number }
  /** Active_Effect changed or camera stopped (Requirement 9.12). */
  | { readonly type: "reset"; readonly now: number };

export interface FireballContext {
  readonly state: FireballState;
  /** Set on a gesture-driven summon; null in idle and for a Manual_Sequence. */
  readonly lockedHandId: TrackedHandId | null;
  /** "manual" from the first accepted Fallback_Control action until the sequence ends. */
  readonly sequenceKind: FireballSequenceKind;
  /** Monotonic timestamp of the last state entry. */
  readonly enteredAt: number;
}

/** Normalised trigger derived from an action, used to look up table rows. */
export type FireballTrigger =
  | "gesture.openPalm.start"
  | "gesture.fist.start"
  | "gesture.openPalm.end"
  | "gesture.fist.end"
  | "fallback.summon"
  | "fallback.charge"
  | "fallback.release"
  | "fallback.cancel"
  | "handLost"
  | "tick"
  | "reset";

/**
 * Guards evaluated against the current context and the action.
 * - `always`: no condition.
 * - `lockedHand`: Gesture_Driven_Sequence and the action's hand is the Locked_Hand.
 * - `manual` / `gesture`: the current `sequenceKind`.
 * - `flightElapsed` / `cooldownElapsed`: timer measured from `enteredAt`.
 * - `summonTimeout` / `chargeTimeout`: `gesture` and the step deadline of the
 *   timing profile has passed (never under M1 timing).
 * - `chargeTooShort`: `lockedHand` and the Minimum_Charge has not elapsed
 *   (never under M1 timing).
 */
export type FireballGuard =
  | "always"
  | "lockedHand"
  | "manual"
  | "gesture"
  | "flightElapsed"
  | "cooldownElapsed"
  | "summonTimeout"
  | "chargeTimeout"
  | "chargeTooShort";

/**
 * How the lock fields change on the transition.
 * - `lockGesture`: `lockedHandId := handId`, `sequenceKind := "gesture"`.
 * - `startManual`: `lockedHandId := null`, `sequenceKind := "manual"`.
 * - `keep`: lock fields unchanged.
 * - `convertToManual`: one-way takeover, `lockedHandId := null`, `sequenceKind := "manual"`.
 * - `clear`: `lockedHandId := null`, `sequenceKind := "none"`.
 */
export type FireballLockUpdate = "lockGesture" | "startManual" | "keep" | "convertToManual" | "clear";

export type FireballRuleId =
  | "idle.summon.gesture"
  | "idle.summon.fallback"
  | "summoned.charge.gesture"
  | "summoned.charge.fallback"
  | "summoned.charge.takeover"
  | "summoned.cancel.fallback"
  | "summoned.cancel.handLost"
  | "summoned.reset"
  | "summoned.timeout"
  | "charging.timeout"
  | "charging.release.early"
  | "charging.release.gesture"
  | "charging.release.fallback"
  | "charging.release.takeover"
  | "charging.cancel.fallback"
  | "charging.cancel.handLost"
  | "charging.reset"
  | "released.flightEnd"
  | "released.reset"
  | "cooldown.end"
  | "cooldown.reset";

export interface FireballTransition {
  readonly id: FireballRuleId;
  readonly from: FireballState;
  readonly trigger: FireballTrigger;
  readonly guard: FireballGuard;
  readonly to: FireballState;
  readonly lock: FireballLockUpdate;
}

/**
 * Transition table (design.md "Fireball transition table"). Rows are checked in
 * order; the first row whose `from`, `trigger` and `guard` match is applied.
 * Exception: with a finite step timeout, an expired `*.timeout` row is applied
 * first for any action (see `expiredTimeout`).
 * Combinations not listed are rejected and leave the context unchanged, which
 * covers: gesture-end events, any gesture during a Manual_Sequence, gestures from
 * a hand other than the Locked_Hand, `handLost` during a Manual_Sequence or for
 * a non-locked hand, and every gesture/fallback in `released` or `cooldown`.
 */
export const FIREBALL_TRANSITIONS: readonly FireballTransition[] = [
  { id: "idle.summon.gesture", from: "idle", trigger: "gesture.openPalm.start", guard: "always", to: "summoned", lock: "lockGesture" },
  { id: "idle.summon.fallback", from: "idle", trigger: "fallback.summon", guard: "always", to: "summoned", lock: "startManual" },

  { id: "summoned.charge.gesture", from: "summoned", trigger: "gesture.fist.start", guard: "lockedHand", to: "charging", lock: "keep" },
  { id: "summoned.charge.fallback", from: "summoned", trigger: "fallback.charge", guard: "manual", to: "charging", lock: "keep" },
  { id: "summoned.charge.takeover", from: "summoned", trigger: "fallback.charge", guard: "gesture", to: "charging", lock: "convertToManual" },
  { id: "summoned.cancel.fallback", from: "summoned", trigger: "fallback.cancel", guard: "always", to: "idle", lock: "clear" },
  { id: "summoned.cancel.handLost", from: "summoned", trigger: "handLost", guard: "lockedHand", to: "idle", lock: "clear" },
  { id: "summoned.reset", from: "summoned", trigger: "reset", guard: "always", to: "idle", lock: "clear" },
  { id: "summoned.timeout", from: "summoned", trigger: "tick", guard: "summonTimeout", to: "idle", lock: "clear" },

  { id: "charging.timeout", from: "charging", trigger: "tick", guard: "chargeTimeout", to: "idle", lock: "clear" },
  { id: "charging.release.early", from: "charging", trigger: "gesture.openPalm.start", guard: "chargeTooShort", to: "idle", lock: "clear" },
  { id: "charging.release.gesture", from: "charging", trigger: "gesture.openPalm.start", guard: "lockedHand", to: "released", lock: "keep" },
  { id: "charging.release.fallback", from: "charging", trigger: "fallback.release", guard: "manual", to: "released", lock: "keep" },
  { id: "charging.release.takeover", from: "charging", trigger: "fallback.release", guard: "gesture", to: "released", lock: "convertToManual" },
  { id: "charging.cancel.fallback", from: "charging", trigger: "fallback.cancel", guard: "always", to: "idle", lock: "clear" },
  { id: "charging.cancel.handLost", from: "charging", trigger: "handLost", guard: "lockedHand", to: "idle", lock: "clear" },
  { id: "charging.reset", from: "charging", trigger: "reset", guard: "always", to: "idle", lock: "clear" },

  { id: "released.flightEnd", from: "released", trigger: "tick", guard: "flightElapsed", to: "cooldown", lock: "keep" },
  { id: "released.reset", from: "released", trigger: "reset", guard: "always", to: "idle", lock: "clear" },

  { id: "cooldown.end", from: "cooldown", trigger: "tick", guard: "cooldownElapsed", to: "idle", lock: "clear" },
  { id: "cooldown.reset", from: "cooldown", trigger: "reset", guard: "always", to: "idle", lock: "clear" },
];

export interface FireballReduceResult {
  readonly context: FireballContext;
  readonly accepted: boolean;
  /** The applied table row, or null when the action was rejected. */
  readonly rule: FireballRuleId | null;
}

export function createFireballContext(now = 0): FireballContext {
  return { state: "idle", lockedHandId: null, sequenceKind: "none", enteredAt: now };
}

export function fireballTrigger(action: FireballAction): FireballTrigger {
  switch (action.type) {
    case "gesture":
      return `gesture.${action.pose}.${action.phase}`;
    case "fallback":
      return `fallback.${action.action}`;
    case "handLost":
    case "tick":
    case "reset":
      return action.type;
  }
}

function actionHandId(action: FireballAction): TrackedHandId | null {
  return action.type === "gesture" || action.type === "handLost" ? action.handId : null;
}

function isLockedHand(context: FireballContext, action: FireballAction): boolean {
  const handId = actionHandId(action);
  return (
    context.sequenceKind === "gesture" &&
    context.lockedHandId !== null &&
    handId !== null &&
    handId === context.lockedHandId
  );
}

function guardPasses(
  guard: FireballGuard,
  context: FireballContext,
  action: FireballAction,
  timing: FireballTiming,
): boolean {
  const elapsed = action.now - context.enteredAt;
  switch (guard) {
    case "always":
      return true;
    case "lockedHand":
      return isLockedHand(context, action);
    case "manual":
      return context.sequenceKind === "manual";
    case "gesture":
      return context.sequenceKind === "gesture";
    case "flightElapsed":
      return elapsed >= FIREBALL.FLIGHT_DURATION_MS;
    case "cooldownElapsed":
      return elapsed >= timing.cooldownMs;
    case "summonTimeout":
      return context.sequenceKind === "gesture" && elapsed >= timing.summonTimeoutMs;
    case "chargeTimeout":
      return context.sequenceKind === "gesture" && elapsed >= timing.chargeTimeoutMs;
    case "chargeTooShort":
      return isLockedHand(context, action) && timing.minChargeMs > 0 && elapsed < timing.minChargeMs;
  }
}

/**
 * Deadline first: an expired step timeout of a Gesture_Driven_Sequence wins
 * over any other action, so a late gesture resets the combo instead of
 * advancing it. Under M1 timing the deadlines are infinite and this never applies.
 */
function expiredTimeout(
  context: FireballContext,
  action: FireballAction,
  timing: FireballTiming,
): FireballTransition | null {
  let id: FireballRuleId;
  if (context.state === "summoned" && Number.isFinite(timing.summonTimeoutMs)) {
    id = "summoned.timeout";
  } else if (context.state === "charging" && Number.isFinite(timing.chargeTimeoutMs)) {
    id = "charging.timeout";
  } else {
    return null;
  }
  const row = FIREBALL_TRANSITIONS.find((candidate) => candidate.id === id);
  return row !== undefined && guardPasses(row.guard, context, action, timing) ? row : null;
}

function applyLock(
  update: FireballLockUpdate,
  context: FireballContext,
  action: FireballAction,
): Pick<FireballContext, "lockedHandId" | "sequenceKind"> {
  switch (update) {
    case "lockGesture":
      return { lockedHandId: actionHandId(action), sequenceKind: "gesture" };
    case "startManual":
    case "convertToManual":
      return { lockedHandId: null, sequenceKind: "manual" };
    case "keep":
      return { lockedHandId: context.lockedHandId, sequenceKind: context.sequenceKind };
    case "clear":
      return { lockedHandId: null, sequenceKind: "none" };
  }
}

/** Finds the table row that applies to `action` in `context`, if any. */
export function findFireballTransition(
  context: FireballContext,
  action: FireballAction,
  timing: FireballTiming = M1_FIREBALL_TIMING,
): FireballTransition | null {
  const expired = expiredTimeout(context, action, timing);
  if (expired !== null) {
    return expired;
  }
  const trigger = fireballTrigger(action);
  for (const row of FIREBALL_TRANSITIONS) {
    if (row.from === context.state && row.trigger === trigger && guardPasses(row.guard, context, action, timing)) {
      return row;
    }
  }
  return null;
}

/**
 * The Fireball Action_Reducer. Pure: no clock reads, no mutation. Time comes
 * only from `action.now`. A rejected action returns the same `context` object.
 * `timing` defaults to the M1 profile; Gesture_Mode passes `COMBO_FIREBALL_TIMING`.
 * With finite step timeouts an expired deadline is applied before any other
 * action, which is then consumed without advancing the combo.
 */
export function reduceFireball(
  context: FireballContext,
  action: FireballAction,
  timing: FireballTiming = M1_FIREBALL_TIMING,
): FireballReduceResult {
  const row = findFireballTransition(context, action, timing);
  if (row === null) {
    return { context, accepted: false, rule: null };
  }
  return {
    context: { state: row.to, ...applyLock(row.lock, context, action), enteredAt: action.now },
    accepted: true,
    rule: row.id,
  };
}

/**
 * Charge progress in [0, 1] for rendering growth up to the defined maximum
 * (Requirement 9.4). 0 outside `charging`.
 */
export function fireballChargeProgress(context: FireballContext, now: number): number {
  if (context.state !== "charging") {
    return 0;
  }
  const elapsed = now - context.enteredAt;
  return Math.min(1, Math.max(0, elapsed / FIREBALL.CHARGE_MAX_MS));
}
