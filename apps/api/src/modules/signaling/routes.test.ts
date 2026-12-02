/**
 * `/ws` upgrade guard (R5.1, R5.2) against a real Node server on an ephemeral
 * loopback port, using the production WebSocket wiring and a `ws` client.
 */
import { serve, type ServerType } from '@hono/node-server';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../../app';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createLogger } from '../../infrastructure/logger';
import { createNodeWebSocket } from '../../infrastructure/websocket';
import { createAuth } from '../auth/auth';
import type { SessionInfo } from '../auth/session';
import { createTesterAccounts } from '../auth/testerAccounts';
import type { SignalingConnection, SignalingConnectionHandler, SignalingFrame } from './connection';

const ORIGIN = 'http://localhost:5173';
const EMAIL = 'tester@example.com';
const PASSWORD = 'correct-horse-battery';

type Event =
  | { readonly type: 'open'; readonly conn: SignalingConnection; readonly session: SessionInfo }
  | { readonly type: 'message'; readonly conn: SignalingConnection; readonly data: SignalingFrame }
  | { readonly type: 'close'; readonly conn: SignalingConnection; readonly code: number };

/** Records every callback and wakes waiters, so tests observe the real server-side calls. */
function recordingHandler() {
  const events: Event[] = [];
  let wake: (() => void) | null = null;
  const push = (event: Event) => {
    events.push(event);
    wake?.();
  };
  const handler: SignalingConnectionHandler = {
    onOpen: (conn, session) => push({ type: 'open', conn, session }),
    onMessage: (conn, data) => push({ type: 'message', conn, data }),
    onClose: (conn, code) => push({ type: 'close', conn, code }),
  };
  async function waitFor(count: number): Promise<void> {
    while (events.length < count) await new Promise<void>((resolve) => (wake = resolve));
  }
  return { events, handler, waitFor };
}

describe('/ws upgrade guard', () => {
  let dir: string;
  let handle: DatabaseHandle;
  let server: ServerType;
  let url: string;
  let recorder: ReturnType<typeof recordingHandler>;
  let signIn: () => Promise<string>;
  let userId: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-ws-'));
    handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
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
    userId = (await createTesterAccounts(auth, handle.db).create(EMAIL, PASSWORD)).userId;
    recorder = recordingHandler();
    const webSocket = createNodeWebSocket();
    const app = createApp({
      config,
      logger,
      auth,
      db: handle.db,
      signaling: { upgradeWebSocket: webSocket.upgradeWebSocket, handler: recorder.handler },
    });
    signIn = async () => {
      const response = await app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
      });
      if (response.status !== 200) throw new Error(`sign-in failed with ${response.status}`);
      return response.headers
        .getSetCookie()
        .map((line) => line.split(';')[0])
        .join('; ');
    };
    server = await new Promise<ServerType>((resolve) => {
      const s = serve(
        { fetch: app.fetch, hostname: '127.0.0.1', port: 0, websocket: { server: webSocket.server } },
        () => resolve(s),
      );
    });
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Resolves with the HTTP status of a rejected upgrade, or `'open'` when the handshake completes. */
  function attempt(headers: Record<string, string>): Promise<{ status: number | 'open'; socket: WebSocket }> {
    const socket = new WebSocket(url, { headers });
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve({ status: 'open', socket }));
      socket.once('unexpected-response', (_request, response) => {
        resolve({ status: response.statusCode ?? 0, socket });
        response.resume();
        socket.terminate();
      });
      socket.once('error', (error) => reject(error));
    });
  }

  it.each([
    ['missing', undefined],
    ['foreign', 'https://evil.example'],
    ['opaque', 'null'],
  ])('rejects a %s Origin with 403 before the handshake, even with a session', async (_label, origin) => {
    const cookie = await signIn();
    const headers: Record<string, string> = { cookie };
    if (origin !== undefined) headers['origin'] = origin;
    const { status } = await attempt(headers);
    expect(status).toBe(403);
    expect(recorder.events).toHaveLength(0);
  });

  it('rejects an upgrade without a session with 401', async () => {
    const { status } = await attempt({ origin: ORIGIN });
    expect(status).toBe(401);
    expect(recorder.events).toHaveLength(0);
  });

  it('rejects an upgrade with an expired session with 401', async () => {
    const cookie = await signIn();
    handle.sqlite.prepare('update session set expires_at = ? where user_id = ?').run(Date.now() - 1000, userId);
    const { status } = await attempt({ origin: ORIGIN, cookie });
    expect(status).toBe(401);
    expect(recorder.events).toHaveLength(0);
  });

  it('accepts a valid upgrade and hands the socket and session to the connection handler', async () => {
    const cookie = await signIn();
    const { status, socket } = await attempt({ origin: ORIGIN, cookie });
    expect(status).toBe('open');

    await recorder.waitFor(1);
    const open = recorder.events[0];
    expect(open?.type).toBe('open');
    if (open?.type !== 'open') return;
    expect(open.session).toMatchObject({ userId, email: EMAIL });
    expect(open.conn.isOpen()).toBe(true);

    const received = new Promise<string>((resolve) => socket.once('message', (data) => resolve(String(data))));
    open.conn.send('from-server');
    expect(await received).toBe('from-server');

    socket.send('from-client');
    await recorder.waitFor(2);
    expect(recorder.events[1]).toMatchObject({ type: 'message', conn: open.conn, data: 'from-client' });

    socket.close(1000);
    await recorder.waitFor(3);
    expect(recorder.events[2]).toMatchObject({ type: 'close', conn: open.conn, code: 1000 });
    expect(open.conn.isOpen()).toBe(false);
  });
});
