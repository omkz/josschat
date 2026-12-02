/**
 * Admin_API integration tests (task 4.4): the in-process Hono app with real
 * Better Auth, a real temporary SQLite database and a fake Logger sink.
 * Target accounts and their sessions are inserted with SQL (no hashing); only
 * the acting Administrator or Tester signs in over HTTP.
 *
 * Requirements: 1.6, 2.2, 2.3, 2.4, 2.7, 2.8, 6.1-6.5, 6.9, 6.10, 6.12, 9.1-9.3, 10.4, 10.5.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createLogger, type LogFields, type Logger } from '../../infrastructure/logger';
import { createAuth } from '../auth/auth';
import { createFixedWindowLimiter } from '../auth/signInLimiter';
import { createTesterAccounts, type TesterAccounts } from '../auth/testerAccounts';
import { ADMIN_BODY_MAX_BYTES, ADMIN_LIMITER_MAX_KEYS, ADMIN_MUTATION_RATE_LIMIT } from './routes';

const ORIGIN = 'http://localhost:5173';
const CLIENT_IP = '203.0.113.7';
const PASSWORD = 'correct-horse-battery';
const ADMIN_EMAIL = 'boss@example.com';
const TESTER_EMAIL = 'actor@example.com';

interface LogCall {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly fields: LogFields | undefined;
}

function createFakeLogger(): { readonly logger: Logger; readonly calls: LogCall[] } {
  const calls: LogCall[] = [];
  const record =
    (level: LogCall['level']) =>
    (event: string, fields?: LogFields): void => {
      calls.push({ level, event, fields });
    };
  return { logger: { info: record('info'), warn: record('warn'), error: record('error') }, calls };
}

describe('Admin_API integration (temporary database)', { timeout: 30_000 }, () => {
  let dir: string;
  let handle: DatabaseHandle;
  let accounts: TesterAccounts;
  let log: ReturnType<typeof createFakeLogger>;
  let request: (path: string, init?: RequestInit & { cookie?: string }) => Promise<Response>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-admin-int-'));
    handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
    runMigrations(handle.db);
    const config = loadConfig({
      NODE_ENV: 'test',
      JOSSCHAT_DATABASE_FILE: join(dir, 'test.db'),
      BETTER_AUTH_SECRET: 'a'.repeat(40),
      JOSSCHAT_ALLOWED_ORIGINS: ORIGIN,
      JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
    });
    const auth = createAuth({ db: handle.db, config, logger: createLogger({ sink: () => undefined }) });
    accounts = createTesterAccounts(auth, handle.db);
    log = createFakeLogger();
    const app = createApp({
      config,
      logger: log.logger,
      db: handle.db,
      auth,
      admin: {
        registry: { testerIds: () => [], isOnline: () => false },
        matchmaker: { queuedTesters: () => [], activeMatches: () => [] },
        limiter: createFixedWindowLimiter({
          ...ADMIN_MUTATION_RATE_LIMIT,
          maxKeys: ADMIN_LIMITER_MAX_KEYS,
          now: Date.now,
        }),
      },
    });
    request = (path, { cookie, ...init } = {}) => {
      const headers = new Headers(init.headers);
      headers.set('origin', ORIGIN);
      headers.set('x-forwarded-for', CLIENT_IP);
      if (cookie !== undefined) headers.set('cookie', cookie);
      const env = { incoming: { socket: { remoteAddress: CLIENT_IP, remotePort: 50000, remoteFamily: 'IPv4' } } };
      return Promise.resolve(app.request(path, { ...init, headers }, env));
    };
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // --- helpers ---

  function sql<T = unknown>(query: string, ...params: unknown[]): T {
    return handle.sqlite.prepare(query).get(...params) as T;
  }
  const countOf = (query: string, ...params: unknown[]): number => sql<{ n: number }>(query, ...params).n;
  const sessionCount = (userId: string): number =>
    countOf('select count(*) as n from session where user_id = ?', userId);

  function addUser(id: string, role: string | null, email = `${id}@example.com`): string {
    handle.sqlite
      .prepare('insert into user (id, name, email, role, banned) values (?, ?, ?, ?, 0)')
      .run(id, 'Name', email, role);
    return email;
  }

  let sessionSeq = 0;
  function addSession(userId: string): void {
    sessionSeq += 1;
    const now = Date.now();
    handle.sqlite
      .prepare(
        'insert into session (id, expires_at, token, created_at, updated_at, user_id) values (?, ?, ?, ?, ?, ?)',
      )
      .run(`s${sessionSeq}`, now + 3_600_000, `token-${sessionSeq}`, now, now, userId);
  }

  async function signIn(email: string): Promise<string> {
    const response = await request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(response.status).toBe(200);
    const pair = (response.headers.get('set-cookie') ?? '').split(';')[0];
    if (pair === undefined || pair === '') throw new Error('no session cookie');
    return pair;
  }

  async function adminSession(): Promise<{ cookie: string; id: string }> {
    const { userId } = await accounts.createAdmin(ADMIN_EMAIL, PASSWORD);
    return { cookie: await signIn(ADMIN_EMAIL), id: userId };
  }

  const json = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const post = (path: string, cookie: string, body?: unknown) =>
    request(path, { ...(body === undefined ? { method: 'POST' } : json(body)), cookie });

  const banState = (id: string) =>
    sql<{ banned: number | null; ban_reason: string | null; ban_expires: number | null }>(
      'select banned, ban_reason, ban_expires from user where id = ?',
      id,
    );

  // --- 4.4: every route ---

  type RouteCase = readonly [name: string, method: 'GET' | 'POST', path: string, body: unknown, successStatus: number];
  const ROUTES: readonly RouteCase[] = [
    ['stats', 'GET', '/api/admin/stats', undefined, 200],
    ['list users', 'GET', '/api/admin/users', undefined, 200],
    ['list reports', 'GET', '/api/admin/reports', undefined, 200],
    ['create user', 'POST', '/api/admin/users', { email: 'new@example.com', password: PASSWORD }, 201],
    ['disable', 'POST', '/api/admin/users/target-1/disable', undefined, 200],
    ['enable', 'POST', '/api/admin/users/target-1/enable', undefined, 200],
    ['revoke sessions', 'POST', '/api/admin/users/target-1/revoke-sessions', undefined, 200],
  ];

  it.each(ROUTES)('%s: 401 without session, 403 Tester, 403 disabled admin, success for admin', async (
    _name,
    method,
    path,
    body,
    successStatus,
  ) => {
    addUser('target-1', 'user');
    const send = (cookie?: string) =>
      request(path, {
        ...(method === 'POST' ? (body === undefined ? { method } : json(body)) : {}),
        ...(cookie === undefined ? {} : { cookie }),
      });

    const anonymous = await send();
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('cache-control')).toBe('no-store');

    await accounts.create(TESTER_EMAIL, PASSWORD);
    const tester = await send(await signIn(TESTER_EMAIL));
    expect(tester.status).toBe(403);
    expect(await tester.json()).toEqual({ error: 'forbidden' });

    // Ban in the database after sign-in so the session is still valid.
    const { userId: disabledId } = await accounts.createAdmin('off@example.com', PASSWORD);
    const disabledCookie = await signIn('off@example.com');
    handle.sqlite.prepare('update user set banned = 1 where id = ?').run(disabledId);
    const disabled = await send(disabledCookie);
    expect(disabled.status).toBe(403);
    expect(await disabled.json()).toEqual({ error: 'forbidden' });

    const { cookie } = await adminSession();
    const ok = await send(cookie);
    expect(ok.status).toBe(successStatus);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    // Rejections changed nothing: the target is still enabled with its data intact.
    expect(countOf("select count(*) as n from user where email = 'new@example.com'")).toBe(
      method === 'POST' && path === '/api/admin/users' ? 1 : 0,
    );
  });

  it('unknown /api/admin path: 401 without session, 404 for an admin', async () => {
    expect((await request('/api/admin/nothing-here')).status).toBe(401);
    expect((await request('/api/admin/nothing-here', { method: 'POST' })).status).toBe(401);
    const { cookie } = await adminSession();
    const get = await request('/api/admin/nothing-here', { cookie });
    expect(get.status).toBe(404);
    expect(await get.json()).toEqual({ error: 'not-found' });
    expect((await post('/api/admin/nothing-here', cookie)).status).toBe(404);
  });

  // --- POST /api/admin/users ---

  describe('POST /api/admin/users', () => {
    it('creates a Tester with role user', async () => {
      const { cookie } = await adminSession();
      const response = await post('/api/admin/users', cookie, { email: 'new@example.com', password: PASSWORD });
      expect(response.status).toBe(201);
      const body = (await response.json()) as { id: string; email: string };
      expect(body.email).toBe('new@example.com');
      expect(sql<{ role: string }>('select role from user where id = ?', body.id).role).toBe('user');
    });

    it('ignores an extra role field', async () => {
      const { cookie } = await adminSession();
      const response = await post('/api/admin/users', cookie, {
        email: 'sneaky@example.com',
        password: PASSWORD,
        role: 'admin',
      });
      expect(response.status).toBe(201);
      const { id } = (await response.json()) as { id: string };
      expect(sql<{ role: string }>('select role from user where id = ?', id).role).toBe('user');
    });

    it.each([
      ['invalid email', 'not-an-email', PASSWORD, 'invalid-email'],
      ['short password', 'a@example.com', 'a'.repeat(11), 'password-too-short'],
      ['long password', 'a@example.com', 'a'.repeat(129), 'password-too-long'],
      ['control characters', 'a@example.com', `${'a'.repeat(12)}\n`, 'password-invalid-characters'],
    ] as const)('%s gives 400 with a fixed code', async (_name, email, password, code) => {
      const { cookie } = await adminSession();
      const response = await post('/api/admin/users', cookie, { email, password });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: code });
      expect(countOf('select count(*) as n from user')).toBe(1);
    });

    it('rejects a missing field and an oversize body with 400 invalid-request', async () => {
      const { cookie } = await adminSession();
      const missing = await post('/api/admin/users', cookie, { email: 'a@example.com' });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toEqual({ error: 'invalid-request' });

      const oversize = await post('/api/admin/users', cookie, {
        email: `${'a'.repeat(ADMIN_BODY_MAX_BYTES)}@example.com`,
        password: PASSWORD,
      });
      expect(oversize.status).toBe(400);
      expect(await oversize.json()).toEqual({ error: 'invalid-request' });
      expect(countOf('select count(*) as n from user')).toBe(1);
    });

    it('answers a duplicate email with 409', async () => {
      const { cookie } = await adminSession();
      const body = { email: 'dup@example.com', password: PASSWORD };
      expect((await post('/api/admin/users', cookie, body)).status).toBe(201);
      const second = await post('/api/admin/users', cookie, body);
      expect(second.status).toBe(409);
      expect(await second.json()).toEqual({ error: 'already-exists' });
    });
  });

  // --- account actions ---

  describe('account actions', () => {
    it('disable, enable and revoke-sessions match testerAccounts called directly', async () => {
      const { cookie } = await adminSession();
      addUser('via-route', 'user');
      const emailB = addUser('via-direct', 'user');
      for (const id of ['via-route', 'via-direct']) {
        addSession(id);
        addSession(id);
      }

      // disable
      const disabled = await post('/api/admin/users/via-route/disable', cookie);
      const directDisable = await accounts.disable(emailB);
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toEqual({ revokedSessions: directDisable.revokedSessions });
      expect(directDisable.revokedSessions).toBe(2);
      expect(banState('via-route')).toEqual(banState('via-direct'));
      expect(banState('via-route').banned).toBe(1);
      expect(sessionCount('via-route')).toBe(sessionCount('via-direct'));
      expect(sessionCount('via-route')).toBe(0);

      // enable
      const enabled = await post('/api/admin/users/via-route/enable', cookie);
      await accounts.enable(emailB);
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toEqual({ ok: true });
      expect(banState('via-route')).toEqual(banState('via-direct'));
      expect(banState('via-route').banned).toBe(0);

      // revoke-sessions
      for (const id of ['via-route', 'via-direct']) {
        addSession(id);
        addSession(id);
        addSession(id);
      }
      const revoked = await post('/api/admin/users/via-route/revoke-sessions', cookie);
      const directRevoke = await accounts.revokeSessions(emailB);
      expect(await revoked.json()).toEqual({ revokedSessions: directRevoke.revokedSessions });
      expect(directRevoke.revokedSessions).toBe(3);
      expect(sessionCount('via-route')).toBe(sessionCount('via-direct'));
      expect(banState('via-route')).toEqual(banState('via-direct'));
      expect(banState('via-route').banned).toBe(0);
    });

    it.each(['disable', 'revoke-sessions'] as const)(
      'a repeated %s still deletes a session created after the first call',
      async (action) => {
        const { cookie } = await adminSession();
        addUser('target-1', 'user');
        addSession('target-1');
        const first = await post(`/api/admin/users/target-1/${action}`, cookie);
        expect(await first.json()).toEqual({ revokedSessions: 1 });
        addSession('target-1');
        const second = await post(`/api/admin/users/target-1/${action}`, cookie);
        expect(second.status).toBe(200);
        expect(await second.json()).toEqual({ revokedSessions: 1 });
        expect(sessionCount('target-1')).toBe(0);
      },
    );

    it('a repeated enable keeps the account enabled', async () => {
      const { cookie } = await adminSession();
      addUser('target-1', 'user');
      await post('/api/admin/users/target-1/disable', cookie);
      expect((await post('/api/admin/users/target-1/enable', cookie)).status).toBe(200);
      expect((await post('/api/admin/users/target-1/enable', cookie)).status).toBe(200);
      expect(banState('target-1').banned).toBe(0);
    });

    const ACTIONS = ['disable', 'enable', 'revoke-sessions'] as const;

    it.each(ACTIONS)('%s: unknown id gives 404 not-found', async (action) => {
      const { cookie } = await adminSession();
      const response = await post(`/api/admin/users/does-not-exist/${action}`, cookie);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not-found' });
    });

    const NON_TESTER_ROLES: readonly (readonly [string, string | null])[] = [
      ['admin', 'admin'],
      ['null', null],
      ['unknown', 'moderator'],
    ];

    for (const action of ACTIONS) {
      it.each(NON_TESTER_ROLES)(`${action}: target with role %s gives 403 forbidden-target and no change`, async (
        _name,
        role,
      ) => {
        const { cookie } = await adminSession();
        addUser('target-1', role);
        addSession('target-1');
        const before = banState('target-1');
        const response = await post(`/api/admin/users/target-1/${action}`, cookie);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'forbidden-target' });
        expect(banState('target-1')).toEqual(before);
        expect(sessionCount('target-1')).toBe(1);
      });
    }
  });

  // --- rate limit ---

  it('answers the 31st mutating request within a minute with 429', async () => {
    const { cookie } = await adminSession();
    addUser('target-1', 'user');
    for (let i = 0; i < 30; i += 1) {
      expect((await post('/api/admin/users/target-1/enable', cookie)).status).toBe(200);
    }
    const limited = await post('/api/admin/users/target-1/enable', cookie);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate-limited' });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    // Reads are not limited.
    expect((await request('/api/admin/stats', { cookie })).status).toBe(200);
  });

  // --- logging ---

  it('logs one admin.action with the action code and two ids and nothing from the request', async () => {
    const { cookie, id: adminId } = await adminSession();
    const targetEmail = addUser('target-1', 'user', 'victim@example.com');
    addUser('reporter-1', 'user', 'reporter@example.com');
    const reason = 'secret-report-reason';
    handle.sqlite
      .prepare('insert into report (id, reporter_id, reported_id, match_id, reason, created_at) values (?,?,?,?,?,?)')
      .run('r1', 'reporter-1', 'target-1', 'match-1', reason, Date.now());

    const disable = await post('/api/admin/users/target-1/disable', cookie);
    expect(disable.status).toBe(200);
    expect(log.calls).toEqual([
      { level: 'info', event: 'admin.action', fields: { testerId: adminId, targetId: 'target-1', code: 'disable' } },
    ]);

    // Failed requests and reads log nothing.
    expect((await post('/api/admin/users/missing/disable', cookie)).status).toBe(404);
    expect((await request('/api/admin/reports', { cookie })).status).toBe(200);
    expect((await post('/api/admin/users', cookie, { email: 'bad', password: PASSWORD })).status).toBe(400);
    expect(log.calls).toHaveLength(1);

    const newEmail = 'created@example.com';
    const created = await post('/api/admin/users', cookie, { email: newEmail, password: PASSWORD });
    expect(created.status).toBe(201);
    const { id: createdId } = (await created.json()) as { id: string };
    expect(log.calls).toHaveLength(2);
    expect(log.calls[1]).toEqual({
      level: 'info',
      event: 'admin.action',
      fields: { testerId: adminId, targetId: createdId, code: 'create' },
    });

    const logged = JSON.stringify(log.calls);
    for (const secret of [targetEmail, newEmail, ADMIN_EMAIL, PASSWORD, reason, 'reporter@example.com']) {
      expect(logged).not.toContain(secret);
    }
  });
});
