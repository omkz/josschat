/**
 * Wording and options of the manual quality selector (Requirement 13.7).
 * One option per `QUALITY_TIERS` entry, in table order, after "Automatic".
 * Tier labels are the Diagnostics_Panel labels, so the selector and the
 * "Quality tier" row use the same words.
 */
import { QUALITY_TIERS } from "../../../engines/quality/qualityController";
import type { QualitySelection } from "../orchestrator";
import { QUALITY_TIER_LABELS } from "./formatDiagnostics";

export const QUALITY_SELECTION_LABEL = "Quality";
export const QUALITY_AUTOMATIC_LABEL = "Automatic";
export const QUALITY_SELECTION_HINT =
  "Automatic lowers or raises quality with the measured frame rate. A fixed setting stays until you choose Automatic.";

export interface QualitySelectionOption {
  readonly value: QualitySelection;
  readonly label: string;
}

export const QUALITY_SELECTION_OPTIONS: readonly QualitySelectionOption[] = Object.freeze([
  { value: "auto", label: QUALITY_AUTOMATIC_LABEL },
  ...QUALITY_TIERS.map((tier) => ({ value: tier.name, label: QUALITY_TIER_LABELS[tier.name] })),
]);
