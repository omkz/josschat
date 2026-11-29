<script lang="ts">
  // Diagnostics_Panel (Requirements 12.1, 12.3, 12.6, 12.8).
  // Hidden by default. While open, a throttled reader pulls the snapshot at
  // most DIAGNOSTICS.PUBLISH_MAX_HZ times per second; while closed no reader
  // runs, but the orchestrator keeps collecting (Requirement 12.4). The values
  // are not a live region: re-announcing them several times per second would
  // drown out the camera status announcements.
  import { untrack, type Snippet } from 'svelte';
  import { DIAGNOSTICS, type DiagnosticsSnapshot } from '../../../engines/diagnostics/diagnosticsCollector';
  import { formatDiagnostics, type DiagnosticsRow } from './formatDiagnostics';
  import { createThrottledReader } from './throttledReader';

  interface Props {
    /** Reads the current snapshot; `null` when diagnostics are unavailable. */
    read: () => DiagnosticsSnapshot | null;
    /**
     * Slot for panel controls shown above the values, for example the manual
     * quality selector. Rendered from the caller's state, not from the
     * throttled reader, so a selection shows at once.
     */
    controls?: Snippet;
    /** Slot for panel actions, for example the JSON export (task 24.3). */
    actions?: Snippet;
  }

  let { read, controls, actions }: Props = $props();

  let open = $state(false);
  let rows = $state.raw<readonly DiagnosticsRow[] | null>(null);
  let available = $state(true);

  // One reader per panel instance, so its publish spacing holds across
  // open/close: rapid toggling must not exceed the 4 Hz cap (Requirement 12.8).
  const reader = createThrottledReader({
    read: () => read(),
    publish: (snapshot) => {
      available = snapshot !== null;
      rows = snapshot === null ? null : formatDiagnostics(snapshot);
    },
    maxHz: DIAGNOSTICS.PUBLISH_MAX_HZ,
    now: () => performance.now(),
    timers: {
      setTimeout: (callback, ms) => window.setTimeout(callback, ms),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    },
  });

  $effect(() => {
    if (!open) return;
    // The first publish runs synchronously; untracked so only `open` re-runs this effect.
    untrack(() => reader.start());
    return () => reader.stop();
  });
</script>

<section class="panel diagnostics" aria-labelledby="diagnostics-heading">
  <h2 id="diagnostics-heading">
    <button
      type="button"
      class="toggle"
      aria-expanded={open}
      aria-controls="diagnostics-content"
      onclick={() => (open = !open)}
    >
      <span>Diagnostics</span>
      <!-- Visual hint only: the name stays "Diagnostics" and aria-expanded carries the state. -->
      <span class="toggle-hint" aria-hidden="true">{open ? 'Hide' : 'Show'}</span>
    </button>
  </h2>
  <div id="diagnostics-content" class="content" hidden={!open}>
    {#if open}
      {#if controls}
        <div class="controls">{@render controls()}</div>
      {/if}
      {#if !available}
        <p class="note">Diagnostics are not available.</p>
      {:else if rows !== null}
        <p class="note">Measured in this browser, updated up to {DIAGNOSTICS.PUBLISH_MAX_HZ} times per second.</p>
        <dl data-testid="diagnostics-values">
          {#each rows as row (row.key)}
            <div class="row" data-key={row.key}>
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          {/each}
        </dl>
      {/if}
      {#if actions}
        <div class="actions">{@render actions()}</div>
      {/if}
    {/if}
  </div>
</section>

<style>
  .panel {
    display: grid;
    gap: var(--space-3);
    align-content: start;
    padding: var(--space-4);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
  }
  h2 {
    margin: 0;
    font-size: var(--font-size-lg);
  }
  .toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    width: 100%;
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-3);
    font: inherit;
    font-weight: var(--font-weight-strong);
    color: var(--color-text);
    background: transparent;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
    touch-action: manipulation;
  }
  .toggle[aria-expanded='true'] {
    border-color: var(--color-accent);
  }
  .toggle-hint {
    font-size: var(--font-size-sm);
    font-weight: normal;
    color: var(--color-text-muted);
  }
  .toggle:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
  .content {
    display: grid;
    gap: var(--space-3);
  }
  .content[hidden] {
    display: none;
  }
  .note {
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-text-muted);
    line-height: var(--line-height-body);
  }
  dl {
    display: grid;
    gap: var(--space-1);
    margin: 0;
  }
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr);
    gap: var(--space-2);
    padding-block: var(--space-1);
    border-bottom: 1px solid var(--color-border);
    font-size: var(--font-size-sm);
    line-height: var(--line-height-tight);
  }
  .row:last-child {
    border-bottom: 0;
  }
  dt {
    color: var(--color-text-muted);
  }
  dd {
    margin: 0;
    color: var(--color-text);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .controls {
    display: grid;
    gap: var(--space-3);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
</style>
