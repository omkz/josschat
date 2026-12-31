/**
 * Impact trigger (M7.1): turns a panel's landed key into "start an Impact now" at most
 * once per key. Pure; no Svelte, no DOM, no timers.
 *
 * Keys are `matchId:id` for a Match's interaction session or `local:id` for a local
 * flight, so a new Match that reuses a flight id has a new key and always fires.
 * The key present when the trigger is created counts as consumed: a view that mounts,
 * re-renders or reconnects with a landed key already set never replays that Impact.
 */

/** Consumed keys kept for the replay check; landings are rate-limited, so a few suffice. */
export const IMPACT_TRIGGER_MEMORY = 16;

export interface ImpactTrigger {
  /** True exactly when `key` is a landed key this trigger has not seen before. */
  next(key: string | null): boolean;
}

export function impactKey(scope: string, id: number | null): string | null {
  return id === null ? null : `${scope}:${id}`;
}

export function createImpactTrigger(initialKey: string | null): ImpactTrigger {
  const consumed: string[] = [];
  function remember(key: string): void {
    consumed.push(key);
    if (consumed.length > IMPACT_TRIGGER_MEMORY) consumed.shift();
  }
  if (initialKey !== null) remember(initialKey);
  return {
    next(key) {
      if (key === null || consumed.includes(key)) return false;
      remember(key);
      return true;
    },
  };
}
