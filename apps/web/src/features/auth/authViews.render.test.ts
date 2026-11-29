// @vitest-environment jsdom
/** The chat placeholder and the unavailable state mount and render. Login_View tests live in Login.render.test.ts. */
import { mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import Chat from '../chat/Chat.svelte';
import AuthUnavailable from './AuthUnavailable.svelte';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('auth views', () => {

  it('renders the chat placeholder with the own email only', () => {
    mounted = mount(Chat, {
      target: document.body,
      props: { me: { user: { id: 'u1', email: 'tester@example.com' }, attestation: { current: true, termsVersion: 1 } } },
    });
    expect(document.querySelector('h1')?.textContent).toBe('Lobby');
    expect(document.body.textContent).toContain('tester@example.com');
    expect(document.body.textContent).not.toContain('u1');
  });

  it('renders the unavailable state with a retry control', () => {
    mounted = mount(AuthUnavailable, { target: document.body });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(document.querySelector('button')?.textContent).toBe('Try again');
  });
});
