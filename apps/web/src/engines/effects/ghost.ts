/**
 * Ghost Action_Reducer (Requirement 8, 11).
 *
 * A pure function of (context, action). Every action carries its own `now`,
 * matching the Fireball and Shield reducers. Gestures and Fallback_Controls
 * both go through `reduceGhost` so they share one set of transitions and
 * validity rules (Requirement 11.7). An action that is not valid for the
 * current context returns the same context object with `accepted: false`
 * (Requirement 11.9).
 *
 * Gesture input is edge-triggered: the Gesture_Engine emits a victory
 * `start` only after its minimum hold duration and hysteresis (Requirement
 * 5), so a `start` reaching this reducer already means "held for the
 * minimum hold duration" (Requirement 8.1).
 *
 * Face Tracking_Loss is not an FSM transition. Fading the face-anchored
 * parts and showing the Ghost_Fallback_Grade is a Render_Engine concern
 * (Requirement 8.7, 8.10), so this reducer has no face-loss action.
 */

/** Application-assigned hand id (see design "Hand identity"). */
type TrackedHandId = number;

/** Named Ghost constants. PROVISIONAL values need Requirement 18 tuning. */
export const GHOST = {
  /** Minimum time between two Ghost toggles. PROVISIONAL. */
  TOGGLE_COOLDOWN_MS: 400,
  /** Face-anchored fade duration, from Requirement 8.7. Used by the Render_Engine. */
  FADE_MS: 300,
} as const;

export type GhostState = "neutral" | "transformed";

/** What caused the most recent transition. `null` until the first transition. */
export type GhostTransitionSource = "gesture" | "manual" | null;

export interface GhostContext {
  readonly state: GhostState;
  /** Timestamp of the most recent transition, or `null` if none happened yet. */
  readonly lastTransitionAt: number | null;
  readonly lastTransitionBy: GhostTransitionSource;
  /** Hands currently holding the victory pose, sorted ascending, no duplicates. */
  readonly victoryHands: readonly TrackedHandId[];
  /**
   * True after a transition happened while a victory pose was held. A new
   * victory start cannot toggle until every victory pose has ended
   * (Requirement 8.4, 11.11).
   */
  readonly awaitingPoseRelease: boolean;
}

export type GhostFallbackAction = "toggle" | "returnToNeutral";

export type GhostAction =
  | {
      readonly type: "gesture";
      readonly pose: "victory";
      readonly handId: TrackedHandId;
      readonly phase: "start" | "end";
      readonly now: number;
    }
  | { readonly type: "fallback"; readonly action: GhostFallbackAction; readonly now: number }
  | { readonly type: "handLost"; readonly handId: TrackedHandId; readonly now: number }
  | { readonly type: "reset"; readonly reason: "effectDeactivated" | "cameraStopped"; readonly now: number };

export interface GhostReduceResult {
  readonly context: GhostContext;
  readonly accepted: boolean;
}

export const INITIAL_GHOST_CONTEXT: GhostContext = Object.freeze({
  state: "neutral",
  lastTransitionAt: null,
  lastTransitionBy: null,
  victoryHands: Object.freeze([]) as readonly TrackedHandId[],
  awaitingPoseRelease: false,
});

export function createGhostContext(): GhostContext {
  return INITIAL_GHOST_CONTEXT;
}

function reject(context: GhostContext): GhostReduceResult {
  return { context, accepted: false };
}

function cooldownElapsed(context: GhostContext, now: number): boolean {
  return context.lastTransitionAt === null || now - context.lastTransitionAt >= GHOST.TOGGLE_COOLDOWN_MS;
}

function isValidHandId(handId: unknown): handId is TrackedHandId {
  return typeof handId === "number" && Number.isInteger(handId) && handId >= 0;
}

function withHand(hands: readonly TrackedHandId[], handId: TrackedHandId): readonly TrackedHandId[] {
  return [...hands, handId].sort((a, b) => a - b);
}

function withoutHand(hands: readonly TrackedHandId[], handId: TrackedHandId): readonly TrackedHandId[] {
  return hands.filter((id) => id !== handId);
}

function transition(
  next: GhostState,
  by: "gesture" | "manual",
  victoryHands: readonly TrackedHandId[],
  now: number,
): GhostReduceResult {
  return {
    accepted: true,
    context: {
      state: next,
      lastTransitionAt: now,
      lastTransitionBy: by,
      victoryHands,
      // A pose held across this transition must end before it can toggle again.
      awaitingPoseRelease: victoryHands.length > 0,
    },
  };
}

/** Removes a hand from the held set; clears the release latch once no hand holds victory. */
function releaseHand(context: GhostContext, handId: TrackedHandId): GhostReduceResult {
  if (!context.victoryHands.includes(handId)) return reject(context);
  const victoryHands = withoutHand(context.victoryHands, handId);
  return {
    accepted: true,
    context: {
      ...context,
      victoryHands,
      awaitingPoseRelease: victoryHands.length > 0 && context.awaitingPoseRelease,
    },
  };
}

function toggled(state: GhostState): GhostState {
  return state === "neutral" ? "transformed" : "neutral";
}

/**
 * Single Action_Reducer entry point for Ghost.
 *
 * `accepted: true` means the action was valid and applied. That includes
 * bookkeeping-only actions (a victory `end` or `handLost` for a hand that
 * was holding victory), which leave `state` unchanged.
 */
export function reduceGhost(context: GhostContext, action: GhostAction): GhostReduceResult {
  const now = action.now;
  if (!Number.isFinite(now)) return reject(context);

  switch (action.type) {
    case "reset":
      // Requirement 8.9: deactivation or camera stop always returns to neutral.
      return { context: INITIAL_GHOST_CONTEXT, accepted: true };

    case "fallback":
      if (action.action === "toggle") {
        if (!cooldownElapsed(context, now)) return reject(context);
        return transition(toggled(context.state), "manual", context.victoryHands, now);
      }
      if (action.action === "returnToNeutral") {
        // Requirement 8.6: no cooldown and no tracking guard. Only invalid when already neutral.
        if (context.state !== "transformed") return reject(context);
        return transition("neutral", "manual", context.victoryHands, now);
      }
      return reject(context);

    case "handLost":
      if (!isValidHandId(action.handId)) return reject(context);
      return releaseHand(context, action.handId);

    case "gesture": {
      if (action.pose !== "victory" || !isValidHandId(action.handId)) return reject(context);
      if (action.phase === "end") return releaseHand(context, action.handId);
      if (action.phase !== "start") return reject(context);
      if (context.victoryHands.includes(action.handId)) return reject(context);

      // Rejected starts leave the context unchanged (Requirement 11.9). Because
      // starts are edge-triggered, a pose that keeps being held after a
      // rejected start produces no further start and so cannot toggle later;
      // its eventual `end` is rejected as unmatched, which is harmless.
      if (context.awaitingPoseRelease || !cooldownElapsed(context, now)) return reject(context);
      const victoryHands = withHand(context.victoryHands, action.handId);
      return transition(toggled(context.state), "gesture", victoryHands, now);
    }

    default:
      return reject(context);
  }
}
