/**
 * Moderation integration tests (R12.1 to R12.5, R12.9 to R12.11, R6.3): a real
 * Node server on an ephemeral loopback port with the production composition
 * (`createServerRuntime`), a temporary migrated SQLite database, real Better
 * Auth sessions, `ws` clients for signaling and HTTP `fetch` with the session
 * cookie for `POST /api/report` and `POST /api/block`.
 *
 * Tests that need time to pass fake only `Date` (installed before the runtime
 * is built, so every injected clock reads it); timers and sockets stay real.
 */
import { serve, type ServerType } from '@hono/node-server';
import { REMATCH_COOLDOWN_MS, REPORT_WINDOW_MS, serverMessage, type ServerMessage } from '@josschat/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createIceCredentialProvider } from '../../infrastructure/ice/iceCredentialProvider';
import { createLogger } from '../../infrastructure/logger';
import { createNodeWebSocket } from '../../infrastructure/websocket';
import { createServerRuntime, type ServerRuntime } from '../../runtime';
import { createAuth } from '../auth/auth';
import { createTesterAccounts } from '../auth/testerAccounts';
import { pairKey } from '../matchmaking/pairKey';
import { recordAttestation } from '../users/service';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';
const WAIT_MS = 3_000;
const TICK_MS = 20;

type Msg<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

/** A `ws` client that validates every server message and lets tests await them in order. */
class Client {
  readonly messages: ServerMessage[] = [];
  private cursor = 0;
  private waiters: (() => void)[] = [];

  constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const parsed = serverMessage.safeParse(JSON.parse(String(data)));
      if (!parsed.success) throw new Error('server sent an invalid message');
      this.messages.push(parsed.data);
      this.wake();
    });
    socket.once('close', () => this.wake());
  }

  private wake() {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  send(message: object | string): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify({ v: 1, ...message }));
  }

  /** Next unread message of `type`; earlier unread messages of other types are skipped. */
  async next<T extends ServerMessage['type']>(type: T): Promise<Msg<T>> {
    const deadline = performance.now() + WAIT_MS;
    for (;;) {
      while (this.cursor < this.messages.length) {
        const message = this.messages[this.cursor++]!;
        if (message.type === type) return message as Msg<T>;
      }
      if (this.socket.readyState === WebSocket.CLOSED) throw new Error(`closed while waiting for ${type}`);
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`timed out waiting for ${type}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Proves the server processed every earlier frame and sent every earlier message of this socket. */
  async barrier(): Promise<void> {
    this.send('{}');
    expect((await this.next('error')).code).toBe('schema');
  }

  /** Unread message types since the last `next`, then marks them read. */
  drain(): ServerMessage['type'][] {
    const unread = this.messages.slice(this.cursor).map((message) => message.type);
    this.cursor = this.messages.length;
    return unread;
  }
}

interface TesterHandle {
  readonly id: string;
  readonly cookie: string;
  readonly client: Client;
}

interface Harness {
  readonly runtime: ServerRuntime;
  readonly handle: DatabaseHandle;
  /** Creates an attested Tester, signs it in and opens its Signaling_Socket. */
  tester(name: string): Promise<TesterHandle>;
  post(path: '/api/report' | '/api/block', cookie: string, body: unknown): Promise<{ status: number; body: unknown }>;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

async function startServer(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'josschat-moderation-'));
  const handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
  runMigrations(handle.db);
  const config = loadConfig({
    NODE_ENV: 'test',
    JOSSCHAT_DATABASE_FILE: join(dir, 'test.db'),
    BETTER_AUTH_SECRET: 'a'.repeat(40),
    JOSSCHAT_ALLOWED_ORIGINS: ORIGIN,
    JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
  });
  const logger = createLogger({ sink: () => undefined });
  const auth = createAuth({ db: handle.db, config, logger });
  const webSocket = createNodeWebSocket();
  const runtime = createServerRuntime({
    config,
    logger,
    db: handle.db,
    auth,
    ice: createIceCredentialProvider(config),
    upgradeWebSocket: webSocket.upgradeWebSocket,
    timing: { matchmakerTickMs: TICK_MS },
  });
  const server = await new Promise<ServerType>((resolve) => {
    const s = serve(
      { fetch: runtime.app.fetch, hostname: '127.0.0.1', port: 0, websocket: { server: webSocket.server } },
      () => resolve(s),
    );
  });
  runtime.start();
  const port = (server.address() as AddressInfo).port;
  const testers = createTesterAccounts(auth, handle.db);
  const sockets = new Set<WebSocket>();

  const harness: Harness = {
    runtime,
    handle,
    async tester(name) {
      const email = `${name}@example.com`;
      const { userId } = await testers.create(email, PASSWORD);
      recordAttestation(handle.db, userId, new Date());
      const response = await fetch(`http://127.0.0.1:${port}/api/auth/sign-in/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email, password: PASSWORD }),
      });
      if (response.status !== 200) throw new Error(`sign-in failed with ${response.status}`);
      const cookie = response.headers
        .getSetCookie()
        .map((line) => line.split(';')[0])
        .join('; ');
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { origin: ORIGIN, cookie } });
      sockets.add(socket);
      const client = new Client(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve());
        socket.once('error', reject);
      });
      await client.next('hello');
      return { id: userId, cookie, client };
    },
    async post(path, cookie, body) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    async close() {
      runtime.stop();
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.close();
  vi.useRealTimers();
});

const blocks = (h: Harness) =>
  h.handle.sqlite.prepare('select blocker_id, blocked_id, pair_key from block').all() as {
    blocker_id: string;
    blocked_id: string;
    pair_key: string;
  }[];
const reports = (h: Harness) =>
  h.handle.sqlite.prepare('select reporter_id, reported_id, match_id, reason from report').all();

/** `x` joins first and waits for `searching`, then `y` joins; returns the shared Match_ID. */
async function pair(x: TesterHandle, y: TesterHandle): Promise<string> {
  x.client.send({ type: 'join', privacyMode: false });
  await x.client.next('searching');
  y.client.send({ type: 'join', privacyMode: false });
  return rejoined(x, y);
}

/** Awaits `matched` on both sides and returns the shared Match_ID. */
async function rejoined(x: TesterHandle, y: TesterHandle): Promise<string> {
  const [mx, my] = await Promise.all([x.client.next('matched'), y.client.next('matched')]);
  expect(mx.matchId).toBe(my.matchId);
  return mx.matchId;
}

/** `leaver` stops the Match: it goes idle, `stayer` gets `partner-left` and is requeued. */
async function stopMatch(leaver: TesterHandle, stayer: TesterHandle, matchId: string): Promise<void> {
  leaver.client.send({ type: 'stop' });
  expect(await stayer.client.next('partner-left')).toMatchObject({ matchId });
  await stayer.client.next('searching');
  await leaver.client.next('match-ended');
}

// Each test signs in several Testers with real password hashing, which is slow under a parallel full run.
describe('report and block over a real server', { timeout: 15_000 }, () => {
  it.each(['/api/block', '/api/report'] as const)(
    '%s of the Current_Match partner ends the match, notifies the partner and requeues both',
    async (path) => {
      const h = await startServer();
      const alice = await h.tester('alice');
      const bob = await h.tester('bob');
      const matchId = await pair(alice, bob);

      const body = path === '/api/report' ? { matchId, reason: 'harassment' } : { matchId };
      expect(await h.post(path, alice.cookie, body)).toEqual({ status: 200, body: { ended: true } });

      expect(await bob.client.next('partner-left')).toEqual({ v: 1, type: 'partner-left', matchId });
      await bob.client.next('searching');
      expect(await alice.client.next('match-ended')).toMatchObject({ matchId, reason: 'blocked' });
      await alice.client.next('searching');
      expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('searching');
      expect(h.runtime.matchmaker.stateOf(bob.id).kind).toBe('searching');
      expect(blocks(h)).toEqual([{ blocker_id: alice.id, blocked_id: bob.id, pair_key: pairKey(alice.id, bob.id) }]);
      expect(reports(h)).toEqual(
        path === '/api/report' ? [{ reporter_id: alice.id, reported_id: bob.id, match_id: matchId, reason: 'harassment' }] : [],
      );
      // Both wait in the queue; the blocked pair is not matched again.
      await Promise.all([alice.client.barrier(), bob.client.barrier()]);
      expect(alice.client.drain()).not.toContain('matched');
      expect(bob.client.drain()).not.toContain('matched');
    },
  );

  it('blocking a previous-match partner keeps the unrelated Current_Match running', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const bob = await h.tester('bob');
    const carol = await h.tester('carol');
    const previous = await pair(alice, bob);
    await stopMatch(bob, alice, previous);
    carol.client.send({ type: 'join', privacyMode: false });
    const current = await rejoined(alice, carol);

    expect(await h.post('/api/report', alice.cookie, { matchId: previous, reason: 'spam-or-scam' })).toEqual({
      status: 200,
      body: { ended: false },
    });

    expect(blocks(h)).toEqual([{ blocker_id: alice.id, blocked_id: bob.id, pair_key: pairKey(alice.id, bob.id) }]);
    expect(reports(h)).toEqual([{ reporter_id: alice.id, reported_id: bob.id, match_id: previous, reason: 'spam-or-scam' }]);
    await Promise.all([alice.client.barrier(), bob.client.barrier(), carol.client.barrier()]);
    // Only the barrier replies arrived after the request: no message to anyone.
    for (const side of [alice, bob, carol]) expect(side.client.drain()).toEqual([]);
    expect(h.runtime.matchmaker.currentMatch(alice.id)?.matchId).toBe(current);
    expect(h.runtime.matchmaker.currentMatch(carol.id)?.matchId).toBe(current);
  });

  it('blocking a previous Match_ID whose partner is also the current partner ends the Current_Match', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const bob = await h.tester('bob');
    const previous = await pair(alice, bob);
    await stopMatch(bob, alice, previous);
    // Stop starts no Rematch_Cooldown, so the pair is matched again at once.
    bob.client.send({ type: 'join', privacyMode: false });
    const current = await rejoined(alice, bob);
    expect(current).not.toBe(previous);

    expect(await h.post('/api/block', alice.cookie, { matchId: previous })).toEqual({ status: 200, body: { ended: true } });

    expect(await bob.client.next('partner-left')).toMatchObject({ matchId: current });
    expect(await alice.client.next('match-ended')).toMatchObject({ matchId: current, reason: 'blocked' });
    await Promise.all([alice.client.next('searching'), bob.client.next('searching')]);
    expect(h.runtime.matchmaker.currentMatch(alice.id)).toBeUndefined();
    expect(blocks(h)).toHaveLength(1);
  });

  it('rejects an unknown, foreign or expired Match_ID with 404 and stores nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await startServer();
    const alice = await h.tester('alice');
    const bob = await h.tester('bob');
    const carol = await h.tester('carol');
    const dave = await h.tester('dave');
    const ended = await pair(alice, bob);
    await stopMatch(bob, alice, ended);
    alice.client.send({ type: 'cancel' });
    const foreign = await pair(carol, dave);

    const notFound = { status: 404, body: { error: 'unknown-match' } };
    expect(await h.post('/api/block', alice.cookie, { matchId: 'u'.repeat(32) })).toEqual(notFound);
    expect(await h.post('/api/report', alice.cookie, { matchId: foreign, reason: 'other' })).toEqual(notFound);
    expect(h.runtime.matchmaker.currentMatch(carol.id)?.matchId).toBe(foreign);

    // Past the report window (the unconnected carol/dave Match also hits its connect timeout).
    vi.setSystemTime(Date.now() + REPORT_WINDOW_MS + 1_000);
    expect(await h.post('/api/block', alice.cookie, { matchId: ended })).toEqual(notFound);
    expect(await h.post('/api/report', alice.cookie, { matchId: ended, reason: 'other' })).toEqual(notFound);

    expect(blocks(h)).toEqual([]);
    expect(reports(h)).toEqual([]);
  });

  it('resolves the target from the Match_History and ignores client-supplied Tester ids', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const bob = await h.tester('bob');
    const carol = await h.tester('carol');
    const matchId = await pair(alice, bob);

    const response = await h.post('/api/report', alice.cookie, {
      matchId,
      reason: 'hate',
      testerId: carol.id,
      reportedId: carol.id,
      partnerId: carol.id,
      reporterId: carol.id,
    });
    expect(response).toEqual({ status: 200, body: { ended: true } });
    expect(blocks(h)).toEqual([{ blocker_id: alice.id, blocked_id: bob.id, pair_key: pairKey(alice.id, bob.id) }]);
    expect(reports(h)).toEqual([{ reporter_id: alice.id, reported_id: bob.id, match_id: matchId, reason: 'hate' }]);
    expect(JSON.stringify(response.body)).not.toContain(bob.id);
  });

  it('rejects the eleventh report in an hour with 429 and stores no further Report', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const bob = await h.tester('bob');
    const matchId = await pair(alice, bob);

    for (let i = 0; i < 10; i++) {
      const result = await h.post('/api/report', alice.cookie, { matchId, reason: 'other' });
      expect(result).toEqual({ status: 200, body: { ended: i === 0 } });
    }
    expect(await h.post('/api/report', alice.cookie, { matchId, reason: 'other' })).toEqual({
      status: 429,
      body: { error: 'rate-limited' },
    });
    expect(reports(h)).toHaveLength(10);
  });

  it('stores Reports with metadata columns only', async () => {
    const h = await startServer();
    const columns = (h.handle.sqlite.prepare('pragma table_info(report)').all() as { name: string }[])
      .map((column) => column.name)
      .sort();
    expect(columns).toEqual(['created_at', 'id', 'match_id', 'reason', 'reported_id', 'reporter_id']);
  });

  it('never rematches a blocked pair, even past the Rematch_Cooldown as the only two in the queue', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await startServer();
    const alice = await h.tester('alice');
    const bob = await h.tester('bob');
    const matchId = await pair(alice, bob);
    // Next starts the pair's Rematch_Cooldown and requeues both.
    alice.client.send({ type: 'next', matchId });
    await Promise.all([alice.client.next('searching'), bob.client.next('searching')]);

    expect(await h.post('/api/block', bob.cookie, { matchId })).toEqual({ status: 200, body: { ended: false } });

    vi.setSystemTime(Date.now() + REMATCH_COOLDOWN_MS + 1_000);
    // Let several real Matchmaker ticks run at the advanced time, then tick once more explicitly.
    await new Promise((resolve) => setTimeout(resolve, TICK_MS * 10));
    h.runtime.dispatcher.execute(h.runtime.matchmaker.tick());
    await Promise.all([alice.client.barrier(), bob.client.barrier()]);

    expect(alice.client.drain()).not.toContain('matched');
    expect(bob.client.drain()).not.toContain('matched');
    expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('searching');
    expect(h.runtime.matchmaker.stateOf(bob.id).kind).toBe('searching');
  });
});
