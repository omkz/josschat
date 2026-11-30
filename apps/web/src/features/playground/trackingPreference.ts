/**
 * Default for the Gesture_Tracking_Setting (Requirements 7.1, 8.1).
 *
 * A Mobile_Device (primary pointer is coarse) starts with gesture tracking off;
 * any other browser, including one without `matchMedia`, starts with it on.
 * This is a feature query, not UA sniffing: a touch laptop with a fine primary
 * pointer counts as a Desktop_Device.
 */

export const COARSE_POINTER_QUERY = "(pointer: coarse)";

export type MatchMediaLike = (query: string) => { matches: boolean };

/** The global `matchMedia`, bound to avoid "Illegal invocation", or undefined when missing. */
function globalMatchMedia(): MatchMediaLike | undefined {
  const mm = (globalThis as { matchMedia?: unknown }).matchMedia;
  return typeof mm === "function" ? (query) => (mm as MatchMediaLike).call(globalThis, query) : undefined;
}

export function defaultGestureTracking(matchMedia: MatchMediaLike | undefined = globalMatchMedia()): boolean {
  if (typeof matchMedia !== "function") return true;
  return !matchMedia(COARSE_POINTER_QUERY).matches;
}
