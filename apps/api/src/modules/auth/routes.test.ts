/**
 * Sanity checks for the auth wiring (task 4.1). Full auth integration tests
 * (sign-in, cookies, session IP column, rate limits) live in task 4.4.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createLogger } from '../../infrastructure/logger';
import { createAuth } from './auth';
import { isAdminAuthPath, isSignInEmailPath } from './routes';

const ORIGIN = 'http://localhost:5173';

describe('isAdminAuthPath', () => {
  it.each([
    '/api/auth/admin',
    '/api/auth/admin/',
    '/api/auth/admin/create-user',
    '/api/auth//admin/list-users',
    '/api/auth/%61dmin/ban-user',
    '/api/auth/ADMIN/set-role',
    '/api/auth/%E0%A4%A',
  ])('blocks %s', (path) => {
    expect(isAdminAuthPath(path)).toBe(true);
  });

  it.each(['/api/auth/sign-in/email', '/api/auth/get-session', '/api/auth/administrator'])(
    'allows %s',
    (path) => {
      expect(isAdminAuthPath(path)).toBe(false);
    },
  );
});

describe('isSignInEmailPath', () => {
  it.each(['/api/auth/sign-in/email', '/api/auth/sign-in/email/', '/api/auth//Sign-In/%65mail'])(
    'matches %s',
    (path) => {
      expect(isSignInEmailPath(path)).toBe(true);
    },
  );

  it.each(['/api/auth/sign-in/social', '/api/auth/sign-in/email/x', '/api/auth/%E0%A4%A'])(
    'does not match %s',
    (path) => {
      expect(isSignInEmailPath(path)).toBe(false);
    },
  );
});

describe('auth routes', () => {
  let dir: string;
  let handle: DatabaseHandle;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-auth-'));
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
    app = createApp({ config, logger, db: handle.db, auth: createAuth({ db: handle.db, config, logger }) });
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const postJson = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify(body),
    });

  it('rejects public sign-up and creates no account', async () => {
    const response = await postJson('/api/auth/sign-up/email', {
      email: 'new@example.com',
      password: 'long-enough-password',
      name: 'New',
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(handle.sqlite.prepare('select count(*) as n from user').get()).toEqual({ n: 0 });
  });

  it.each(['GET', 'POST', 'PUT', 'DELETE'])('answers %s on admin paths with 404', async (method) => {
    const response = await app.request('/api/auth/admin/list-users', {
      method,
      headers: { origin: ORIGIN },
    });
    expect(response.status).toBe(404);
  });

  it('serves the Better Auth handler', async () => {
    const response = await app.request('/api/auth/get-session');
    expect(response.status).toBe(200);
  });

  it('limits sign-in to 5 attempts per minute per IP and email', async () => {
    const attempt = (email: string) =>
      postJson('/api/auth/sign-in/email', { email, password: 'wrong-password-value' });
    for (let i = 0; i < 5; i += 1) {
      // Better Auth received the intact body: unknown account, not a parse error.
      expect((await attempt('tester@example.com')).status).toBe(401);
    }
    const limited = await attempt(' Tester@Example.com ');
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'too-many-attempts' });
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await attempt('other@example.com')).status).toBe(401);
  });

  it('returns 401 from /api/me without a session', async () => {
    const response = await app.request('/api/me');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });
});
