<!--
  Users_Panel (R5.7, R5.8, R6.14 to R6.17, R8.10, R8.13). Search, list and
  account actions for Tester accounts. Passwords and emails stay in local state
  and are never logged. `refreshAll` (supplied by AdminDashboard) runs after a
  successful create, enable, disable or revoke-sessions and never after a
  failed action. `unauthorized` and `forbidden` are handed to `onSessionEnd`;
  `forbidden-target` is shown inline on the row only.
-->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { AdminActionFailure, AdminClient, AdminFailure, AdminUserAction, AdminUserRow } from './adminClient';
  import ConfirmDialog from './ConfirmDialog.svelte';

  let {
    client,
    refreshAll,
    onSessionEnd,
  }: {
    client: AdminClient;
    refreshAll: () => void;
    onSessionEnd: (kind: 'unauthorized' | 'forbidden') => void;
  } = $props();

  type Failure = AdminActionFailure | AdminFailure;

  const MESSAGES: Readonly<Record<string, string>> = {
    'network-error': 'Could not reach the server. Try again.',
    'unexpected-response': 'Something went wrong. Try again.',
    'forbidden-target': 'This account is not a user and cannot be changed here.',
    'not-found': 'This account no longer exists. Refresh the list.',
    'already-exists': 'An account with this email already exists.',
    'invalid-request': 'The email or password is not valid. Passwords need 12 to 128 characters.',
    'rate-limited': 'Too many changes. Wait a minute and try again.',
  };
  const messageFor = (f: Failure): string => MESSAGES[f.kind] ?? MESSAGES['unexpected-response'] ?? '';

  function handleFailure(f: Failure): boolean {
    if (f.kind === 'unauthorized' || f.kind === 'forbidden') {
      onSessionEnd(f.kind);
      return true;
    }
    return false;
  }

  // --- list ---
  let rows = $state<AdminUserRow[]>([]);
  let loading = $state(true);
  let listError = $state<string | null>(null);
  let searchText = $state('');
  let appliedQuery = '';
  let listController: AbortController | null = null;

  /** Reloads the list with the current search. Also called by AdminDashboard.refreshAll. */
  export async function reload(): Promise<void> {
    listController?.abort();
    const controller = new AbortController();
    listController = controller;
    loading = true;
    const result = await client.listUsers(appliedQuery === '' ? {} : { q: appliedQuery }, controller.signal);
    if (controller.signal.aborted) return;
    loading = false;
    if (result.kind === 'ok') {
      rows = result.users;
      listError = null;
    } else if (!handleFailure(result)) {
      listError = messageFor(result);
    }
  }

  function search(event: SubmitEvent): void {
    event.preventDefault();
    appliedQuery = searchText.trim();
    void reload();
  }

  onMount(() => {
    void reload();
  });
  onDestroy(() => {
    listController?.abort();
    actionController.abort();
    createController?.abort();
  });

  // --- create ---
  let newEmail = $state('');
  let newPassword = $state('');
  let creating = $state(false);
  let createError = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let createController: AbortController | null = null;

  async function create(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (creating) return;
    const email = newEmail.trim();
    if (email === '' || newPassword === '') {
      createError = 'Enter an email and a password.';
      return;
    }
    creating = true;
    createError = null;
    notice = null;
    const controller = new AbortController();
    createController = controller;
    const result = await client.createUser({ email, password: newPassword }, controller.signal);
    newPassword = '';
    creating = false;
    if (controller.signal.aborted) return;
    if (result.kind === 'ok') {
      newEmail = '';
      notice = `Created user ${result.email}.`;
      refreshAll();
    } else if (!handleFailure(result)) {
      createError = messageFor(result);
    }
  }

  // --- row actions ---
  const actionController = new AbortController();
  let pendingIds = $state<Record<string, true>>({});
  let rowErrors = $state<Record<string, string>>({});
  let confirming = $state<{ user: AdminUserRow; action: 'disable' | 'revoke-sessions' } | null>(null);

  async function run(user: AdminUserRow, action: AdminUserAction): Promise<void> {
    if (pendingIds[user.id]) return;
    pendingIds[user.id] = true;
    delete rowErrors[user.id];
    notice = null;
    const result = await client.runUserAction(user.id, action, actionController.signal);
    delete pendingIds[user.id];
    if (actionController.signal.aborted) return;
    if (result.kind === 'ok') {
      if (action === 'revoke-sessions' && result.revokedSessions !== undefined) {
        notice = `Revoked ${result.revokedSessions} session${result.revokedSessions === 1 ? '' : 's'} for ${user.email}.`;
      }
      refreshAll();
    } else if (!handleFailure(result)) {
      rowErrors[user.id] = messageFor(result);
    }
  }

  function ask(user: AdminUserRow, action: 'disable' | 'revoke-sessions'): void {
    confirming = { user, action };
  }
  function confirmed(): void {
    const current = confirming;
    confirming = null;
    if (current !== null) void run(current.user, current.action);
  }

  const formatDate = (iso: string): string => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
  };
</script>

<section class="panel" aria-labelledby="users-heading">
  <h2 id="users-heading">Users</h2>

  <form class="inline-form" onsubmit={search} role="search">
    <label for="users-search">Search by email</label>
    <div class="row">
      <input
        id="users-search"
        type="search"
        maxlength="100"
        autocomplete="off"
        autocapitalize="none"
        spellcheck="false"
        bind:value={searchText}
      />
      <button type="submit">Search</button>
    </div>
  </form>

  <form class="create" onsubmit={create} novalidate aria-labelledby="create-heading">
    <h3 id="create-heading">Create user</h3>
    <div class="field">
      <label for="create-email">Email</label>
      <input
        id="create-email"
        type="email"
        autocomplete="off"
        autocapitalize="none"
        spellcheck="false"
        bind:value={newEmail}
        disabled={creating}
      />
    </div>
    <div class="field">
      <label for="create-password">Initial password</label>
      <input
        id="create-password"
        type="password"
        autocomplete="new-password"
        bind:value={newPassword}
        disabled={creating}
      />
    </div>
    <p class="error" role="alert">{createError ?? ''}</p>
    <button type="submit" disabled={creating} aria-busy={creating}>{creating ? 'Creating…' : 'Create user'}</button>
  </form>

  <p class="notice" role="status">{notice ?? ''}</p>

  {#if loading && rows.length === 0 && listError === null}
    <p role="status" class="state">Loading users…</p>
  {:else if listError !== null}
    <div class="state" role="alert">
      <p class="error">{listError}</p>
      <button type="button" onclick={() => void reload()}>Retry</button>
    </div>
  {:else if rows.length === 0}
    <p class="state">No users found.</p>
  {:else}
    <ul class="list" aria-busy={loading}>
      {#each rows as user (user.id)}
        {@const busy = pendingIds[user.id] === true}
        <li class="item">
          <div class="info">
            <strong class="email">{user.email}</strong>
            <span class="meta">
              {user.status === 'disabled' ? 'Disabled' : 'Enabled'} ·
              {user.online ? 'Online' : 'Offline'} ·
              Adult attestation {user.attestation.current ? 'current' : 'not current'} ·
              Created {formatDate(user.createdAt)}
            </span>
          </div>
          <div class="actions">
            {#if user.status === 'disabled'}
              <button
                type="button"
                disabled={busy}
                aria-label={`Enable ${user.email}`}
                onclick={() => void run(user, 'enable')}>Enable</button
              >
            {:else}
              <button type="button" disabled={busy} aria-label={`Disable ${user.email}`} onclick={() => ask(user, 'disable')}
                >Disable</button
              >
            {/if}
            <button
              type="button"
              disabled={busy}
              aria-label={`Revoke sessions of ${user.email}`}
              onclick={() => ask(user, 'revoke-sessions')}>Revoke sessions</button
            >
          </div>
          {#if rowErrors[user.id]}
            <p class="error row-error" role="alert">{rowErrors[user.id]}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

{#if confirming !== null}
  {#if confirming.action === 'disable'}
    <ConfirmDialog
      title="Disable user?"
      message={`${confirming.user.email} will be signed out and cannot sign in until you enable the account again.`}
      confirmLabel="Disable user"
      onConfirm={confirmed}
      onCancel={() => (confirming = null)}
    />
  {:else}
    <ConfirmDialog
      title="Revoke sessions?"
      message={`All sessions of ${confirming.user.email} will end. The account stays enabled.`}
      confirmLabel="Revoke sessions"
      onConfirm={confirmed}
      onCancel={() => (confirming = null)}
    />
  {/if}
{/if}

<style>
  .panel {
    display: grid;
    gap: var(--space-4);
    padding: var(--space-4);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    background: var(--color-surface);
  }
  .row {
    display: flex;
    gap: var(--space-2);
  }
  .row input {
    flex: 1;
    min-width: 0;
  }
  .create,
  .field {
    display: grid;
    gap: var(--space-2);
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
  button[type='submit'] {
    border: none;
    background: var(--color-accent-fill);
    color: var(--color-on-accent);
    box-shadow: var(--glow-button);
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--space-3);
  }
  .item {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
  }
  .email {
    overflow-wrap: anywhere;
  }
  .meta {
    display: block;
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .error {
    color: var(--color-error);
    font-size: var(--font-size-sm);
  }
  .notice,
  .state {
    color: var(--color-text-muted);
  }
</style>
