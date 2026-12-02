// @vitest-environment jsdom
/** The tester Home_View mounts and shows only the own email. Login_View tests live in Login.render.test.ts. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import Home from '../chat/Home.svelte';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('auth views', () => {
  it('renders the tester Home_View with the own email only', () => {
    mounted = mount(Home, {
      target: document.body,
      props: { mode: 'tester', me: { user: { id: 'u1', email: 'tester@example.com', role: 'user' }, attestation: { current: true, termsVersion: 1 } } },
    });
    expect(document.querySelector('h1')?.textContent).toBe('Video chat');
    // The email lives in the Settings panel, which starts closed.
    document.querySelector<HTMLButtonElement>('button[aria-controls="home-settings"]')?.click();
    flushSync();
    expect(document.body.textContent).toContain('tester@example.com');
    expect(document.body.textContent).not.toContain('u1');
  });
});
