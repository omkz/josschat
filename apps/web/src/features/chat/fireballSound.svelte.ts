import { untrack } from 'svelte';
import { createFireballAudio } from '../../engines/audio/fireballAudio';
import { createImpactTrigger, impactKey } from './impactTrigger';

const preference = 'josschat.fireballSound';
const directions = ['outgoing', 'incoming'] as const;
type Direction = typeof directions[number];
type Flights = Record<Direction, number | null>;
type Landings = Record<Direction, string | null>;

function initialSetting() {
  try {
    return sessionStorage.getItem(preference) !== 'off';
  } catch {
    return true;
  }
}

/** Owned by the view, independent of the shader, the impact DOM and the call's audio tracks. */
export function createFireballSound(snapshot: () => {
  scope: string | null;
  flights: Flights;
  landed: Landings;
}) {
  const audio = createFireballAudio();
  let enabled = $state(initialSetting());
  audio.setEnabled(enabled);
  const initial = untrack(snapshot);
  const trigger = (direction: Direction) =>
    createImpactTrigger(impactKey(initial.scope ?? 'local', initial.flights[direction]));
  const seen = { outgoing: trigger('outgoing'), incoming: trigger('incoming') };
  const pending: Record<Direction, string | null> = { outgoing: null, incoming: null };
  let lastScope = initial.scope;

  function stop() {
    pending.outgoing = pending.incoming = null;
    audio.stopAll();
  }

  $effect(() => {
    const { scope, flights, landed } = snapshot();
    if (scope !== lastScope) stop();
    lastScope = scope;
    if (scope === null) return;
    for (const direction of directions) {
      const key = impactKey(scope, flights[direction]);
      const previous = pending[direction];
      if (previous === key) continue;
      if (previous !== null) {
        audio.flight(direction, false);
        pending[direction] = null;
        // Only an observed flight ending on its own landing key can produce sound.
        if (landed[direction] === previous) audio.land(direction);
      }
      if (key !== null && seen[direction].next(key)) {
        pending[direction] = key;
        audio.flight(direction, true);
      }
    }
  });

  $effect(() => {
    const events = ['pointerdown', 'keydown', 'click'] as const;
    for (const event of events) window.addEventListener(event, audio.unlock, true);
    window.addEventListener('pagehide', stop);
    return () => {
      for (const event of events) window.removeEventListener(event, audio.unlock, true);
      window.removeEventListener('pagehide', stop);
      audio.dispose();
    };
  });

  return {
    get enabled() { return enabled; },
    stop,
    toggle() {
      enabled = !enabled;
      audio.setEnabled(enabled);
      if (enabled) audio.unlock();
      try {
        sessionStorage.setItem(preference, enabled ? 'on' : 'off');
      } catch {
        // Keep the in-memory setting when browser storage is unavailable.
      }
    },
  };
}
