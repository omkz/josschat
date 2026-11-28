/**
 * Gesture hint rows for the Active_Effect (Requirement 7.4): each gesture and
 * the Fallback_Control that performs the same transition. The gesture wording
 * comes from the Effect definitions (effects.ts); this module only shapes it
 * for display and marks the Shield binding as provisional (Requirement 10.4).
 *
 * Pure: no Svelte, no DOM.
 */
import { EFFECT_DEFINITIONS, type ActiveEffectId } from "./effects";
import { FALLBACK_CONTROLS } from "./fallbackAvailability";

export interface GestureHintRow {
  /** Plain-English gesture, or a control-only note when no gesture drives the action. */
  readonly gesture: string;
  /** False for actions that only a Fallback_Control performs, such as "Return to neutral". */
  readonly gestureDriven: boolean;
  /** True when the gesture binding is still untuned on real devices. */
  readonly provisional: boolean;
  readonly action: string;
  readonly fallbackControl: string;
}

export const CONTROL_ONLY_GESTURE = "No gesture, use the control";

export const GESTURE_HINT_NOTE = "Gesture bindings are provisional until tuned on real devices.";

/**
 * Fallback_Control label whose gesture uses the Shield_Pose binding
 * (`SHIELD_POSE_BINDING` in engines/gestures/constants.ts), which stays
 * provisional and untuned until the real-device pass (Requirement 10.4).
 */
const SHIELD_CONTROL_LABEL = FALLBACK_CONTROLS.spell.find((c) => c.id === "shield.toggle")?.label;

function isProvisional(fallbackControl: string): boolean {
  return fallbackControl === SHIELD_CONTROL_LABEL;
}

export function describeGestureHint(effect: ActiveEffectId): readonly GestureHintRow[] {
  return EFFECT_DEFINITIONS[effect].gestures.map(({ gesture, action, fallbackControl }) => {
    const gestureDriven = gesture !== null;
    return Object.freeze({
      gesture: gesture ?? CONTROL_ONLY_GESTURE,
      gestureDriven,
      provisional: gestureDriven && isProvisional(fallbackControl),
      action,
      fallbackControl,
    });
  });
}
