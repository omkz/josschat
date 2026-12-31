/**
 * Face_Filter registry (M5.1 Requirement 1). Each filter is a small frozen
 * definition: a unique id, the picker label and a description. The visual
 * for an id is registered in `browserSession.ts`; adding a filter adds one
 * entry here and one visual factory there.
 *
 * Pure: no Svelte, no DOM.
 */
import type { RenderFaceFilterId } from "../../engines/render/effectVisual";

export type FaceFilterId = "off" | RenderFaceFilterId;

export interface FaceFilterDefinition {
  readonly id: FaceFilterId;
  readonly label: string;
  readonly description: string;
}

export const FACE_FILTER_DEFINITIONS: Readonly<Record<FaceFilterId, FaceFilterDefinition>> = Object.freeze({
  off: Object.freeze({ id: "off", label: "Off", description: "No face filter." }),
  sunglasses: Object.freeze({ id: "sunglasses", label: "Sunglasses", description: "Black sunglasses that follow your face." }),
});

/** Picker order: Off first. */
export const FACE_FILTER_IDS: readonly FaceFilterId[] = Object.freeze(["off", "sunglasses"]);

/** The selection lasts for the page session and starts Off (M5.1 Decision 4). */
export const DEFAULT_FACE_FILTER: FaceFilterId = "off";

export function isFaceFilterId(value: unknown): value is FaceFilterId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(FACE_FILTER_DEFINITIONS, value);
}

export const FACE_FILTER_TEXT = Object.freeze({
  LOADING: "Loading face filter.",
  FAILED: "The face filter could not be shown.",
  MODEL_FAILED: "The face tracking model could not be loaded.",
  RETRY: "Retry face filter",
});

/** What the Filter_Picker shows below the options: nothing, a loading line or an error with retry. */
export type FaceFilterStatus = { readonly kind: "loading" | "error"; readonly text: string } | null;

/** The orchestrator snapshot fields the status reads. */
export interface FaceFilterStatusInput {
  readonly phase: string;
  readonly faceFilter: FaceFilterId;
  readonly faceFilterError: boolean;
  readonly models: string;
  readonly failedModels: readonly string[];
}

export function describeFaceFilterStatus(s: FaceFilterStatusInput): FaceFilterStatus {
  if (s.faceFilter === "off") return null;
  if (s.faceFilterError) return { kind: "error", text: FACE_FILTER_TEXT.FAILED };
  if (s.phase !== "running" && s.phase !== "paused") return null;
  if (s.models === "error" && s.failedModels.includes("face")) return { kind: "error", text: FACE_FILTER_TEXT.MODEL_FAILED };
  if (s.models === "loading") return { kind: "loading", text: FACE_FILTER_TEXT.LOADING };
  return null;
}
