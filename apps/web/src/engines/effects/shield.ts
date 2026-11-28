/**
 * Shield Action_Reducer (Requirements 10.1, 10.2, 10.5, 10.6, 11.7, 11.9, 11.12).
 *
 * Pure: `reduceShield(context, action)` reads no clock and has no side effects.
 * Every time-dependent action carries its own `now`. Gestures and the Shield
 * Fallback_Control go through this single entry point (Requirement 11.7).
 *
 * Gesture hysteresis (min hold / exit hold) and Shield/Fireball precedence
 * (Requirements 10.8-10.10) are resolved upstream by the Gesture_Engine and the
 * orchestrator. A `gesture` start reaching this reducer is therefore already a
 * held, precedence-cleared Shield_Pose start.
 *
 * Ownership: this context is the sole owner of `raisedBy` and `raisedByHandId`.
 * - A gesture-raised Shield is lowered only by the originating hand's
 *   Shield_Pose end, that hand's loss beyond the loss grace period, a
 *   Fallback_Control toggle, or a reset.
 * - A manually raised Shield keeps `raisedByHandId === null` for its whole
 *   lifetime and ignores every gesture and hand-loss action (Requirement 11.12).
 */

/**
 * Application-assigned tracked hand id. Structurally identical to the
 * Tracking_Engine's `TrackedHandId` (a number); declared locally so this
 * reducer stays independent of the tracking module.
 */
export type ShieldHandId = number;

export type ShieldState = "lowered" | "raised";

export type ShieldResetReason = "effectChanged" | "cameraStopped";

export type ShieldAction =
  | { type: "gesture"; pose: "shieldPose"; handId: ShieldHandId; phase: "start" | "end"; now: number }
  | { type: "fallback"; action: "toggle"; now: number }
  /** Emitted once the hand's loss has exceeded the loss grace period. */
  | { type: "handLost"; handId: ShieldHandId; now: number }
  /** Active_Effect changed or camera stopped (Requirement 10.6). */
  | { type: "reset"; reason: ShieldResetReason; now: number };

export type ShieldContext =
  | { state: "lowered"; raisedBy: null; raisedByHandId: null; enteredAt: number }
  | { state: "raised"; raisedBy: "gesture"; raisedByHandId: ShieldHandId; enteredAt: number }
  | { state: "raised"; raisedBy: "manual"; raisedByHandId: null; enteredAt: number };

export interface ShieldResult {
  context: ShieldContext;
  /** `false` when the action was invalid for the current state; `context` is then the input object. */
  accepted: boolean;
}

export function createShieldContext(now = 0): ShieldContext {
  return { state: "lowered", raisedBy: null, raisedByHandId: null, enteredAt: now };
}

function lowered(now: number): ShieldContext {
  return { state: "lowered", raisedBy: null, raisedByHandId: null, enteredAt: now };
}

function reject(context: ShieldContext): ShieldResult {
  return { context, accepted: false };
}

function accept(context: ShieldContext): ShieldResult {
  return { context, accepted: true };
}

function isValidHandId(handId: unknown): handId is ShieldHandId {
  return typeof handId === "number" && Number.isInteger(handId) && handId >= 0;
}

export function reduceShield(context: ShieldContext, action: ShieldAction): ShieldResult {
  if (!Number.isFinite(action.now)) return reject(context);

  switch (action.type) {
    case "reset":
      // Valid from any state. Already lowered: nothing to change, keep identity.
      return context.state === "lowered" ? accept(context) : accept(lowered(action.now));

    case "fallback":
      if (action.action !== "toggle") return reject(context);
      if (context.state === "lowered") {
        return accept({ state: "raised", raisedBy: "manual", raisedByHandId: null, enteredAt: action.now });
      }
      return accept(lowered(action.now));

    case "gesture": {
      if (action.pose !== "shieldPose" || !isValidHandId(action.handId)) return reject(context);
      if (action.phase === "start") {
        if (context.state !== "lowered") return reject(context);
        return accept({
          state: "raised",
          raisedBy: "gesture",
          raisedByHandId: action.handId,
          enteredAt: action.now,
        });
      }
      if (action.phase !== "end") return reject(context);
      // End lowers only a gesture-raised Shield, and only for the originating hand.
      if (context.raisedBy !== "gesture" || context.raisedByHandId !== action.handId) {
        return reject(context);
      }
      return accept(lowered(action.now));
    }

    case "handLost":
      if (!isValidHandId(action.handId)) return reject(context);
      if (context.raisedBy !== "gesture" || context.raisedByHandId !== action.handId) {
        return reject(context);
      }
      return accept(lowered(action.now));

    default:
      return reject(context);
  }
}
