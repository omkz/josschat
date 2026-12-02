/**
 * Signaling integration tests (R17.4, R4.4, R5.1, R5.2, R5.6, R5.7, R3.11,
 * R8.2, R8.3, R9.5): a real Node server on an ephemeral loopback port with the
 * production composition (`createServerRuntime`: Matchmaker, registry,
 * dispatcher, lifecycle, moderation), a temporary migrated SQLite database,
 * real Better Auth sessions for Tester accounts created through the
 * Operator_Script helper, and `ws` clients. Only interval lengths are shortened.
 */
import { serve, type ServerType } from '@hono/node-server';
import { serverMessage, type IceConfig, type ServerMessage } from '@josschat/shared';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createIceCredentialProvider } from '../../infrastructure/ice/iceCredentialProvider';
import { createLogger } from '../../infrastructure/logger';
import { createNodeWebSocket } from '../../infrastructure/websocket';
import { createServerRuntime, type ServerRuntime } from '../../runtime';
import { createAuth } from '../auth/auth';
import { createTesterAccounts, type TesterAccounts } from '../auth/testerAccounts';
import { recordAttestation } from '../users/service';

const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'correct-horse-battery';
const STUN_URL = 'stun:stun.example.com:3478';
const TURN_URL = 'turn:turn.example.com:3478';
const WAIT_MS = 3_000;
const SESSION_RECHECK_MS = 100;

/** Polls until `predicate` holds: server-side close callbacks run after the client already saw the close. */
async function eventually(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type Msg<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

/** A `ws` client that validates every server message and lets tests await them in order. */
class Client {
  readonly messages: ServerMessage[] = [];
  private cursor = 0;
  private waiters: (() => void)[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const parsed = serverMessage.safeParse(JSON.parse(String(data)));
      if (!parsed.success) throw new Error('server sent an invalid message');
      this.messages.push(parsed.data);
      this.wake();
    });
    this.closed = new Promise((resolve) =>
      socket.once('close', (code, reason) => {
        resolve({ code, reason: reason.toString() });
        this.wake();
      }),
    );
  }

  private wake() {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  send(message: object | string): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify({ v: 1, ...message }));
  }

  /** Next unread message of `type`; earlier unread messages of other types are skipped. */
  async next<T extends ServerMessage['type']>(type: T): Promise<Msg<T>> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      while (this.cursor < this.messages.length) {
        const message = this.messages[this.cursor++]!;
        if (message.type === type) return message as Msg<T>;
      }
      if (this.socket.readyState === WebSocket.CLOSED) throw new Error(`closed while waiting for ${type}`);
      const remaining = deadline - Date.now();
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

  /**
   * Round trip that proves the server processed every earlier frame of this
   * socket: an invalid frame is answered with a `schema` error, in order.
   */
  async barrier(): Promise<void> {
    this.send('{}');
    const error = await this.next('error');
    expect(error.code).toBe('schema');
  }

  /** All received messages of `type`, read or not. */
  all<T extends ServerMessage['type']>(type: T): Msg<T>[] {
    return this.messages.filter((message): message is Msg<T> => message.type === type);
  }
}

interface Harness {
  readonly runtime: ServerRuntime;
  readonly testers: TesterAccounts;
  readonly url: string;
  /** Creates a Tester, optionally attested, and returns its id and session cookie. */
  tester(name: string, options?: { attested?: boolean }): Promise<{ id: string; email: string; cookie: string }>;
  /** Opens a socket; resolves with the HTTP status of a refused upgrade, or the client once `hello` arrived. */
  connect(headers: Record<string, string>): Promise<{ status: number } | { status: 'open'; client: Client; hello: Msg<'hello'> }>;
  /** Connects with the allowed Origin and the cookie, and expects success. */
  open(cookie: string): Promise<{ client: Client; hello: Msg<'hello'> }>;
  /** Sets the stored role directly in the database, as the role is read from there on every check. */
  setRole(userId: string, role: string | null): void;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

async function startServer(env: Record<string, string> = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'josschat-signaling-'));
  const handle: DatabaseHandle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
  runMigrations(handle.db);
  const config = loadConfig({
    NODE_ENV: 'test',
    JOSSCHAT_DATABASE_FILE: join(dir, 'test.db'),
    BETTER_AUTH_SECRET: 'a'.repeat(40),
    JOSSCHAT_ALLOWED_ORIGINS: ORIGIN,
    JOSSCHAT_STUN_URLS: STUN_URL,
    ...env,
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
    timing: { sessionRecheckMs: SESSION_RECHECK_MS },
  });
  const server = await new Promise<ServerType>((resolve) => {
    const s = serve(
      { fetch: runtime.app.fetch, hostname: '127.0.0.1', port: 0, websocket: { server: webSocket.server } },
      () => resolve(s),
    );
  });
  runtime.start();
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
  const testers = createTesterAccounts(auth, handle.db);
  const sockets = new Set<WebSocket>();

  const connect: Harness['connect'] = (headers) => {
    const socket = new WebSocket(url, { headers });
    sockets.add(socket);
    // Listening from the start, so no frame sent right after the handshake is missed.
    const client = new Client(socket);
    return new Promise((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        resolve({ status: response.statusCode ?? 0 });
        response.resume();
        socket.terminate();
      });
      socket.once('open', () => {
        client.next('hello').then((hello) => resolve({ status: 'open', client, hello }), reject);
      });
      socket.once('error', reject);
    });
  };

  const harness: Harness = {
    runtime,
    testers,
    url,
    async tester(name, options = {}) {
      const email = `${name}@example.com`;
      const { userId } = await testers.create(email, PASSWORD);
      if (options.attested !== false) recordAttestation(handle.db, userId, new Date());
      const response = await runtime.app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email, password: PASSWORD }),
      });
      if (response.status !== 200) throw new Error(`sign-in failed with ${response.status}`);
      const cookie = response.headers
        .getSetCookie()
        .map((line) => line.split(';')[0])
        .join('; ');
      return { id: userId, email, cookie };
    },
    connect,
    async open(cookie) {
      const result = await connect({ origin: ORIGIN, cookie });
      if (result.status !== 'open') throw new Error(`upgrade refused with ${result.status}`);
      return result;
    },
    setRole(userId, role) {
      handle.sqlite.prepare('update user set role = ? where id = ?').run(role, userId);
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
});

/** Two attested Testers matched with each other; `offerer` is the one with role offerer. */
async function matchedPair(h: Harness, privacyMode = false) {
  const first = await h.tester('first');
  const second = await h.tester('second');
  const a = await h.open(first.cookie);
  const b = await h.open(second.cookie);
  a.client.send({ type: 'join', privacyMode });
  await a.client.next('searching');
  b.client.send({ type: 'join', privacyMode });
  const [ma, mb] = await Promise.all([a.client.next('matched'), b.client.next('matched')]);
  expect(ma.matchId).toBe(mb.matchId);
  expect(ma.gen).toBe(1);
  expect([ma.role, mb.role].sort()).toEqual(['answerer', 'offerer']);
  const [offerer, answerer] =
    ma.role === 'offerer'
      ? [{ ...first, ...a, matched: ma }, { ...second, ...b, matched: mb }]
      : [{ ...second, ...b, matched: mb }, { ...first, ...a, matched: ma }];
  return { matchId: ma.matchId, offerer, answerer };
}

const turnUsernames = (config: IceConfig) =>
  config.iceServers.filter((server) => server.urls.some((u) => u.startsWith('turn'))).map((s) => s.username);

// Real sockets plus real password hashing (two scrypt runs per Tester) exceed the 5 s default under suite load.
describe('signaling over a real server', { timeout: 20_000 }, () => {
  it('refuses a foreign Origin with 403 and a missing session with 401', async () => {
    const h = await startServer();
    const { cookie } = await h.tester('alice');
    expect((await h.connect({ origin: 'https://evil.example', cookie })).status).toBe(403);
    expect((await h.connect({ cookie })).status).toBe(403);
    expect((await h.connect({ origin: ORIGIN })).status).toBe(401);
    expect(h.runtime.registry.size).toBe(0);
  });

  // R3.1-R3.4: the role is read from the database on every upgrade and every join.
  const ROLES: readonly (readonly [label: string, role: string | null, allowed: boolean])[] = [
    ['user', 'user', true],
    ['admin', 'admin', false],
    ['null', null, false],
    ['unknown string', 'moderator', false],
  ];

  it.each(ROLES)('upgrade with role %s', async (_label, role, allowed) => {
    const h = await startServer();
    const alice = await h.tester('alice');
    h.setRole(alice.id, role);
    const result = await h.connect({ origin: ORIGIN, cookie: alice.cookie });
    if (allowed) {
      expect(result.status).toBe('open');
      expect(h.runtime.registry.isOnline(alice.id)).toBe(true);
      expect(h.runtime.registry.size).toBe(1);
    } else {
      expect(result.status).toBe(403);
      expect(h.runtime.registry.size).toBe(0);
      expect(h.runtime.registry.isOnline(alice.id)).toBe(false);
    }
    expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('idle');
  });

  it.each(ROLES)('join with role %s', async (_label, role, allowed) => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const { client } = await h.open(alice.cookie);
    // The role changes after the socket is open, so the check at join must read the database.
    h.setRole(alice.id, role);
    client.send({ type: 'join', privacyMode: false });
    if (allowed) {
      await client.next('searching');
      expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('searching');
      expect(h.runtime.matchmaker.queuedTesters()).toHaveLength(1);
    } else {
      expect((await client.next('error')).code).toBe('not-eligible');
      expect(client.all('searching')).toHaveLength(0);
      expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('idle');
      expect(h.runtime.matchmaker.queuedTesters()).toHaveLength(0);
    }
  });

  it('refuses join without a current attestation with attestation-required', async () => {
    const h = await startServer();
    const alice = await h.tester('alice', { attested: false });
    const { client, hello } = await h.open(alice.cookie);
    expect(hello).toMatchObject({ relayAvailable: false, state: { kind: 'idle' } });
    client.send({ type: 'join', privacyMode: false });
    expect((await client.next('error')).code).toBe('attestation-required');
    expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('idle');
  });

  it('refuses a Privacy_Mode join without TURN with relay-unavailable and never queues it', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const { client, hello } = await h.open(alice.cookie);
    expect(hello.relayAvailable).toBe(false);
    client.send({ type: 'join', privacyMode: true });
    expect((await client.next('error')).code).toBe('relay-unavailable');
    expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('idle');
    expect(client.all('searching')).toHaveLength(0);
  });

  it('closes a flooding socket with 4008 after a second rate-limit violation', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const { client } = await h.open(alice.cookie);
    for (let i = 0; i < 60; i++) client.send({ type: 'pong' });
    expect((await client.next('error')).code).toBe('rate-limited');
    // Let at least one token refill, so the next run is a new violation.
    await new Promise((resolve) => setTimeout(resolve, 120));
    for (let i = 0; i < 20; i++) client.send({ type: 'pong' });
    expect(await client.closed).toEqual({ code: 4008, reason: 'policy' });
    await eventually(() => h.runtime.registry.size === 0);
  });

  it('closes the socket with 4001 once the session is revoked', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const { client } = await h.open(alice.cookie);
    // The session is still valid: re-checks keep the socket open.
    await new Promise((resolve) => setTimeout(resolve, SESSION_RECHECK_MS * 3));
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    await h.testers.revokeSessions(alice.email);
    expect(await client.closed).toEqual({ code: 4001, reason: 'unauthorized' });
    await eventually(() => h.runtime.registry.current(alice.id) === undefined);
  });

  it('closes the older socket with 4000 and ignores its later messages', async () => {
    const h = await startServer();
    const alice = await h.tester('alice');
    const first = await h.open(alice.cookie);
    const second = await h.open(alice.cookie);
    // Sent as soon as the replacement is up; the server must not act on it.
    first.client.send({ type: 'join', privacyMode: false });
    expect(await first.client.closed).toEqual({ code: 4000, reason: 'replaced' });
    await second.client.barrier();
    expect(h.runtime.matchmaker.stateOf(alice.id).kind).toBe('idle');
    expect(second.client.all('searching')).toHaveLength(0);
    expect(h.runtime.registry.current(alice.id)?.conn.isOpen()).toBe(true);
    // The current socket still works.
    second.client.send({ type: 'join', privacyMode: false });
    await second.client.next('searching');
  });

  it('matches two Testers and forwards SDP/ICE only within the Current_Match and generation', async () => {
    const h = await startServer();
    const { matchId, offerer, answerer } = await matchedPair(h);
    for (const side of [offerer, answerer]) {
      expect(side.matched.iceConfig.iceServers).toEqual([{ urls: [STUN_URL] }]);
    }
    const outsider = await h.tester('outsider');
    const carol = await h.open(outsider.cookie);
    const otherMatchId = 'x'.repeat(32);
    const candidate = { candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 };

    // A Tester outside the Match cannot inject signals into it.
    carol.client.send({ type: 'offer', matchId, gen: 1, sdp: 'v=0 outsider' });
    carol.client.send({ type: 'ice', matchId, gen: 1, candidate });
    await carol.client.barrier();
    // Stale Match_ID, future generation and wrong role are discarded.
    offerer.client.send({ type: 'offer', matchId: otherMatchId, gen: 1, sdp: 'v=0 stale-match' });
    offerer.client.send({ type: 'offer', matchId, gen: 2, sdp: 'v=0 future-gen' });
    offerer.client.send({ type: 'answer', matchId, gen: 1, sdp: 'v=0 offerer-answer' });
    offerer.client.send({ type: 'offer', matchId, gen: 1, sdp: 'v=0 valid' });
    offerer.client.send({ type: 'ice', matchId, gen: 1, candidate });
    answerer.client.send({ type: 'offer', matchId, gen: 1, sdp: 'v=0 answerer-offer' });
    answerer.client.send({ type: 'answer', matchId, gen: 1, sdp: 'v=0 answer' });

    expect(await answerer.client.next('offer')).toEqual({ v: 1, type: 'offer', matchId, gen: 1, sdp: 'v=0 valid' });
    expect(await answerer.client.next('ice')).toEqual({ v: 1, type: 'ice', matchId, gen: 1, candidate });
    expect(await offerer.client.next('answer')).toEqual({ v: 1, type: 'answer', matchId, gen: 1, sdp: 'v=0 answer' });
    await Promise.all([offerer.client.barrier(), answerer.client.barrier()]);
    expect(answerer.client.all('offer')).toHaveLength(1);
    expect(answerer.client.all('ice')).toHaveLength(1);
    expect(answerer.client.all('answer')).toHaveLength(0);
    expect(offerer.client.all('offer')).toHaveLength(0);
    expect(offerer.client.all('answer')).toHaveLength(1);
    expect(carol.client.all('offer')).toHaveLength(0);

    // An accepted ICE restart moves both to generation 2; generation 1 is now stale.
    offerer.client.send({ type: 'restart-ice', matchId, gen: 1 });
    const [na, nb] = await Promise.all([offerer.client.next('negotiation'), answerer.client.next('negotiation')]);
    expect(na).toMatchObject({ matchId, gen: 2, reason: 'ice-restart', iceConfig: { iceServers: [{ urls: [STUN_URL] }] } });
    expect(nb).toMatchObject({ matchId, gen: 2 });
    offerer.client.send({ type: 'offer', matchId, gen: 1, sdp: 'v=0 old-gen' });
    offerer.client.send({ type: 'offer', matchId, gen: 2, sdp: 'v=0 restart' });
    expect((await answerer.client.next('offer')).sdp).toBe('v=0 restart');
  });

  it('reports resumable in hello after a socket drop and resumes both peers with fresh ICE_Configs', async () => {
    const h = await startServer({
      JOSSCHAT_TURN_URLS: TURN_URL,
      JOSSCHAT_TURN_SHARED_SECRET: 's'.repeat(32),
    });
    const { matchId, offerer, answerer } = await matchedPair(h);
    expect(turnUsernames(offerer.matched.iceConfig)).toHaveLength(1);

    offerer.client.socket.close(1000);
    await offerer.client.closed;
    expect(await answerer.client.next('partner-reconnecting')).toMatchObject({ matchId });

    const back = await h.open(offerer.cookie);
    expect(back.hello).toMatchObject({ relayAvailable: true, state: { kind: 'resumable', matchId, role: 'offerer' } });
    back.client.send({ type: 'resume', matchId, peerAlive: true });
    const [resumed, partner] = await Promise.all([back.client.next('match-resumed'), answerer.client.next('partner-resumed')]);
    expect(resumed).toMatchObject({ matchId, gen: 2, role: 'offerer', privacyMode: false, renegotiate: 'ice-restart' });
    expect(partner).toMatchObject({ matchId, gen: 2, renegotiate: 'ice-restart' });
    // Each recipient gets its own freshly issued TURN credential.
    const issued = [offerer.matched.iceConfig, answerer.matched.iceConfig, resumed.iceConfig, partner.iceConfig].map(
      (config) => turnUsernames(config)[0],
    );
    expect(new Set(issued).size).toBe(4);

    // Signals flow again at the new generation through the new socket.
    back.client.send({ type: 'offer', matchId, gen: 2, sdp: 'v=0 resumed' });
    expect((await answerer.client.next('offer')).sdp).toBe('v=0 resumed');
  });

  it('gives Privacy_Mode peers relay-only ICE_Configs, fresh again on ICE restart', async () => {
    const h = await startServer({
      JOSSCHAT_TURN_URLS: TURN_URL,
      JOSSCHAT_TURN_SHARED_SECRET: 's'.repeat(32),
    });
    const { matchId, offerer, answerer } = await matchedPair(h, true);
    offerer.client.send({ type: 'restart-ice', matchId, gen: 1 });
    const [na, nb] = await Promise.all([offerer.client.next('negotiation'), answerer.client.next('negotiation')]);
    const configs = [offerer.matched.iceConfig, answerer.matched.iceConfig, na.iceConfig, nb.iceConfig];
    for (const config of configs) {
      expect(config.iceServers.length).toBeGreaterThan(0);
      for (const server of config.iceServers) for (const url of server.urls) expect(url).toMatch(/^turns?:/);
    }
    expect(new Set(configs.map((config) => turnUsernames(config)[0])).size).toBe(4);
  });
});
