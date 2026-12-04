// @vitest-environment jsdom
/**
 * Login_View render tests (R3.6, R3.7, R3.8, R3.12). The real auth client runs
 * against a MOCK `fetch` that answers with canned API_Server responses; no
 * API_Server runs here.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient, type FetchFn } from './authClient';
import Login from './Login.svelte';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** MOCK fetch: every call answers with the given response factory. */
function mockFetch(respond: () => Promise<Response>) {
  return vi.fn<FetchFn>(respond);
}

function render(fetch: FetchFn, onSignedIn = vi.fn()) {
  mounted = mount(Login, { target: document.body, props: { auth: createAuthClient({ fetch }), onSignedIn } });
  return onSignedIn;
}

function input(label: string): HTMLInputElement {
  const id = [...document.querySelectorAll('label')].find((l) => l.textContent === label)?.htmlFor;
  const element = id ? document.getElementById(id) : null;
  if (!(element instanceof HTMLInputElement)) throw new Error(`No input labelled ${label}`);
  return element;
}

const submitButton = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const errorRegion = () => document.getElementById('login-error')!;

function fillAndSubmit(email = 'tester@example.com', password = 'correct horse battery') {
  for (const [label, value] of [
    ['Email', email],
    ['Password', password],
  ] as const) {
    const element = input(label);
    element.value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
  }
  flushSync();
  document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  flushSync();
}

/** Lets the pending fetch and the result handling settle. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flushSync();
}

describe('Login_View', () => {
  it('has labelled inputs with sign-in autocomplete hints and an alert region', () => {
    render(mockFetch(async () => json(200, {})));
    expect(input('Email').autocomplete).toBe('email');
    expect(input('Email').type).toBe('email');
    expect(input('Password').autocomplete).toBe('current-password');
    expect(input('Password').type).toBe('password');
    expect(errorRegion().getAttribute('role')).toBe('alert');
    expect(errorRegion().textContent).toBe('');
  });

  it('contains no sign-up link, access-code field or password-reset flow', () => {
    render(mockFetch(async () => json(200, {})));
    expect(document.querySelectorAll('input')).toHaveLength(2);
    const text = document.body.textContent?.toLowerCase() ?? '';
    for (const phrase of ['sign up', 'sign-up', 'register', 'create account', 'access code', 'invite code', 'forgot', 'reset']) {
      expect(text).not.toContain(phrase);
    }
    const hrefs = [...document.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual(['/']);
    expect(hrefs).not.toContain('/playground');
    expect(text).not.toContain('try the playground');
  });

  it('sends the credentials and navigates on success', async () => {
    const fetch = mockFetch(async () => json(200, { user: { id: 'u1', email: 'tester@example.com' } }));
    const onSignedIn = render(fetch);
    fillAndSubmit(' tester@example.com ', 'correct horse battery');
    expect(submitButton().disabled).toBe(true);
    await settle();
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({
      email: 'tester@example.com',
      password: 'correct horse battery',
    });
    expect(onSignedIn).toHaveBeenCalledOnce();
    expect(errorRegion().textContent).toBe('');
  });

  it.each([
    ['wrong password or disabled account', () => json(401, { code: 'INVALID_EMAIL_OR_PASSWORD' }), 'Incorrect email or password.'],
    ['malformed email', () => json(400, { code: 'INVALID_EMAIL' }), 'Incorrect email or password.'],
    ['rate limit', () => json(429, { error: 'too-many-attempts' }), 'Too many attempts. Try again in a minute.'],
    ['server error', () => json(500, {}), 'Something went wrong. Try again.'],
  ])('shows the message for %s and re-enables the form', async (_name, response, message) => {
    const onSignedIn = render(mockFetch(async () => response()));
    fillAndSubmit();
    await settle();
    expect(errorRegion().textContent).toBe(message);
    expect(submitButton().disabled).toBe(false);
    expect(input('Password').getAttribute('aria-invalid')).toBe('true');
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it('shows a connection message on a network error', async () => {
    render(mockFetch(async () => Promise.reject(new TypeError('Failed to fetch'))));
    fillAndSubmit();
    await settle();
    expect(errorRegion().textContent).toBe('Could not reach JossChat. Check your connection and try again.');
  });

  it('asks for both fields without sending a request when one is empty', () => {
    const fetch = mockFetch(async () => json(200, {}));
    render(fetch);
    fillAndSubmit('tester@example.com', '');
    expect(errorRegion().textContent).toBe('Enter your email and password.');
    expect(fetch).not.toHaveBeenCalled();
  });
});
