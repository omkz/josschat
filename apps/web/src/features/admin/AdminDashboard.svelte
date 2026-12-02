<!--
  Admin dashboard mounted at `/admin` for an Administrator session. Owns one
  `refreshAll()` (users with the current search, reports, statistics) and the
  stop-and-show behavior: on `unauthorized` or `forbidden` from any panel the
  panels (and the statistics timer) are unmounted and a message is shown
  (R8.7). No camera, microphone, tracking or socket is used here.
-->
<script lang="ts">
  import BrandHeader from '../../shared/components/BrandHeader.svelte';
  import type { AuthClient, Me } from '../auth/authClient';
  import { VIEW_PATHS } from '../../view';
  import { createAdminClient, type AdminClient } from './adminClient';
  import ReportsPanel from './ReportsPanel.svelte';
  import StatisticsPanel from './StatisticsPanel.svelte';
  import UsersPanel from './UsersPanel.svelte';

  let {
    me,
    auth,
    client = createAdminClient(),
  }: {
    me: Me;
    auth: Pick<AuthClient, 'signOut'>;
    client?: AdminClient;
  } = $props();

  let ended = $state<'unauthorized' | 'forbidden' | null>(null);
  let signingOut = $state(false);
  let signOutError = $state(false);

  let stats: StatisticsPanel | undefined = $state();
  let users: UsersPanel | undefined = $state();
  let reports: ReportsPanel | undefined = $state();

  function refreshAll(): void {
    if (ended !== null) return;
    void users?.reload();
    void reports?.reload();
    stats?.refresh();
  }

  function endSession(kind: 'unauthorized' | 'forbidden'): void {
    if (ended === null) ended = kind;
  }

  async function signOut(): Promise<void> {
    if (signingOut) return;
    signingOut = true;
    signOutError = false;
    const result = await auth.signOut();
    signingOut = false;
    if (result.kind !== 'ok') {
      signOutError = true;
      return;
    }
    window.location.assign(VIEW_PATHS.login);
  }
</script>

<BrandHeader />
<main>
  <header class="top">
    <h1>Admin</h1>
    <div class="account">
      <span class="email">{me.user.email}</span>
      <button type="button" disabled={signingOut} aria-busy={signingOut} onclick={signOut}>
        {signingOut ? 'Signing out…' : 'Sign out'}
      </button>
    </div>
  </header>
  {#if signOutError}
    <p class="error" role="alert">Sign out failed. Try again.</p>
  {/if}

  {#if ended === 'unauthorized'}
    <section aria-labelledby="ended-heading" role="alert">
      <h2 id="ended-heading">Session ended</h2>
      <p>Your session is no longer valid.</p>
      <a href={VIEW_PATHS.admin}>Sign in again</a>
    </section>
  {:else if ended === 'forbidden'}
    <section aria-labelledby="ended-heading" role="alert">
      <h2 id="ended-heading">Not authorized</h2>
      <p>This account can no longer use the admin dashboard.</p>
      <a href={VIEW_PATHS.home}>Back to JossChat</a>
    </section>
  {:else}
    <div class="panels">
      <StatisticsPanel bind:this={stats} {client} onfailure={(f) => {
        if (f.kind === 'unauthorized' || f.kind === 'forbidden') endSession(f.kind);
      }} />
      <UsersPanel bind:this={users} {client} {refreshAll} onSessionEnd={endSession} />
      <ReportsPanel bind:this={reports} {client} {refreshAll} onSessionEnd={endSession} />
    </div>
  {/if}
</main>

<style>
  main {
    display: grid;
    gap: var(--space-4);
    width: 100%;
    max-width: 60rem;
    margin: 0 auto;
    padding: var(--space-4);
  }
  .top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }
  .account {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .email {
    overflow-wrap: anywhere;
    color: var(--color-text-muted);
  }
  .panels {
    display: grid;
    gap: var(--space-4);
  }
  button {
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    background: var(--color-bg);
    color: var(--color-text);
    font-weight: var(--font-weight-strong);
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .error {
    color: var(--color-error);
  }
</style>
