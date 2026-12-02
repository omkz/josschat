/**
 * Integration tests for the `role` field of `GET /api/me` (R8.2) and for the
 * unchanged 404 on every spelling of `/api/auth/admin/*` for no session, a
 * Tester session and an Administrator session (R1.7, R10.5).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUsersTestContext, TEST_ORIGIN, TEST_PASSWORD, type UsersTestContext } from './testSupport';

const TESTER_EMAIL = 'tester@example.com';
const ADMIN_EMAIL = 'admin@example.com';

describe('/api/me role and /api/auth/admin/* block', () => {
  let ctx: UsersTestContext;
  let testerId: string;
  let adminId: string;
  const cookies: Record<'none' | 'tester' | 'admin', string> = { none: '', tester: '', admin: '' };

  beforeAll(async () => {
    ctx = createUsersTestContext();
    testerId = (await ctx.testers.create(TESTER_EMAIL, TEST_PASSWORD)).userId;
    adminId = (await ctx.testers.createAdmin(ADMIN_EMAIL, TEST_PASSWORD)).userId;
    cookies.tester = await ctx.signIn(TESTER_EMAIL);
    cookies.admin = await ctx.signIn(ADMIN_EMAIL);
  });
  afterAll(() => ctx.dispose());

  describe('GET /api/me', () => {
    it.each([
      ['user', 'tester', TESTER_EMAIL],
      ['admin', 'admin', ADMIN_EMAIL],
    ] as const)('returns role %s for the %s session', async (role, who, email) => {
      const response = await ctx.app.request('/api/me', { headers: { cookie: cookies[who] } });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { user: { id: string; email: string; role: string } };
      expect(body.user).toEqual({ id: who === 'admin' ? adminId : testerId, email, role });
    });
  });

  const spellings = [
    '/api/auth/admin',
    '/api/auth/admin/',
    '/api/auth/admin/list-users',
    '/api/auth/admin/list-users/',
    '/api/auth/admin/create-user',
    '/api/auth/admin/set-role',
    '/api/auth/admin/ban-user',
    '/api/auth/admin/impersonate-user',
    '/api/auth/ADMIN/list-users',
    '/api/auth/Admin/Set-Role',
    '/api/auth/%61dmin/list-users',
    '/api/auth/%41DMIN/list-users',
    '/api/auth/admin%2Flist-users',
    '/api/auth/admin/%6Cist-users',
    '/api/auth//admin/list-users',
    '/api/auth/admin//list-users',
    '/api/auth/%E0%A4%A',
  ];
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
  const sessions = ['none', 'tester', 'admin'] as const;

  const cases = spellings.flatMap((path) =>
    methods.flatMap((method) => sessions.map((session) => [path, method, session] as const)),
  );

  it.each(cases)('answers %s %s with 404 (session: %s)', async (path, method, session) => {
    const headers: Record<string, string> = { origin: TEST_ORIGIN };
    if (session !== 'none') headers['cookie'] = cookies[session];
    const init: RequestInit = { method, headers };
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify({ userId: testerId, role: 'admin' });
    }
    const response = await ctx.app.request(path, init);
    expect(response.status).toBe(404);
  });

  it('leaves the roles unchanged after the attempts', () => {
    const roleOf = (id: string) => ctx.handle.sqlite.prepare('select role, banned from user where id = ?').get(id);
    expect(roleOf(testerId)).toMatchObject({ role: 'user' });
    expect(roleOf(adminId)).toMatchObject({ role: 'admin' });
  });
});
