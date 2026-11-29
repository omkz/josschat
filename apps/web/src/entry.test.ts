/**
 * Entry decision for `/login` and `/chat` (R3.13). MOCK: `getMe` is a
 * labelled test fake returning canned results; no API_Server runs here.
 */
import { describe, expect, it } from 'vitest';
import { resolveAuthEntry } from './entry';
import type { Me, MeResult } from './features/auth/authClient';

const ME: Me = { user: { id: 'u1', email: 'tester@example.com' }, attestation: { current: true, termsVersion: 1 } };

/** MOCK auth client: only `getMe`, answering with a fixed result. */
const mockAuth = (result: MeResult) => ({ getMe: async () => result });

describe('resolveAuthEntry on /chat', () => {
  it('shows the chat view to a signed-in Tester', async () => {
    expect(await resolveAuthEntry('chat', mockAuth({ kind: 'ok', me: ME }))).toEqual({ view: 'chat', me: ME });
  });

  it('sends a guest to /login', async () => {
    expect(await resolveAuthEntry('chat', mockAuth({ kind: 'unauthenticated' }))).toEqual({
      view: 'login',
      replacePath: '/login',
    });
  });

  it.each<MeResult>([{ kind: 'network-error' }, { kind: 'unexpected-response', status: 502 }])(
    'shows the unavailable state for %o',
    async (result) => {
      expect(await resolveAuthEntry('chat', mockAuth(result))).toEqual({ view: 'auth-unavailable' });
    },
  );
});

describe('resolveAuthEntry on /login', () => {
  it('sends a signed-in Tester to /chat', async () => {
    expect(await resolveAuthEntry('login', mockAuth({ kind: 'ok', me: ME }))).toEqual({
      view: 'chat',
      me: ME,
      replacePath: '/chat',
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
