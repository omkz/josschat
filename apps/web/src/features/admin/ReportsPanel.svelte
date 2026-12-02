<!--
  Reports_Panel (R7.4 to R7.10, R8.13). Read-only list of reports plus one
  action: disable the reported Tester behind a ConfirmDialog. The action is
  offered only for Tester targets (role "user") that are not yet disabled.
  `refreshAll` runs only after a confirmed, successful disable.
  `unauthorized` and `forbidden` go to `onSessionEnd`; `forbidden-target` is
  shown inline on the report only. Nothing here is written to the console.
-->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { AdminActionFailure, AdminClient, AdminFailure, AdminReportRow } from './adminClient';
  import ConfirmDialog from './ConfirmDialog.svelte';

  let {
    client,
    refreshAll,
    onSessionEnd,
  }: {
    client: Pick<AdminClient, 'listReports' | 'runUserAction'>;
    refreshAll: () => void;
    onSessionEnd: (kind: 'unauthorized' | 'forbidden') => void;
  } = $props();

  type Failure = AdminActionFailure | AdminFailure;

  const MESSAGES: Readonly<Record<string, string>> = {
    'network-error': 'Could not reach the server. Try again.',
    'unexpected-response': 'Something went wrong. Try again.',
    'forbidden-target': 'This account is not a user and cannot be changed here.',
    'not-found': 'This account no longer exists. Refresh the list.',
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

  let reports = $state<AdminReportRow[]>([]);
  let loading = $state(true);
  let listError = $state<string | null>(null);
  let listController: AbortController | null = null;

  /** Reloads the reports. Also called by AdminDashboard.refreshAll. */
  export async function reload(): Promise<void> {
    listController?.abort();
    const controller = new AbortController();
    listController = controller;
    loading = true;
    const result = await client.listReports({}, controller.signal);
    if (controller.signal.aborted) return;
    loading = false;
    if (result.kind === 'ok') {
      reports = result.reports;
      listError = null;
    } else if (!handleFailure(result)) {
      listError = messageFor(result);
    }
  }

  onMount(() => {
    void reload();
  });
  onDestroy(() => {
    listController?.abort();
    actionController.abort();
  });

  const actionController = new AbortController();
  let pendingIds = $state<Record<string, true>>({});
  let rowErrors = $state<Record<string, string>>({});
  let confirming = $state<AdminReportRow | null>(null);

  const canDisable = (r: AdminReportRow): boolean => r.reported.role === 'user' && r.reported.status !== 'disabled';

  async function disable(report: AdminReportRow): Promise<void> {
    if (pendingIds[report.id]) return;
    pendingIds[report.id] = true;
    delete rowErrors[report.id];
    const result = await client.runUserAction(report.reported.id, 'disable', actionController.signal);
    delete pendingIds[report.id];
    if (actionController.signal.aborted) return;
    if (result.kind === 'ok') {
      refreshAll();
    } else if (!handleFailure(result)) {
      rowErrors[report.id] = messageFor(result);
    }
  }

  function confirmed(): void {
    const current = confirming;
    confirming = null;
    if (current !== null) void disable(current);
  }

  const formatDate = (iso: string): string => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
  };
</script>

<section class="panel" aria-labelledby="reports-heading">
  <h2 id="reports-heading">Reports</h2>

  {#if loading && reports.length === 0 && listError === null}
    <p role="status" class="state">Loading reports…</p>
  {:else if listError !== null}
    <div class="state" role="alert">
      <p class="error">{listError}</p>
      <button type="button" onclick={() => void reload()}>Retry</button>
    </div>
  {:else if reports.length === 0}
    <p class="state">No reports.</p>
  {:else}
    <ul class="list" aria-busy={loading}>
      {#each reports as report (report.id)}
        {@const busy = pendingIds[report.id] === true}
        <li class="item">
          <dl class="fields">
            <div>
              <dt>Reporter</dt>
              <dd>{report.reporter.email}</dd>
            </div>
            <div>
              <dt>Reported user</dt>
              <dd>{report.reported.email}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{report.reported.status === 'disabled' ? 'Disabled' : 'Enabled'}</dd>
            </div>
            <div>
              <dt>Reason</dt>
              <dd>{report.reason}</dd>
            </div>
            <div>
              <dt>Match</dt>
              <dd class="mono">{report.matchId}</dd>
            </div>
            <div>
              <dt>Reported at</dt>
              <dd><time datetime={report.createdAt}>{formatDate(report.createdAt)}</time></dd>
            </div>
          </dl>
          {#if canDisable(report)}
            <div class="actions">
              <button
                type="button"
                disabled={busy}
                aria-label={`Disable reported user ${report.reported.email}`}
                onclick={() => (confirming = report)}>Disable reported user</button
              >
            </div>
          {/if}
          {#if rowErrors[report.id]}
            <p class="error" role="alert">{rowErrors[report.id]}</p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

{#if confirming !== null}
  <ConfirmDialog
    title="Disable reported user?"
    message={`${confirming.reported.email} will be signed out and cannot sign in until you enable the account again.`}
    confirmLabel="Disable user"
    onConfirm={confirmed}
    onCancel={() => (confirming = null)}
  />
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
  .fields {
    display: grid;
    gap: var(--space-2);
    margin: 0;
  }
  dt {
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .mono {
    font-family: ui-monospace, monospace;
    font-size: var(--font-size-sm);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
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
    font-size: var(--font-size-sm);
  }
  .state {
    color: var(--color-text-muted);
  }
</style>
