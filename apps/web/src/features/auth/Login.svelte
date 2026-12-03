<!--
  Login_View (R3.6, R3.7, R3.8, R3.12). Email/password sign-in for pre-created
  Tester accounts only: no sign-up link, access-code field or password-reset
  flow. Credentials stay in local component state, are sent only to the auth
  client and are never logged.
-->
<script lang="ts">
  import BrandHeader from '../../shared/components/BrandHeader.svelte';
  import { VIEW_PATHS } from '../../view';
  import type { AuthClient, SignInResult } from './authClient';

  let {
    auth,
    onSignedIn = () => window.location.assign('/'),
  }: {
    auth: Pick<AuthClient, 'signIn'>;
    /** Called after a successful sign-in. Defaults to a full navigation to `/` (M2.5 R1.6). */
    onSignedIn?: () => void;
  } = $props();

  const MESSAGES: Readonly<Record<Exclude<SignInResult['kind'], 'ok'>, string>> = {
    // One generic message for wrong passwords, unknown and disabled accounts (R3.7).
    'invalid-credentials': 'Incorrect email or password.',
    'too-many-attempts': 'Too many attempts. Try again in a minute.',
    'network-error': 'Could not reach JossChat. Check your connection and try again.',
    'unexpected-response': 'Something went wrong. Try again.',
  };

  let email = $state('');
  let password = $state('');
  let pending = $state(false);
  let error = $state<string | null>(null);

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (pending) return;
    const trimmedEmail = email.trim();
    if (trimmedEmail === '' || password === '') {
      error = 'Enter your email and password.';
      return;
    }
    pending = true;
    error = null;
    const result = await auth.signIn({ email: trimmedEmail, password });
    if (result.kind === 'ok') {
      password = '';
      onSignedIn();
      return;
    }
    pending = false;
    error = MESSAGES[result.kind];
  }
</script>

<div class="page">
  <BrandHeader />
  <main class="login">
    <h1>Sign in</h1>
    <p class="intro">JossChat random chat is open to invited users only. Use the credentials you received.</p>

    <form class="form" onsubmit={submit} novalidate>
      <div class="field">
        <label for="login-email">Email</label>
        <input
          id="login-email"
          name="email"
          type="email"
          autocomplete="email"
          inputmode="email"
          autocapitalize="none"
          spellcheck="false"
          required
          bind:value={email}
          disabled={pending}
          aria-invalid={error !== null}
          aria-describedby="login-error"
        />
      </div>
      <div class="field">
        <label for="login-password">Password</label>
        <input
          id="login-password"
          name="password"
          type="password"
          autocomplete="current-password"
          required
          bind:value={password}
          disabled={pending}
          aria-invalid={error !== null}
          aria-describedby="login-error"
        />
      </div>

      <p id="login-error" class="error" role="alert">{error ?? ''}</p>

      <!-- Disabled only while pending: browsers may hide autofilled values from script until a user gesture. -->
      <button type="submit" disabled={pending} aria-busy={pending}>
        {pending ? 'Signing in…' : 'Sign in'}
      </button>
    </form>

    <a href={VIEW_PATHS.playground}>Try the playground without signing in</a>
  </main>
</div>

<style>
  .page {
    min-height: 100vh;
    min-height: 100dvh;
    display: grid;
    grid-template-rows: auto 1fr;
  }
  .login {
    width: 100%;
    max-width: 26rem;
    margin-inline: auto;
    padding: var(--space-6) var(--space-4);
    display: grid;
    align-content: center;
    gap: var(--space-4);
  }

  .intro {
    color: var(--color-text-muted);
  }

  .form {
    display: grid;
    gap: var(--space-4);
    padding: var(--space-5) var(--space-4);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    background: var(--color-surface);
  }

  .field {
    display: grid;
    gap: var(--space-1);
  }

  label {
    font-weight: var(--font-weight-strong);
  }

  input {
    min-height: var(--target-min);
    width: 100%;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    background: var(--color-bg);
    color: var(--color-text);
  }

  input:focus-visible {
    border-color: var(--color-accent);
  }

  input[aria-invalid='true'] {
    border-color: var(--color-error);
  }

  input:disabled {
    opacity: 0.7;
  }

  .error {
    color: var(--color-error);
    font-size: var(--font-size-sm);
  }

  button {
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-4);
    border: none;
    border-radius: var(--radius-md);
    background: var(--color-accent-fill);
    color: var(--color-on-accent);
    box-shadow: var(--glow-button);
    font-weight: var(--font-weight-strong);
    cursor: pointer;
    transition: opacity 150ms ease;
  }

  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
</style>
