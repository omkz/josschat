// @vitest-environment jsdom
/** Attestation gate and its ordering in the Chat view (R4.1 to R4.3). */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttestationResult, AuthClient, Me } from '../auth/authClient';
import AttestationGate from './AttestationGate.svelte';
import Chat from './Chat.svelte';
import { mockLobby } from './lobby.fixture';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

function meWith(current: boolean): Me {
  return { user: { id: 'u1', email: 'tester@example.com' }, attestation: { current, termsVersion: 1 } };
}

/** An auth client whose confirmation resolves only when the test says so. */
function deferredAuth(): { auth: Pick<AuthClient, 'confirmAttestation'>; resolve: (r: AttestationResult) => void; calls: () => number } {
  let resolvers: ((r: AttestationResult) => void)[] = [];
  return {
    auth: {
      confirmAttestation: () => new Promise<AttestationResult>((r) => resolvers.push(r)),
    },
    resolve: (result) => {
      const pending = resolvers;
      resolvers = [];
      for (const r of pending) r(result);
    },
    calls: () => resolvers.length,
  };
}

const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
};

const button = (): HTMLButtonElement => {
  const el = document.querySelector('button');
  if (!el) throw new Error('missing button');
  return el;
};

describe('AttestationGate', () => {
  it('states adults-only terms and that confirming is not age verification', async () => {
    const { auth } = deferredAuth();
    mounted = mount(AttestationGate, { target: document.body, props: { auth, termsVersion: 1, onconfirmed: () => {} } });
    flushSync();
    expect(document.querySelector('#attestation-heading')?.textContent).toBe('Adults only');
    const text = (document.body.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('adults only');
    expect(text).toContain('self-declaration');
    expect(text).toContain('not age verification');
    // The focus attachment runs in a mount effect; wait for it instead of counting ticks.
    await vi.waitFor(() => expect(document.activeElement).toBe(document.querySelector('#attestation-heading')));
  });

  it('disables the control while pending and reports a stored attestation', async () => {
    const { auth, resolve, calls } = deferredAuth();
    const onconfirmed = vi.fn();
    mounted = mount(AttestationGate, { target: document.body, props: { auth, termsVersion: 1, onconfirmed } });
    button().click();
    flushSync();
    expect(button().disabled).toBe(true);
    button().click();
    expect(calls()).toBe(1);
    resolve({ kind: 'ok', attestation: { current: true, termsVersion: 1 } });
    await settle();
    expect(onconfirmed).toHaveBeenCalledWith({ current: true, termsVersion: 1 });
  });

  it('offers a retry after a network error', async () => {
    const { auth, resolve } = deferredAuth();
    const onconfirmed = vi.fn();
    mounted = mount(AttestationGate, { target: document.body, props: { auth, termsVersion: 1, onconfirmed } });
    button().click();
    resolve({ kind: 'network-error' });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('try again');
    expect(button().disabled).toBe(false);
    expect(button().textContent?.trim()).toBe('Try again');
    expect(onconfirmed).not.toHaveBeenCalled();
  });

  it('shows a not-eligible message and keeps the control disabled', async () => {
    const { auth, resolve } = deferredAuth();
    mounted = mount(AttestationGate, { target: document.body, props: { auth, termsVersion: 1, onconfirmed: () => {} } });
    button().click();
    resolve({ kind: 'not-eligible' });
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('cannot use random chat');
    expect(button().disabled).toBe(true);
  });

  it('hands an expired session to the unauthenticated handler', async () => {
    const { auth, resolve } = deferredAuth();
    const onunauthenticated = vi.fn();
    const onconfirmed = vi.fn();
    mounted = mount(AttestationGate, {
      target: document.body,
      props: { auth, termsVersion: 1, onconfirmed, onunauthenticated },
    });
    button().click();
    resolve({ kind: 'unauthenticated' });
    await settle();
    expect(onunauthenticated).toHaveBeenCalledOnce();
    expect(onconfirmed).not.toHaveBeenCalled();
  });
});

describe('Chat view attestation ordering', () => {
  it('renders only the gate, and no lobby content, without a current attestation', async () => {
    const { auth, resolve } = deferredAuth();
    mounted = mount(Chat, {
      target: document.body,
      props: { me: meWith(false), auth: { ...auth, signOut: vi.fn() }, createLobby: mockLobby().factory },
    });
    expect(document.querySelector('h1')?.textContent).toBe('Adults only');
    expect(document.body.textContent).not.toContain('Lobby');
    expect(document.querySelectorAll('button')).toHaveLength(1);

    button().click();
    resolve({ kind: 'ok', attestation: { current: true, termsVersion: 1 } });
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Lobby'));
    const heading = document.querySelector('h1');
    expect(document.body.textContent).not.toContain('Adults only');
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it('skips the gate when the attestation is current', () => {
    const { auth, calls } = deferredAuth();
    mounted = mount(Chat, {
      target: document.body,
      props: { me: meWith(true), auth: { ...auth, signOut: vi.fn() }, createLobby: mockLobby().factory },
    });
    expect(document.querySelector('h1')?.textContent).toBe('Lobby');
    expect(document.body.textContent).not.toContain('Adults only');
    expect(calls()).toBe(0);
  });
});
