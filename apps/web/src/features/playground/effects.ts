/**
 * Effect definitions (Requirements 7.1, 7.5). Each Effect is a small typed,
 * frozen object: an id, the picker label and description, the tracking models
 * it needs (Requirement 4.2) and its gesture hints. Behavior lives in the
 * Action_Reducers and Effect visuals, never here; there is no definition DSL.
 *
 * `gestures` lists each gesture-driven action with its Fallback_Control
 * label, for the gesture hint (task 22.2, Requirement 7.4). Rendering the
 * hint is not this module's job.
 *
 * Pure: no Svelte, no DOM.
 */
import type { TrackingModel } from "../../engines/tracking/trackingEngine";

export type ActiveEffectId = "none" | "ghost" | "spell" | "gesture";

export interface GestureHintEntry {
  /** What to do with the hand, for example "Hold a victory sign"; null for a control-only action. */
  readonly gesture: string | null;
  /** What it does, for example "Toggle the ghost transformation". */
  readonly action: string;
  /** Label of the Fallback_Control that performs the same transition. */
  readonly fallbackControl: string;
}

export interface EffectDefinition {
  readonly id: ActiveEffectId;
  readonly label: string;
  readonly description: string;
  /** Tracking models the Effect needs, in `"face"`, `"hand"` order. */
  readonly models: readonly TrackingModel[];
  readonly gestures: readonly GestureHintEntry[];
}

function define(definition: EffectDefinition): EffectDefinition {
  return Object.freeze({
    ...definition,
    models: Object.freeze([...definition.models]),
    gestures: Object.freeze(definition.gestures.map((g) => Object.freeze({ ...g }))),
  });
}

export const EFFECT_DEFINITIONS: Readonly<Record<ActiveEffectId, EffectDefinition>> = Object.freeze({
  // Plain camera frame: no visuals, no tracking model, no gestures (M2.5 Requirement 8.2).
  none: define({
    id: "none",
    label: "None",
    description: "Show your camera without an effect.",
    models: [],
    gestures: [],
  }),
  ghost: define({
    id: "ghost",
    label: "Ghost",
    description: "Turn your face into a ghost.",
    // Face mesh for the ghost visuals, hand for the victory toggle (Requirement 4.2).
    models: ["face", "hand"],
    gestures: [
      { gesture: "Hold a victory sign", action: "Toggle the ghost transformation", fallbackControl: "Toggle Ghost" },
      { gesture: null, action: "Return to your normal face", fallbackControl: "Return to neutral" },
    ],
  }),
  spell: define({
    id: "spell",
    label: "Spell",
    description: "Summon, charge and cast a fireball, or raise a shield.",
    models: ["hand"],
    gestures: [
      { gesture: "Show an open palm", action: "Summon a fireball", fallbackControl: "Summon fireball" },
      { gesture: "Close your hand into a fist", action: "Charge the fireball", fallbackControl: "Charge fireball" },
      { gesture: "Open your palm again", action: "Cast the fireball", fallbackControl: "Release fireball" },
      { gesture: "Lower your hand out of view", action: "Cancel the fireball", fallbackControl: "Cancel fireball" },
      {
        gesture: "Hold four fingers up with the thumb tucked in",
        action: "Raise the shield while held",
        fallbackControl: "Toggle Shield",
      },
    ],
  }),
  // Gesture_Mode (M3.2): Fireball_Combo and Ghost_Toggle without selecting an effect.
  // No gesture hints: the combo is a secret (M3.2 Requirement 1.6).
  gesture: define({
    id: "gesture",
    label: "Gestures",
    description: "Use your hands.",
    models: ["hand"],
    gestures: [],
  }),
});

/** Picker order (Requirement 7.1). */
export const EFFECT_IDS: readonly ActiveEffectId[] = Object.freeze(["ghost", "spell"]);
/** Home_View Effect_Testing_Section order (M2.5 Requirement 8.3, M3.2 Requirement 1.4). */
export const HOME_EFFECT_IDS: readonly ActiveEffectId[] = Object.freeze(["gesture", "none", "ghost", "spell"]);
/** Home_Effect when the Home_View opens: Gesture_Mode (M3.2 Requirement 1.1). Replaces the M2.5 None default. */
export const HOME_DEFAULT_EFFECT: ActiveEffectId = "gesture";

export const DEFAULT_ACTIVE_EFFECT: ActiveEffectId = "spell";

export function isActiveEffectId(value: unknown): value is ActiveEffectId {
  return typeof value === "string" && (EFFECT_IDS as readonly string[]).includes(value);
}
