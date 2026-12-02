/**
 * Entry decision for `/` and `/login` (R3.13, M2.5 R1). MOCK: `getMe` is a
 * labelled test fake returning canned results; no API_Server runs here.
 */
import { describe, expect, it, vi } from 'vitest';
import { resolveAuthEntry } from './entry';
import type { Me, MeResult } from './features/auth/authClient';

const ME: Me = { user: { id: 'u1', email: 'tester@example.com', role: 'user' }, attestation: { current: true, termsVersion: 1 } };

/** MOCK auth client: only `getMe`, answering with a fixed result. */
const mockAuth = (result: MeResult) => ({ getMe: async () => result });

describe('resolveAuthEntry on /', () => {
  it('shows Home in Tester_Mode to a signed-in Tester', async () => {
    expect(await resolveAuthEntry('home', mockAuth({ kind: 'ok', me: ME }))).toEqual({
      view: 'home',
      mode: 'tester',
      me: ME,
    });
  });

  it('shows Home in Guest_Mode without a session', async () => {
    expect(await resolveAuthEntry('home', mockAuth({ kind: 'unauthenticated' }))).toEqual({
      view: 'home',
      mode: 'guest',
    });
  });

  it.each<MeResult>([{ kind: 'network-error' }, { kind: 'unexpected-response', status: 502 }])(
    'shows Guest_Mode with the session-unavailable notice for %o',
    async (result) => {
      expect(await resolveAuthEntry('home', mockAuth(result))).toEqual({
        view: 'home',
        mode: 'guest',
        notice: 'session-unavailable',
      });
    },
  );
});

describe('resolveAuthEntry on /login', () => {
  it('sends a signed-in Tester to / in place', async () => {
    expect(await resolveAuthEntry('login', mockAuth({ kind: 'ok', me: ME }))).toEqual({
      view: 'home',
      mode: 'tester',
      me: ME,
      replacePath: '/',
    });
  });

  it.each<MeResult>([
    { kind: 'unauthenticated' },
    { kind: 'network-error' },
    { kind: 'unexpected-response', status: 500 },
  ])('shows the login form for %o', async (result) => {
    expect(await resolveAuthEntry('login', mockAuth(result))).toEqual({ view: 'login' });
  });
});

const ADMIN: Me = { ...ME, user: { id: 'a1', email: 'admin@example.com', role: 'admin' } };

describe('resolveAuthEntry for Administrators', () => {
  it.each(['home', 'login'] as const)('replaces the address with /admin from %s', async (view) => {
    expect(await resolveAuthEntry(view, mockAuth({ kind: 'ok', me: ADMIN }))).toEqual({
      view: 'admin',
      me: ADMIN,
      replacePath: '/admin',
    });
  });

  it('mounts the dashboard at /admin', async () => {
    expect(await resolveAuthEntry('admin', mockAuth({ kind: 'ok', me: ADMIN }))).toEqual({ view: 'admin', me: ADMIN });
  });

  it('shows Not authorized to a Tester at /admin', async () => {
    expect(await resolveAuthEntry('admin', mockAuth({ kind: 'ok', me: ME }))).toEqual({ view: 'not-authorized', me: ME });
  });

  it.each([
    ['home', ME],
    ['login', ME],
    ['admin', ME],
    ['admin', ADMIN],
  ] as const)('makes no Admin_API call while deciding the entry for %s (%o)', async (view, me) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      await resolveAuthEntry(view, mockAuth({ kind: 'ok', me }));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each<MeResult>([{ kind: 'unauthenticated' }, { kind: 'network-error' }])(
    'shows Login at /admin for %o',
    async (result) => {
      expect(await resolveAuthEntry('admin', mockAuth(result))).toEqual({ view: 'login' });
    },
  );
});
