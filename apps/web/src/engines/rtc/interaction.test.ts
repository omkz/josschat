import { describe, expect, it } from 'vitest';
import { createInteractionSession, FIREBALL_FLIGHT_MS, type DiscardReason, type InteractionSnapshot } from './interaction';

const MATCH = 'm_0123456789abcdef';
const OTHER_MATCH = 'm_fedcba9876543210';

type Listener = (event: Event) => void;

/** MOCK RTCDataChannel: tracks active listeners and keeps every message handler ever added. */
class MockChannel {
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent: string[] = [];
  closeCalls = 0;
  readonly listeners = new Map<string, Set<Listener>>();
  readonly everAddedMessageHandlers: Listener[] = [];

  addEventListener(type: string, listener: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
    if (type === 'message') this.everAddedMessageHandlers.push(listener);
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }
  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closeCalls += 1;
    this.readyState = 'closed';
  }
  deliver(data: string) {
    const event = { data } as MessageEvent;
    for (const listener of [...(this.listeners.get('message') ?? [])]) listener(event);
  }
  asChannel(): RTCDataChannel {
    return this as unknown as RTCDataChannel;
  }
}

/** MOCK timers: callbacks run only when `fireAll` is called. */
function mockTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  return {
    pending,
    setTimeout(callback: () => void, _ms: number) {
      pending.set(next, callback);
      return next++;
    },
    clearTimeout(handle: unknown) {
      pending.delete(handle as number);
    },
    fireAll() {
      const due = [...pending.values()];
      pending.clear();
      for (const callback of due) callback();
    },
  };
}

const throwMessage = (eventId: number, matchId = MATCH) =>
  JSON.stringify({ v: 1, type: 'fireball-throw', matchId, eventId });

function setup() {
  const timers = mockTimers();
  const logged: DiscardReason[] = [];
  const changes: InteractionSnapshot[] = [];
  let clock = 0;
  const session = createInteractionSession({
    matchId: MATCH,
    onChange: (snapshot) => changes.push(snapshot),
    isPaused: () => false,
    now: () => (clock += 1000),
    timers,
    log: (reason) => logged.push(reason),
  });
  const channel = new MockChannel();
  session.attach(channel.asChannel());
  session.setConnected(true);
  return { session, channel, timers, logged, changes };
}

describe('createInteractionSession', () => {
  it('starts one Incoming_Throw for a valid event and ends it after the flight', () => {
    const { session, channel, timers } = setup();
    channel.deliver(throwMessage(1));
    expect(session.snapshot.incoming).not.toBeNull();
    expect(timers.pending.size).toBe(1);
    timers.fireAll();
    expect(session.snapshot.incoming).toBeNull();
    expect(FIREBALL_FLIGHT_MS).toBeLessThanOrEqual(1500);
  });

  it('discards a Stale_Event from another Match', () => {
    const { session, channel, logged } = setup();
    channel.deliver(throwMessage(1, OTHER_MATCH));
    expect(session.snapshot.incoming).toBeNull();
    expect(logged).toEqual(['stale']);
  });

  it('discards an event received while not connected', () => {
    const { session, channel, logged } = setup();
    session.setConnected(false);
    channel.deliver(throwMessage(1));
    expect(session.snapshot.incoming).toBeNull();
    expect(logged).toEqual(['stale']);
  });

  it('discards a duplicate Event_Id', () => {
    const { session, channel, timers, logged } = setup();
    channel.deliver(throwMessage(3));
    timers.fireAll();
    channel.deliver(throwMessage(3));
    channel.deliver(throwMessage(2));
    expect(session.snapshot.incoming).toBeNull();
    expect(timers.pending.size).toBe(0);
    expect(logged).toEqual(['duplicate']);
  });

  it('ignores messages from a detached channel', () => {
    const { session, channel, logged } = setup();
    const staleHandler = channel.everAddedMessageHandlers[0]!;
    const fresh = new MockChannel();
    session.attach(fresh.asChannel());

    expect(channel.listenerCount()).toBe(0);
    expect(channel.closeCalls).toBe(1);
    channel.deliver(throwMessage(1));
    // A handler captured before detach must still be rejected by the channel guard.
    staleHandler({ data: throwMessage(1) } as MessageEvent);
    expect(session.snapshot.incoming).toBeNull();
    expect(logged).toEqual(['wrong-channel']);

    fresh.deliver(throwMessage(1));
    expect(session.snapshot.incoming).not.toBeNull();
  });

  it('setConnected(false) clears both flights and their timers', () => {
    const { session, channel, timers } = setup();
    expect(session.throwFireball()).toBe(true);
    // A second throw while the Outgoing_Throw plays sends nothing.
    expect(session.throwFireball()).toBe(false);
    expect(channel.sent).toHaveLength(1);
    channel.deliver(throwMessage(1));
    expect(session.snapshot.outgoing).not.toBeNull();
    expect(session.snapshot.incoming).not.toBeNull();
    expect(timers.pending.size).toBe(2);

    session.setConnected(false);
    expect(session.snapshot.outgoing).toBeNull();
    expect(session.snapshot.incoming).toBeNull();
    expect(session.snapshot.available).toBe(false);
    expect(timers.pending.size).toBe(0);
    expect(session.throwFireball()).toBe(false);
    expect(channel.sent).toHaveLength(1);
  });

  it('throwFireball returns false and starts no Outgoing_Throw on a send error', () => {
    const { session, channel, timers } = setup();
    channel.send = () => {
      throw new Error('send failed');
    };
    expect(session.throwFireball()).toBe(false);
    expect(session.snapshot.outgoing).toBeNull();
    expect(timers.pending.size).toBe(0);
  });

  it('dispose clears flights, timers and handlers and is idempotent', () => {
    const { session, channel, timers, changes } = setup();
    session.throwFireball();
    channel.deliver(throwMessage(1));
    const changesBefore = changes.length;

    session.dispose();
    session.dispose();
    expect(timers.pending.size).toBe(0);
    expect(channel.listenerCount()).toBe(0);
    expect(channel.closeCalls).toBe(1);

    channel.everAddedMessageHandlers[0]!({ data: throwMessage(2) } as MessageEvent);
    expect(session.throwFireball()).toBe(false);
    session.setConnected(true);
    expect(channel.sent).toHaveLength(1);
    expect(timers.pending.size).toBe(0);
    expect(changes.length).toBe(changesBefore);
  });
});
describe('landed signal (M7.1)', () => {
  it('sets landedOutgoing only when the Outgoing_Throw completes', () => {
    const { session, timers } = setup();
    expect(session.throwFireball()).toBe(true);
    const id = session.snapshot.outgoing;
    expect(session.snapshot.landedOutgoing).toBeNull();
    timers.fireAll();
    expect(session.snapshot.outgoing).toBeNull();
    expect(session.snapshot.landedOutgoing).toBe(id);
    expect(session.snapshot.landedIncoming).toBeNull();
  });
  it('sets landedIncoming only when the Incoming_Throw completes, separately from outgoing', () => {
    const { session, channel, timers } = setup();
    channel.deliver(throwMessage(1));
    const id = session.snapshot.incoming;
    expect(session.snapshot.landedIncoming).toBeNull();
    timers.fireAll();
    expect(session.snapshot.landedIncoming).toBe(id);
    expect(session.snapshot.landedOutgoing).toBeNull();
  });
  it('lands both directions independently', () => {
    const { session, channel, timers } = setup();
    session.throwFireball();
    channel.deliver(throwMessage(1));
    const out = session.snapshot.outgoing;
    const inc = session.snapshot.incoming;
    timers.fireAll();
    expect(session.snapshot.landedOutgoing).toBe(out);
    expect(session.snapshot.landedIncoming).toBe(inc);
    expect(out).not.toBe(inc);
  });
  it('never lands a flight cancelled by cancelFlights', () => {
    const { session, channel, timers } = setup();
    session.throwFireball();
    channel.deliver(throwMessage(1));
    session.cancelFlights();
    expect(session.snapshot.outgoing).toBeNull();
    expect(session.snapshot.incoming).toBeNull();
    expect(timers.pending.size).toBe(0);
    timers.fireAll();
    expect(session.snapshot.landedOutgoing).toBeNull();
    expect(session.snapshot.landedIncoming).toBeNull();
  });
  it('cancelFlights clears earlier landed ids and keeps the session usable', () => {
    const { session, timers } = setup();
    session.throwFireball();
    timers.fireAll();
    expect(session.snapshot.landedOutgoing).not.toBeNull();
    session.cancelFlights();
    expect(session.snapshot.landedOutgoing).toBeNull();
    expect(session.throwFireball()).toBe(true);
    const id = session.snapshot.outgoing;
    timers.fireAll();
    expect(session.snapshot.landedOutgoing).toBe(id);
  });
  it('never lands a flight cleared by the Match ending (setConnected false)', () => {
    const { session, channel, timers } = setup();
    session.throwFireball();
    channel.deliver(throwMessage(1));
    session.setConnected(false);
    timers.fireAll();
    expect(session.snapshot.landedOutgoing).toBeNull();
    expect(session.snapshot.landedIncoming).toBeNull();
  });
  it('a stale completion timer of a cancelled flight never lands the replacement early', () => {
    const timers = mockTimers();
    const session = createInteractionSession({ matchId: MATCH, onChange: () => {}, isPaused: () => false, timers });
    const channel = new MockChannel();
    session.attach(channel.asChannel());
    session.setConnected(true);
    session.throwFireball();
    const [staleCallback] = [...timers.pending.values()];
    session.cancelFlights();
    session.throwFireball();
    const replacement = session.snapshot.outgoing;
    staleCallback!();
    expect(session.snapshot.outgoing).toBe(replacement);
    expect(session.snapshot.landedOutgoing).toBeNull();
  });
  it('never lands after dispose', () => {
    const { session, channel, timers } = setup();
    session.throwFireball();
    channel.deliver(throwMessage(1));
    session.dispose();
    timers.fireAll();
    expect(session.snapshot.landedOutgoing).toBeNull();
    expect(session.snapshot.landedIncoming).toBeNull();
  });
});
