import { BACKOFF_MAX_MS, BACKOFF_MIN_MS, PROTOCOL_VERSION, type ServerMessage } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import {
  backoffDelay,
  createSignalingClient,
  signalingUrl,
  type SignalingStatus,
  type WebSocketLike,
} from './signalingClient';

// MOCK: fake WebSocket standing in for the browser WebSocket in unit tests.
class MockWebSocket implements WebSocketLike {
  readyState = 0;
  binaryType = 'blob';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: { readonly code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];
  closedWith: number | undefined;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number): void {
    this.closedWith = code;
    this.readyState = 3;
  }
  // Test drivers simulating server-side events.
  serverOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  serverSend(data: unknown): void {
    this.onmessage?.({ data });
  }
  serverClose(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

// MOCK: manual timer queue so backoff runs without real time.
function createMockTimers() {
  let nextId = 1;
  const pending = new Map<number, { callback: () => void; ms: number }>();
  return {
    pending,
    setTimeout(callback: () => void, ms: number): unknown {
      const id = nextId++;
      pending.set(id, { callback, ms });
      return id;
    },
    clearTimeout(handle: unknown): void {
      pending.delete(handle as number);
    },
    runAll(): void {
      for (const [id, timer] of [...pending]) {
        pending.delete(id);
        timer.callback();
      }
    },
  };
}

function setup() {
  const sockets: MockWebSocket[] = [];
  const statuses: SignalingStatus[] = [];
  const messages: ServerMessage[] = [];
  const invalid: string[] = [];
  const timers = createMockTimers();
  const client = createSignalingClient({
    url: 'ws://localhost:5173/ws',
    createSocket: (url) => {
      const socket = new MockWebSocket(url);
      sockets.push(socket);
      return socket;
    },
    timers,
    random: () => 0,
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    onInvalidMessage: (r) => invalid.push(r),
  });
  const last = () => sockets[sockets.length - 1]!;
  return { client, sockets, statuses, messages, invalid, timers, last };
}

const hello = JSON.stringify({ v: PROTOCOL_VERSION, type: 'hello', relayAvailable: false, state: { kind: 'idle' } });

describe('signalingUrl', () => {
  it('uses wss on https and ws otherwise, same origin /ws', () => {
    expect(signalingUrl({ protocol: 'https:', host: 'a.example.com' })).toBe('wss://a.example.com/ws');
    expect(signalingUrl({ protocol: 'http:', host: 'localhost:5173' })).toBe('ws://localhost:5173/ws');
  });
});

describe('backoffDelay', () => {
  it('doubles from the minimum and caps at the maximum', () => {
    expect(backoffDelay(1, () => 0)).toBe(BACKOFF_MIN_MS);
    expect(backoffDelay(2, () => 0)).toBe(2 * BACKOFF_MIN_MS);
    expect(backoffDelay(50, () => 0.99)).toBe(BACKOFF_MAX_MS);
    expect(backoffDelay(1, () => 0.99)).toBeLessThanOrEqual(BACKOFF_MAX_MS);
  });
});

describe('createSignalingClient', () => {
  it('forwards valid messages, drops invalid ones and answers ping with pong', () => {
    const { client, last, messages, invalid, statuses } = setup();
    client.connect();
    last().serverOpen();
    expect(statuses.map((s) => s.kind)).toEqual(['connecting', 'open']);

    last().serverSend(hello);
    last().serverSend('{not json');
    last().serverSend(JSON.stringify({ v: PROTOCOL_VERSION, type: 'nope' }));
    last().serverSend(JSON.stringify({ v: PROTOCOL_VERSION, type: 'ping' }));

    expect(messages.map((m) => m.type)).toEqual(['hello']);
    expect(invalid).toEqual(['invalid-json', 'schema']);
    expect(last().sent.map((s) => JSON.parse(s))).toEqual([{ v: PROTOCOL_VERSION, type: 'pong' }]);
  });

  it('reconnects with growing backoff after non-terminal closes and resets after hello', () => {
    const { client, last, sockets, statuses, timers } = setup();
    client.connect();
    for (const code of [1006, 1011, 4002, 4008]) {
      last().serverClose(code);
      timers.runAll();
    }
    const delays = statuses.flatMap((s) => (s.kind === 'reconnecting' ? [s.delayMs] : []));
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
    expect(sockets).toHaveLength(5);

    last().serverOpen();
    last().serverSend(hello);
    last().serverClose(1006);
    expect(statuses.at(-1)).toMatchObject({ kind: 'reconnecting', delayMs: BACKOFF_MIN_MS });
  });

  it.each([
    [4000, 'replaced'],
    [4001, 'signed-out'],
  ] as const)('treats close %i as terminal (%s) until an explicit connect', (code, terminal) => {
    const { client, last, sockets, statuses, timers } = setup();
    client.connect();
    last().serverOpen();
    last().serverClose(code);
    expect(statuses.at(-1)).toEqual({ kind: 'closed-terminal', terminal });
    expect(timers.pending.size).toBe(0);

    client.connect();
    expect(sockets).toHaveLength(2);
    expect(statuses.at(-1)).toEqual({ kind: 'connecting', attempt: 0 });
  });

  it('ignores events from a stale socket and stops everything on dispose', () => {
    const { client, last, sockets, messages, statuses, timers } = setup();
    client.connect();
    const first = last();
    first.serverClose(1006);
    timers.runAll();
    const second = last();
    expect(second).not.toBe(first);

    // MOCK: replay an event through a handler captured before the reconnect.
    const staleHandler = second.onmessage;
    client.dispose();
    expect(second.closedWith).toBe(1000);
    expect(second.onmessage).toBeNull();
    staleHandler?.({ data: hello });
    expect(messages).toHaveLength(0);

    const statusCount = statuses.length;
    client.connect();
    expect(sockets).toHaveLength(2);
    expect(statuses).toHaveLength(statusCount);
    expect(timers.pending.size).toBe(0);
  });

  it('ignores open, message and close events replayed from a replaced socket', () => {
    const { client, last, sockets, messages, statuses, timers } = setup();
    client.connect();
    const first = last();
    // MOCK: capture the first socket's handlers before the client detaches them.
    const staleOpen = first.onopen;
    const staleMessage = first.onmessage;
    const staleClose = first.onclose;
    first.serverClose(1006);
    timers.runAll();
    last().serverOpen();
    expect(sockets).toHaveLength(2);
    const statusCount = statuses.length;

    staleOpen?.({});
    staleMessage?.({ data: hello });
    staleClose?.({ code: 1006 });
    staleClose?.({ code: 4001 });

    expect(messages).toHaveLength(0);
    expect(statuses).toHaveLength(statusCount);
    expect(client.status).toEqual({ kind: 'open' });
    expect(timers.pending.size).toBe(0);
    expect(client.send({ v: PROTOCOL_VERSION, type: 'stop' })).toBe(true);
  });

  it('close() cancels a pending backoff reconnect and reports idle', () => {
    const { client, last, sockets, statuses, timers } = setup();
    client.connect();
    last().serverClose(1011);
    expect(timers.pending.size).toBe(1);
    client.close();
    expect(timers.pending.size).toBe(0);
    expect(statuses.at(-1)).toEqual({ kind: 'idle' });
    timers.runAll();
    expect(sockets).toHaveLength(1);
  });

  it('a terminal close during a backoff series stops reconnecting', () => {
    const { client, last, sockets, statuses, timers } = setup();
    client.connect();
    last().serverClose(1006);
    timers.runAll();
    last().serverClose(4000);
    expect(statuses.at(-1)).toEqual({ kind: 'closed-terminal', terminal: 'replaced' });
    expect(timers.pending.size).toBe(0);
    expect(sockets).toHaveLength(2);
  });

  it('send returns false unless the socket is open', () => {
    const { client, last } = setup();
    expect(client.send({ v: PROTOCOL_VERSION, type: 'stop' })).toBe(false);
    client.connect();
    expect(client.send({ v: PROTOCOL_VERSION, type: 'stop' })).toBe(false);
    last().serverOpen();
    expect(client.send({ v: PROTOCOL_VERSION, type: 'stop' })).toBe(true);
  });
});
