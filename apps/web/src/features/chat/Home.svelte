<!--
  Home entry at `/` (M2.5 R1.8, R2, R3). The entry decides the mode from the
  session read:
  - Guest_Mode renders the Home_View directly (local preview only). After a
    failed session read it shows "Sign-in status unavailable" with a Retry
    control that re-reads the session.
  - Tester_Mode keeps the M2 order: while `/api/me` reports no current
    Adult_Attestation, only the gate renders (full page, Brand_Header), so no
    camera, engine, socket or peer exists before confirmation (M2 R4.1). The
    Home_View mounts idle after it and focuses its heading.
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import BrandHeader from '../../shared/components/BrandHeader.svelte';
  import { createAuthClient, type AuthClient, type Me } from '../auth/authClient';
  import AttestationGate from './AttestationGate.svelte';
  import { SESSION_UNAVAILABLE_NOTICE } from './chatText';
  import HomeView from './HomeView.svelte';
  import type { GuestPlaygroundFactory, HomeMode, LobbySessionFactory } from './lobbySession';

  let {
    mode,
    me,
    notice,
    auth = createAuthClient(),
    onunauthenticated,
    createLobby,
    createPlayground,
    navigate,
  }: {
    mode: HomeMode;
    /** Present in Tester_Mode. */
    me?: Me;
    /** The session state could not be read (network error or unexpected response). */
    notice?: 'session-unavailable';
    auth?: Pick<AuthClient, 'getMe' | 'confirmAttestation' | 'signOut'>;
    /** Forwarded to the gate; defaults to opening the Login_View. */
    onunauthenticated?: () => void;
    /** Injected in tests; defaults to the real Playground session and chat controller. */
    createLobby?: LobbySessionFactory;
    /** Injected in tests; defaults to the real Playground session only. */
    createPlayground?: GuestPlaygroundFactory;
    /** Injected in tests; defaults to `window.location.assign`. */
    navigate?: (path: '/login') => void;
  } = $props();

  // The entry's result seeds the state; a successful Retry replaces it.
  let currentMe = $state.raw<Me | null>(untrack(() => (mode === 'tester' ? (me ?? null) : null)));
  let currentNotice = $state<'session-unavailable' | null>(untrack(() => notice ?? null));
  let retrying = $state(false);

  let confirmedInSession = $state(false);
  const attested = $derived(currentMe !== null && (currentMe.attestation.current || confirmedInSession));

  async function retrySession(): Promise<void> {
    if (retrying) return;
    retrying = true;
    const result = await auth.getMe();
    retrying = false;
    switch (result.kind) {
      case 'ok':
        currentNotice = null;
        currentMe = result.me;
        break;
      case 'unauthenticated':
        currentNotice = null;
        break;
      case 'network-error':
      case 'unexpected-response':
        break;
    }
  }
</script>

{#if currentMe === null}
  <HomeView mode="guest" {auth} {createPlayground} {navigate}>
    {#snippet headerNotice()}
      {#if currentNotice === 'session-unavailable'}
        <p class="session-notice" data-testid="session-notice">
          <span role="status">{SESSION_UNAVAILABLE_NOTICE}</span>
          <button type="button" class="retry" aria-disabled={retrying} onclick={retrySession}>
            {retrying ? 'Retrying…' : 'Retry'}
          </button>
        </p>
      {/if}
    {/snippet}
  </HomeView>
{:else if attested}
  <HomeView
    mode="tester"
    {auth}
    email={currentMe.user.email}
    focusHeading={confirmedInSession}
    {createLobby}
    {navigate}
  />
{:else}
  <div class="gate-page">
    <BrandHeader />
    <main class="gate-main">
      <AttestationGate
        {auth}
        termsVersion={currentMe.attestation.termsVersion}
        onconfirmed={() => (confirmedInSession = true)}
        {onunauthenticated}
      />
    </main>
  </div>
{/if}

<style>
  .gate-page {
    min-height: 100vh;
    min-height: 100dvh;
    display: grid;
    grid-template-rows: auto 1fr;
  }

  .gate-main {
    width: 100%;
    max-width: 40rem;
    margin-inline: auto;
    padding: var(--space-6) max(var(--space-4), env(safe-area-inset-right)) max(var(--space-6), env(safe-area-inset-bottom))
      max(var(--space-4), env(safe-area-inset-left));
    display: grid;
    align-content: center;
    justify-items: start;
    gap: var(--space-4);
  }

  .session-notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--space-2);
    color: var(--color-pending);
  }

  .retry {
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: var(--space-1) var(--space-3);
    color: var(--color-text);
    background: transparent;
    border: 1px solid var(--color-border);
    border-radius: 999px;
    cursor: pointer;
  }

  .retry[aria-disabled='true'] {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .retry:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
</style>
