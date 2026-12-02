/**
 * Auth integration tests (task 4.4): the in-process Hono app with Better Auth
 * and a temporary migrated SQLite database, plus one spawned run of the
 * Operator_Script. Path canonicalization, sign-up rejection, admin 404 without
 * a session and the anonymous sign-in limit are covered in `routes.test.ts`;
 * tester account operations in `testerAccounts.test.ts`.
 *
 * Requirements: 3.1, 3.2, 3.4, 3.7, 3.8, 3.9, 3.14, 15.5, 17.4.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { loadConfig, type ApiConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createLogger } from '../../infrastructure/logger';
import { createAuth, TESTER_ROLE } from './auth';
import { INVALID_CREDENTIALS_BODY, INVALID_CREDENTIALS_STATUS } from './routes';
import { createTesterAccounts, type TesterAccounts } from './testerAccounts';

const DEV_ORIGIN = 'http://localhost:5173';
const EMAIL = 'tester@example.com';
const PASSWORD = 'correct-horse-battery';
const CLIENT_IP = '203.0.113.7';
const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

type Mode = ApiConfig['mode'];

function baseEnv(dir: string, mode: Mode): Record<string, string> {
  return {
    NODE_ENV: mode,
    JOSSCHAT_DATABASE_FILE: join(dir, 'test.db'),
    BETTER_AUTH_SECRET: 'a'.repeat(40),
    JOSSCHAT_ALLOWED_ORIGINS: mode === 'production' ? 'https://josschat.example' : DEV_ORIGIN,
    JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
  };
}

interface Harness {
  readonly handle: DatabaseHandle;
  readonly testers: TesterAccounts;
  readonly origin: string;
  /** Request through the app as if from `ip` over a Node server connection. */
  request(path: string, init?: RequestInit, ip?: string): Promise<Response>;
  signIn(body: unknown, ip?: string): Promise<Response>;
}

function createHarness(dir: string, mode: Mode = 'test'): Harness {
  const handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
  runMigrations(handle.db);
  const config = loadConfig(baseEnv(dir, mode));
  const logger = createLogger({ sink: () => undefined });
  const auth = createAuth({ db: handle.db, config, logger });
  const app = createApp({ config, logger, db: handle.db, auth });
  const origin = config.allowedOrigins[0] ?? DEV_ORIGIN;
  const request: Harness['request'] = (path, init = {}, ip = CLIENT_IP) => {
    const headers = new Headers(init.headers);
    headers.set('origin', origin);
    // Lets Better Auth see a client IP, so the null IP column proves the hook works.
    headers.set('x-forwarded-for', ip);
    const env = { incoming: { socket: { remoteAddress: ip, remotePort: 50000, remoteFamily: 'IPv4' } } };
    return Promise.resolve(app.request(path, { ...init, headers }, env));
  };
  return {
    handle,
    testers: createTesterAccounts(auth, handle.db),
    origin,
    request,
    signIn: (body, ip) =>
      request(
        '/api/auth/sign-in/email',
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        ip,
      ),
  };
}

function sessionCookie(response: Response): string {
  const setCookie = response.headers.get('set-cookie');
  if (setCookie === null) throw new Error('no Set-Cookie header');
  const pair = setCookie.split(';')[0];
  if (pair === undefined) throw new Error('malformed Set-Cookie header');
  return pair;
}

async function expectInvalidCredentials(response: Response): Promise<void> {
  expect(response.status).toBe(INVALID_CREDENTIALS_STATUS);
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(await response.json()).toEqual(INVALID_CREDENTIALS_BODY);
}

// Real password hashing on every sign-in attempt exceeds the 5 s default under suite load.
describe('auth integration (temporary database)', { timeout: 20_000 }, () => {
  let dir: string;
  let h: Harness;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-auth-int-'));
    h = createHarness(dir);
  });

  afterEach(() => {
    h.handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const count = (sql: string) => (h.handle.sqlite.prepare(sql).get() as { n: number }).n;

  it('signs in an admin created by createAdmin over HTTP and /api/me reports role admin', async () => {
    const { userId } = await h.testers.createAdmin(EMAIL, PASSWORD);
    const response = await h.signIn({ email: EMAIL, password: PASSWORD });
    expect(response.status).toBe(200);
    const me = await h.request('/api/me', { headers: { cookie: sessionCookie(response) } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ user: { id: userId, email: EMAIL, role: 'admin' } });
  });

  it('signs a tester in with an HTTP-only, SameSite=Lax, Secure session cookie (R3.2, R3.9)', async () => {
    const { userId } = await h.testers.create(EMAIL, PASSWORD);
    const response = await h.signIn({ email: EMAIL, password: PASSWORD });
    expect(response.status).toBe(200);
    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^__Secure-better-auth\.session_token=/);
    expect(setCookie).toMatch(/;\s*HttpOnly/i);
    expect(setCookie).toMatch(/;\s*SameSite=Lax/i);
    expect(setCookie).toMatch(/;\s*Secure/i);
    const me = await h.request('/api/me', { headers: { cookie: sessionCookie(response) } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ user: { id: userId } });
  });

  it('gives a wrong password, an unknown email and a disabled account the same response (R3.7)', async () => {
    await h.testers.create(EMAIL, PASSWORD);
    await expectInvalidCredentials(await h.signIn({ email: EMAIL, password: 'wrong-password-value' }));
    await expectInvalidCredentials(await h.signIn({ email: 'nobody@example.com', password: PASSWORD }));
    await h.testers.disable(EMAIL);
    // Correct password of a disabled account: Better Auth says 403 BANNED_USER, the client must not see it.
    await expectInvalidCredentials(await h.signIn({ email: EMAIL, password: PASSWORD }));
    await expectInvalidCredentials(await h.signIn({ email: EMAIL, password: 'wrong-password-value' }));
    expect(count('select count(*) as n from session')).toBe(0);
  });

  it('answers the sixth attempt per IP and email with 429, even with the right password (R3.8)', async () => {
    await h.testers.create(EMAIL, PASSWORD);
    for (let i = 0; i < 5; i += 1) {
      expect((await h.signIn({ email: EMAIL, password: 'wrong-password-value' })).status).toBe(401);
    }
    const limited = await h.signIn({ email: EMAIL, password: PASSWORD });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'too-many-attempts' });
    expect(count('select count(*) as n from session')).toBe(0);
    // Another client IP has its own budget for the same email.
    expect((await h.signIn({ email: EMAIL, password: PASSWORD }, '198.51.100.9')).status).toBe(200);
  });

  it('stores no IP address and keeps no rate-limit table (R15.5)', async () => {
    await h.testers.create(EMAIL, PASSWORD);
    const first = await h.signIn({ email: EMAIL, password: PASSWORD });
    expect(first.status).toBe(200);
    expect((await h.signIn({ email: EMAIL, password: PASSWORD }, '198.51.100.9')).status).toBe(200);
    // A session lookup may refresh the session row; it still must not store an IP.
    await h.request('/api/auth/get-session', { headers: { cookie: sessionCookie(first) } });
    const rows = h.handle.sqlite.prepare('select ip_address as ip from session').all();
    expect(rows).toEqual([{ ip: null }, { ip: null }]);
    const tables = h.handle.sqlite
      .prepare("select name from sqlite_master where type = 'table' and name like '%rate%'")
      .all();
    expect(tables).toEqual([]);
  });

  it('answers admin paths with 404 for a signed-in tester and changes nothing (R3.14)', async () => {
    const { userId } = await h.testers.create(EMAIL, PASSWORD);
    await h.testers.create('other@example.com', `${PASSWORD}-2`);
    const cookie = sessionCookie(await h.signIn({ email: EMAIL, password: PASSWORD }));
    const json = { 'content-type': 'application/json', cookie };
    const attempts = [
      h.request('/api/auth/admin/list-users', { headers: { cookie } }),
      h.request('/api/auth/admin/set-role', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ userId, role: 'admin' }),
      }),
      h.request('/api/auth/admin/ban-user', { method: 'POST', headers: json, body: JSON.stringify({ userId }) }),
    ];
    for (const response of await Promise.all(attempts)) expect(response.status).toBe(404);
    expect(h.handle.sqlite.prepare('select role, banned from user order by email').all()).toEqual([
      { role: TESTER_ROLE, banned: 0 },
      { role: TESTER_ROLE, banned: 0 },
    ]);
  });
});

describe('session cookie Secure attribute by mode (R3.9)', () => {
  it.each([
    ['development', false],
    ['production', true],
  ] as const)('%s: Secure=%s', async (mode, secure) => {
    const dir = mkdtempSync(join(tmpdir(), 'josschat-auth-cookie-'));
    const h = createHarness(dir, mode);
    try {
      await h.testers.create(EMAIL, PASSWORD);
      const response = await h.signIn({ email: EMAIL, password: PASSWORD });
      expect(response.status).toBe(200);
      const setCookie = response.headers.get('set-cookie') ?? '';
      expect(setCookie).toMatch(/;\s*HttpOnly/i);
      expect(setCookie).toMatch(/;\s*SameSite=Lax/i);
      expect(/;\s*Secure/i.test(setCookie)).toBe(secure);
    } finally {
      h.handle.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Operator_Script process (R3.4, R3.14)', () => {
  let dir: string;
  let handle: DatabaseHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-testers-cli-'));
    handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
    runMigrations(handle.db);
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const runScript = (args: string[], stdin: string) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'scripts/testers.ts', ...args], {
      cwd: API_ROOT,
      input: stdin,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] ?? '', ...baseEnv(dir, 'test') },
      timeout: 30_000,
    });

  it('creates a role "user" account from a piped password without printing it', () => {
    const result = runScript(['create', EMAIL], `${PASSWORD}\n`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`role "${TESTER_ROLE}"`);
    expect(`${result.stdout}${result.stderr}`).not.toContain(PASSWORD);
    expect(handle.sqlite.prepare('select email, role from user').all()).toEqual([
      { email: EMAIL, role: TESTER_ROLE },
    ]);
  }, 30_000);

  it('rejects a short piped password and creates no account', () => {
    const short = 'only-11-chr';
    const result = runScript(['create', EMAIL], `${short}\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('at least 12 characters');
    expect(`${result.stdout}${result.stderr}`).not.toContain(short);
    expect(handle.sqlite.prepare('select count(*) as n from user').get()).toEqual({ n: 0 });
  }, 30_000);
});
