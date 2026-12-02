<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { AdminClient, AdminFailure, DashboardStats } from './adminClient';
  import { startStatsPolling, type StatsPolling } from './statsPolling';

  let {
    client,
    onfailure,
  }: {
    client: Pick<AdminClient, 'getStats'>;
    /** Called for `unauthorized` and `forbidden` so the dashboard can end the session view (R8.7). */
    onfailure?: (failure: AdminFailure) => void;
  } = $props();

  let stats = $state<DashboardStats | null>(null);
  let fetchedAt = $state<Date | null>(null);
  let stale = $state(false);
  let error = $state<string | null>(null);

  const rows: readonly { key: keyof DashboardStats; label: string }[] = [
    { key: 'totalTesters', label: 'Total users' },
    { key: 'onlineTesters', label: 'Online users' },
    { key: 'searchingTesters', label: 'Searching users' },
    { key: 'activeMatches', label: 'Active matches' },
    { key: 'disabledTesters', label: 'Disabled users' },
    { key: 'totalReports', label: 'Total reports' },
  ];

  const polling: StatsPolling = startStatsPolling({
    fetchStats: (signal) => client.getStats(signal),
    onUpdate: (next, at) => {
      stats = next;
      fetchedAt = at;
      stale = false;
      error = null;
    },
    onError: (failure) => {
      stale = true;
      error = 'Statistics could not be refreshed. Showing the last values; retrying shortly.';
      if (failure !== undefined && (failure.kind === 'unauthorized' || failure.kind === 'forbidden')) {
        onfailure?.(failure);
      }
    },
    isHidden: () => document.visibilityState === 'hidden',
    onVisibilityChange: (cb) => {
      document.addEventListener('visibilitychange', cb);
      return () => document.removeEventListener('visibilitychange', cb);
    },
  });

  /** Non-overlapping manual refresh for the dashboard's `refreshAll`. */
  export function refresh(): boolean {
    return polling.refresh();
  }

  onDestroy(() => {
    polling.stop();
  });

  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
</script>

<section class="stats" aria-labelledby="stats-heading" data-stale={stale}>
  <h2 id="stats-heading">Statistics</h2>

  {#if error !== null}
    <p class="error" role="alert">{error}</p>
  {/if}

  <dl>
    {#each rows as row (row.key)}
      <div class="item">
        <dt>{row.label}</dt>
        <dd>{stats === null ? '—' : stats[row.key]}</dd>
      </div>
    {/each}
  </dl>

  <p class="meta" aria-live="polite">
    {#if fetchedAt === null}
      {error === null ? 'Loading statistics…' : 'No successful refresh yet.'}
    {:else}
      Last refreshed at <time datetime={fetchedAt.toISOString()}>{timeFormat.format(fetchedAt)}</time>{#if stale}
        <span class="stale"> (stale)</span>{/if}
    {/if}
  </p>

  <p class="note">
    Online, searching and active match values reflect the running API server process and reset when it restarts.
  </p>
</section>

<style>
  .stats {
    display: grid;
    gap: 0.75rem;
  }
  dl {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr));
    gap: 0.75rem;
    margin: 0;
  }
  .item {
    padding: 0.75rem;
    border: 1px solid currentColor;
    border-radius: 0.5rem;
  }
  dt {
    font-size: 0.85rem;
    opacity: 0.8;
  }
  dd {
    margin: 0.25rem 0 0;
    font-size: 1.5rem;
    font-variant-numeric: tabular-nums;
  }
  [data-stale='true'] dd {
    opacity: 0.6;
  }
  .meta,
  .note {
    margin: 0;
    font-size: 0.85rem;
  }
  .note {
    opacity: 0.8;
  }
  .stale {
    font-weight: 600;
  }
  @media (prefers-reduced-motion: reduce) {
    .stats * {
      transition: none;
      animation: none;
    }
  }
</style>
