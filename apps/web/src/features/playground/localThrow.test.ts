import { describe, expect, it, vi } from 'vitest';
import { FIREBALL_FLIGHT_MS } from '../../engines/rtc/interaction';
import { IDLE_INTERACTION } from '../../engines/rtc/chatController';
import { isThrowAvailable } from '../chat/chatText';
import { createLocalStreamSource } from './localStreamSource';
import { createLocalThrow, type LocalThrowState, type LocalThrowTimers } from './localThrow';

function fakeTimers() {
  const pending = new Map<number, { at: number; callback: () => void }>();
  let now = 0;
  let next = 1;
  const timers: LocalThrowTimers = {
    setTimeout(callback, ms) {
      const id = next++;
      pending.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(handle) {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    pending: () => pending.size,
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(id);
          t.callback();
        }
      }
    },
  };
}

function setup() {
  const clock = fakeTimers();
  const states: LocalThrowState[] = [];
  const local = createLocalThrow((s) => states.push(s), clock.timers);
  return { clock, states, local };
}

describe('createLocalThrow', () => {
  it('starts one outgoing flight and ends it after FIREBALL_FLIGHT_MS', () => {
    const { clock, local } = setup();
    expect(local.throwFireball()).toBe(true);
    expect(local.state.outgoing).not.toBeNull();
    expect(local.throwFireball()).toBe(false);
    clock.advance(FIREBALL_FLIGHT_MS - 1);
    expect(local.state.outgoing).not.toBeNull();
    clock.advance(1);
    expect(local.state).toMatchObject({ outgoing: null, incoming: null });
    expect(local.throwFireball()).toBe(true);
  });

  it('plays incoming and outgoing flights independently with distinct ids', () => {
    const { local } = setup();
    local.throwFireball();
    local.receiveFireball();
    expect(local.state.outgoing).not.toBeNull();
    expect(local.state.incoming).not.toBeNull();
    expect(local.state.outgoing).not.toBe(local.state.incoming);
    expect(local.receiveFireball()).toBe(false);
  });

  it('reset clears flights and timers; dispose rejects further throws', () => {
    const { clock, local, states } = setup();
    local.throwFireball();
    local.receiveFireball();
    local.reset();
    expect(local.state).toEqual({ outgoing: null, incoming: null, landedOutgoing: null, landedIncoming: null });
    expect(clock.pending()).toBe(0);
    local.throwFireball();
    local.dispose();
    expect(clock.pending()).toBe(0);
    const published = states.length;
    expect(local.throwFireball()).toBe(false);
    expect(local.receiveFireball()).toBe(false);
    local.dispose();
    expect(states.length).toBe(published);
  });

  it('combo hook releases as sent, and blocks a new summon while a flight plays', () => {
    const { clock, local } = setup();
    expect(local.combo.blocked()).toBe(false);
    expect(local.combo.release()).toBe(true);
    expect(local.combo.blocked()).toBe(true);
    expect(local.combo.release()).toBe(false);
    clock.advance(FIREBALL_FLIGHT_MS);
    expect(local.combo.blocked()).toBe(false);
  });

  it('keeps Throw Fireball available without a partner until a flight is playing', () => {
    const { local } = setup();
    expect(isThrowAvailable('idle', { ...IDLE_INTERACTION, outgoing: local.state.outgoing })).toBe(true);
    local.throwFireball();
    expect(isThrowAvailable('idle', { ...IDLE_INTERACTION, outgoing: local.state.outgoing })).toBe(false);
  });
});

describe('createLocalStreamSource', () => {
  it('notifies listeners only on a change and stops after unsubscribe', () => {
    const source = createLocalStreamSource();
    const listener = vi.fn();
    const off = source.onRemoteStream(listener);
    const stream = {} as MediaStream;
    source.set(stream);
    source.set(stream);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(source.remoteStream).toBe(stream);
    source.set(null);
    expect(listener).toHaveBeenLastCalledWith(null);
    off();
    source.set(stream);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
describe('localThrow landed signal (M7.1)', () => {
  it('lands each direction only on completion, independently', () => {
    const { clock, local } = setup();
    local.throwFireball();
    const out = local.state.outgoing;
    clock.advance(FIREBALL_FLIGHT_MS / 2);
    local.receiveFireball();
    const inc = local.state.incoming;
    expect(local.state.landedOutgoing).toBeNull();
    clock.advance(FIREBALL_FLIGHT_MS / 2);
    expect(local.state.landedOutgoing).toBe(out);
    expect(local.state.landedIncoming).toBeNull();
    clock.advance(FIREBALL_FLIGHT_MS / 2);
    expect(local.state.landedIncoming).toBe(inc);
    expect(local.state.landedOutgoing).toBe(out);
  });
  it('a gesture release lands like the button', () => {
    const { clock, local } = setup();
    expect(local.combo.release()).toBe(true);
    const out = local.state.outgoing;
    clock.advance(FIREBALL_FLIGHT_MS);
    expect(local.state.landedOutgoing).toBe(out);
  });
  it('cancel never lands pending flights, clears landed ids and stays usable', () => {
    const { clock, local } = setup();
    local.throwFireball();
    clock.advance(FIREBALL_FLIGHT_MS);
    local.throwFireball();
    local.receiveFireball();
    local.cancel();
    expect(local.state).toEqual({ outgoing: null, incoming: null, landedOutgoing: null, landedIncoming: null });
    expect(clock.pending()).toBe(0);
    clock.advance(FIREBALL_FLIGHT_MS * 2);
    expect(local.state.landedOutgoing).toBeNull();
    expect(local.state.landedIncoming).toBeNull();
    expect(local.throwFireball()).toBe(true);
  });
  it('never lands after dispose', () => {
    const { clock, local } = setup();
    local.throwFireball();
    local.dispose();
    clock.advance(FIREBALL_FLIGHT_MS);
    expect(local.state.landedOutgoing).toBeNull();
    local.cancel();
  });
});
