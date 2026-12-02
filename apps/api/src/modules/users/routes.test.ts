/**
 * HTTP tests for `POST /api/attestation` and `GET /api/me` through `createApp`
 * with a real signed-in Better Auth session (R4.3, R4.4, R4.5, R5.3).
 */
import { ATTESTATION_TERMS_VERSION } from '@josschat/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createUsersTestContext, TEST_ORIGIN, TEST_PASSWORD, type UsersTestContext } from './testSupport';

const EMAIL = 'tester@example.com';

describe('users routes', () => {
  let ctx: UsersTestContext;
  let userId: string;

  beforeEach(async () => {
    ctx = createUsersTestContext();
    userId = (await ctx.testers.create(EMAIL, TEST_PASSWORD)).userId;
  });
  afterEach(() => ctx.dispose());

  const attest = (headers: Record<string, string>) =>
    ctx.app.request('/api/attestation', { method: 'POST', headers });
  const me = (cookie: string) => ctx.app.request('/api/me', { headers: { cookie } });
  const attestationRows = () =>
    ctx.handle.sqlite.prepare('select terms_version as termsVersion from attestation where user_id = ?').all(userId);

  it('stores the attestation for a signed-in tester and reports it in /api/me', async () => {
    const cookie = await ctx.signIn(EMAIL);

    const before = await me(cookie);
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual({
      user: { id: userId, email: EMAIL, role: 'user' },
      attestation: { current: false, termsVersion: ATTESTATION_TERMS_VERSION },
    });

    const response = await attest({ cookie, origin: TEST_ORIGIN });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      attestation: { current: true, termsVersion: ATTESTATION_TERMS_VERSION },
    });
    expect(attestationRows()).toEqual([{ termsVersion: ATTESTATION_TERMS_VERSION }]);

    const after = await me(cookie);
    expect(await after.json()).toMatchObject({
      attestation: { current: true, termsVersion: ATTESTATION_TERMS_VERSION },
    });
  });

  it('upserts a repeated confirmation into one row', async () => {
    const cookie = await ctx.signIn(EMAIL);
    expect((await attest({ cookie, origin: TEST_ORIGIN })).status).toBe(200);
    expect((await attest({ cookie, origin: TEST_ORIGIN })).status).toBe(200);
    expect(attestationRows()).toHaveLength(1);
  });

  it('returns 401 without a session', async () => {
    const response = await attest({ origin: TEST_ORIGIN });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });

  it.each([
    ['missing', undefined],
    ['foreign', 'https://evil.example'],
    ['opaque', 'null'],
  ])('returns 403 with a %s Origin and stores nothing', async (_label, origin) => {
    const cookie = await ctx.signIn(EMAIL);
    const response = await attest(origin === undefined ? { cookie } : { cookie, origin });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden-origin' });
    expect(attestationRows()).toHaveLength(0);
  });

  it('returns 401 once the session has expired', async () => {
    const cookie = await ctx.signIn(EMAIL);
    ctx.handle.sqlite.prepare('update session set expires_at = ? where user_id = ?').run(Date.now() - 1000, userId);
    expect((await attest({ cookie, origin: TEST_ORIGIN })).status).toBe(401);
    expect((await me(cookie)).status).toBe(401);
    expect(attestationRows()).toHaveLength(0);
  });

  it('returns 401 after the operator disables the account (sessions revoked)', async () => {
    const cookie = await ctx.signIn(EMAIL);
    await ctx.testers.disable(EMAIL);
    expect((await attest({ cookie, origin: TEST_ORIGIN })).status).toBe(401);
    expect(attestationRows()).toHaveLength(0);
  });

  it('rejects a disabled account that still holds a session with 403 not-eligible', async () => {
    const cookie = await ctx.signIn(EMAIL);
    // Ban without revoking sessions, e.g. a ban landing between two requests.
    ctx.handle.sqlite.prepare('update user set banned = 1, ban_expires = null where id = ?').run(userId);
    const response = await attest({ cookie, origin: TEST_ORIGIN });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'not-eligible' });
    expect(attestationRows()).toHaveLength(0);
  });

  it('accepts the attestation once a ban has expired', async () => {
    const cookie = await ctx.signIn(EMAIL);
    ctx.handle.sqlite.prepare('update user set banned = 1, ban_expires = ? where id = ?').run(Date.now() - 1000, userId);
    expect((await attest({ cookie, origin: TEST_ORIGIN })).status).toBe(200);
    expect(attestationRows()).toHaveLength(1);
  });
});
