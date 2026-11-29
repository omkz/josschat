<!--
  Lobby_Chat_View entry. While `/api/me` reports no current Adult_Attestation,
  only the gate renders, so no matchmaking control (and no camera, socket or
  peer) exists before confirmation (R4.1). The lobby mounts after it.
-->
<script lang="ts">
  import { createAuthClient, type AuthClient, type Me } from '../auth/authClient';
  import AttestationGate from './AttestationGate.svelte';
  import Lobby from './Lobby.svelte';
  import type { LobbySessionFactory } from './lobbySession';

  let {
    me,
    auth = createAuthClient(),
    onunauthenticated,
    createLobby,
    navigate,
  }: {
    me: Me;
    auth?: Pick<AuthClient, 'confirmAttestation' | 'signOut'>;
    /** Forwarded to the gate; defaults to opening the Login_View. */
    onunauthenticated?: () => void;
    /** Injected in tests; defaults to the real Playground session and chat controller. */
    createLobby?: LobbySessionFactory;
    /** Injected in tests; defaults to `window.location.assign`. */
    navigate?: (path: '/login') => void;
  } = $props();

  let confirmedInSession = $state(false);
  const attested = $derived(me.attestation.current || confirmedInSession);
</script>

{#if attested}
  <Lobby {auth} email={me.user.email} focusHeading={confirmedInSession} {createLobby} {navigate} />
{:else}
  <main class="gate-page">
    <AttestationGate
      {auth}
      termsVersion={me.attestation.termsVersion}
      onconfirmed={() => (confirmedInSession = true)}
      {onunauthenticated}
    />
  </main>
{/if}

<style>
  .gate-page {
    width: 100%;
    max-width: 40rem;
    min-height: 100vh;
    min-height: 100dvh;
    margin-inline: auto;
    padding: var(--space-6) var(--space-4);
    display: grid;
    align-content: center;
    justify-items: start;
    gap: var(--space-4);
  }
</style>
