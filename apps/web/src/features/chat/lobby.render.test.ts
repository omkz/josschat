// @vitest-environment jsdom
/** Lobby_Chat_View control visibility and disabled states (R13.1, R13.3, R9.8, R12.3) with a mock controller. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '../auth/authClient';
import Chat from './Chat.svelte';
import { mockLobby, NO_CONTROLS, uiState } from './lobby.fixture';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

const me: Me = { user: { id: 'u1', email: 'tester@example.com' }, attestation: { current: true, termsVersion: 1 } };

function buttonNamed(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error(`missing button "${name}"`);
  return found;
}

function setup() {
  const lobby = mockLobby(uiState({ controls: { ...NO_CONTROLS, start: true, privacy: true } }));
  const auth = { confirmAttestation: vi.fn(), signOut: vi.fn(async () => ({ kind: 'ok' as const })) };
  const navigate = vi.fn();
  mounted = mount(Chat, { target: document.body, props: { me, auth, createLobby: lobby.factory, navigate } });
  flushSync();
  return { lobby, auth, navigate };
}

describe('Lobby_Chat_View controls', () => {
  it('connects on mount and disables controls per the controller snapshot', () => {
    const { lobby } = setup();
    expect(lobby.controller.connect).toHaveBeenCalledOnce();
    expect(lobby.playground.connect).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-testid="chat-state"]')?.textContent).toBe('Ready');
    expect(buttonNamed('Start').getAttribute('aria-disabled')).toBe('false');
    expect(buttonNamed('Next').getAttribute('aria-disabled')).toBe('true');
    expect(buttonNamed('Stop').getAttribute('aria-disabled')).toBe('true');
    expect(buttonNamed('Privacy mode: off').getAttribute('aria-disabled')).toBe('false');
    expect(document.body.textContent).not.toContain('Reconnect here');

    // Disabled controls ignore activation.
    buttonNamed('Next').click();
    expect(lobby.controller.next).not.toHaveBeenCalled();
    buttonNamed('Start').click();
    expect(lobby.playground.startCamera).toHaveBeenCalledOnce();
    expect(lobby.controller.start).toHaveBeenCalledOnce();
  });

  it('follows a connected state, offers report reasons with labels and shows reconnect when replaced', () => {
    const { lobby } = setup();
    lobby.controller.publish(
      uiState({
        kind: 'connected',
        label: 'Connected',
        inMatch: true,
        controls: { ...NO_CONTROLS, next: true, stop: true, mute: true, camera: true, report: true, block: true },
      }),
    );
    flushSync();
    expect(buttonNamed('Start').getAttribute('aria-disabled')).toBe('true');
    expect(buttonNamed('Next').getAttribute('aria-disabled')).toBe('false');
    expect(buttonNamed('Privacy mode: off').getAttribute('aria-disabled')).toBe('true');

    buttonNamed('Report partner').click();
    flushSync();
    expect(document.body.textContent).toContain('Harassment or bullying');
    const harassment = document.querySelector<HTMLInputElement>('input[value="harassment"]');
    harassment?.click();
    flushSync();
    buttonNamed('Send report').click();
    expect(lobby.controller.report).toHaveBeenCalledWith('harassment');

    lobby.controller.publish(uiState({ kind: 'replaced', label: 'Open in another tab', controls: { ...NO_CONTROLS, reconnect: true } }));
    flushSync();
    buttonNamed('Reconnect here').click();
    expect(lobby.controller.reconnect).toHaveBeenCalledOnce();
  });

  it('disposes the controller before the session on sign-out and opens the Login_View', async () => {
    const { lobby, auth, navigate } = setup();
    buttonNamed('Sign out').click();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/login'));
    expect(auth.signOut).toHaveBeenCalledOnce();
    expect(lobby.controller.dispose).toHaveBeenCalledOnce();
    expect(lobby.playground.dispose).toHaveBeenCalledOnce();
    const controllerOrder = vi.mocked(lobby.controller.dispose).mock.invocationCallOrder[0]!;
    const sessionOrder = vi.mocked(lobby.playground.dispose).mock.invocationCallOrder[0]!;
    expect(controllerOrder).toBeLessThan(sessionOrder);
  });
});
