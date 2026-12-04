/**
 * Local-only cross-screen Fireball flow for the Playground.
 *
 * The Playground has no partner, no DataChannel and no Peer_Connection, so the
 * M3.1 `InteractionSession` (which needs an `RTCDataChannel`) is not used.
 * This module keeps the same observable shape as the interaction snapshot
 * (`outgoing` / `incoming` flight ids, one flight of each kind at a time, each
 * lasting `FIREBALL_FLIGHT_MS`), so the same `FireballFlight` overlay and the
 * same `isThrowAvailable` rule apply. Nothing here touches the network.
 *
 * It also provides the Gesture_Mode `ComboHook`: a Combo_Release starts the
 * outgoing flight and reports it as sent, so the flight between the panels is
 * the only travelling Fireball, as in a connected match.
 *
 * Framework-independent: no Svelte, no DOM.
 */
import { FIREBALL_FLIGHT_MS } from '../../engines/rtc/interaction';
import type { ComboHook } from './orchestrator';

export interface LocalThrowState {
  /** Flight id of the playing Local_Panel to second-panel flight, or null. */
  readonly outgoing: number | null;
  /** Flight id of the playing second-panel to Local_Panel flight, or null. */
  readonly incoming: number | null;
}

export interface LocalThrowTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LocalThrow {
  readonly state: LocalThrowState;
  /** Starts an outgoing flight. False while one is playing or after dispose. */
  throwFireball(): boolean;
  /** Simulates a partner's throw: starts an incoming flight. False while one is playing or after dispose. */
  receiveFireball(): boolean;
  /** Clears both flights and their timers; the instance stays usable. */
  reset(): void;
  /** Clears both flights and rejects further throws. Idempotent. */
  dispose(): void;
  /** Hook for the orchestrator's Gesture_Mode release path. */
  readonly combo: ComboHook;
}

const defaultTimers: LocalThrowTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export function createLocalThrow(
  onChange: (state: LocalThrowState) => void,
  timers: LocalThrowTimers = defaultTimers,
): LocalThrow {
  let disposed = false;
  let nextId = 1;
  let outgoing: number | null = null;
  let incoming: number | null = null;
  let outgoingTimer: unknown = null;
  let incomingTimer: unknown = null;
  let state: LocalThrowState = Object.freeze({ outgoing, incoming });

  function publish(): void {
    state = Object.freeze({ outgoing, incoming });
    onChange(state);
  }

  function start(kind: 'outgoing' | 'incoming'): boolean {
    if (disposed) return false;
    if ((kind === 'outgoing' ? outgoing : incoming) !== null) return false;
    const id = nextId++;
    const handle = timers.setTimeout(() => {
      if (kind === 'outgoing') {
        outgoingTimer = null;
        if (outgoing !== id) return;
        outgoing = null;
      } else {
        incomingTimer = null;
        if (incoming !== id) return;
        incoming = null;
      }
      publish();
    }, FIREBALL_FLIGHT_MS);
    if (kind === 'outgoing') {
      outgoing = id;
      outgoingTimer = handle;
    } else {
      incoming = id;
      incomingTimer = handle;
    }
    publish();
    return true;
  }

  function clear(): boolean {
    if (outgoingTimer !== null) timers.clearTimeout(outgoingTimer);
    if (incomingTimer !== null) timers.clearTimeout(incomingTimer);
    outgoingTimer = null;
    incomingTimer = null;
    const had = outgoing !== null || incoming !== null;
    outgoing = null;
    incoming = null;
    return had;
  }

  return {
    get state() {
      return state;
    },
    throwFireball: () => start('outgoing'),
    receiveFireball: () => start('incoming'),
    reset() {
      if (clear()) publish();
    },
    dispose() {
      if (disposed) return;
      clear();
      disposed = true;
    },
    combo: {
      release: () => start('outgoing'),
      // A playing outgoing flight blocks a new summon (M3.2 R5.5), as in a match.
      blocked: () => outgoing !== null,
    },
  };
}
