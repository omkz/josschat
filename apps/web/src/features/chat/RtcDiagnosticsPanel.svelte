<!--
  RTC diagnostics panel (bugfix spec rtc-connection-diagnostics, R2.4, R2.5).
  Mounted by HomeView only when the page was loaded with `?rtcDebug=1`.

  A fixed overlay in the top-left corner of the Video_Stage, outside the M2.5
  grid, so it never covers the Control_Bar. Collapsed by default. It
  subscribes to the recorder only while mounted and re-reads the snapshot once
  per recorded event, never per frame. The event list is rendered only while
  the panel is open. Everything shown is already sanitized by the recorder.
-->
<script lang="ts" module>
  export const COPIED_STATUS = 'Copied';
  export const CLIPBOARD_UNAVAILABLE_STATUS = 'Clipboard unavailable. Select the text and copy it manually.';
</script>

<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    formatCandidateCounts,
    formatEvent,
    formatSelectedPair,
    type DiagnosticsSnapshot,
    type RtcDiagnostics,
  } from '../../engines/rtc/diagnostics';

  interface Props {
    diagnostics: RtcDiagnostics;
  }

  let { diagnostics }: Props = $props();

  let snapshot = $state.raw<DiagnosticsSnapshot>(untrack(() => diagnostics.snapshot()));
  let open = $state(false);
  let status = $state('');
  let fallbackText = $state<string | null>(null);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);

  $effect(() => {
    const source = diagnostics;
    snapshot = source.snapshot();
    return source.subscribe(() => {
      snapshot = source.snapshot();
    });
  });

  // Oldest first, the same order as the copied text. Not built while collapsed.
  const eventLines = $derived(open ? snapshot.events.map(formatEvent) : []);

  async function showFallback(text: string): Promise<void> {
    fallbackText = text;
    status = CLIPBOARD_UNAVAILABLE_STATUS;
    await tick();
    textareaEl?.focus();
    textareaEl?.select();
  }

  async function copy(): Promise<void> {
    const text = diagnostics.toText();
    status = '';
    // Missing on non-secure origins such as a plain http LAN address.
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
      await showFallback(text);
      return;
    }
    try {
      await clipboard.writeText(text);
      fallbackText = null;
      status = COPIED_STATUS;
    } catch {
      await showFallback(text);
    }
  }
</script>

<details class="rtc-diagnostics" aria-label="RTC diagnostics" data-testid="rtc-diagnostics" bind:open>
  <summary>RTC diagnostics <span class="count">({snapshot.events.length})</span></summary>

  {#if open}
    <div class="body">
      <dl class="facts">
        <dt>Commit</dt>
        <dd>{snapshot.header.commit}</dd>
        <dt>Browser</dt>
        <dd>{snapshot.header.browser}</dd>
        <dt>Privacy mode</dt>
        <dd>{snapshot.header.privacyMode ? 'on' : 'off'}</dd>
        <dt>DataChannel</dt>
        <dd>{snapshot.header.disableDataChannel ? 'disabled' : 'enabled'}</dd>
        <dt>Local candidates</dt>
        <dd>{formatCandidateCounts(snapshot.candidates.local)}</dd>
        <dt>Remote candidates</dt>
        <dd>{formatCandidateCounts(snapshot.candidates.remote)}</dd>
        <dt>Selected pair</dt>
        <dd data-testid="rtc-selected-pair">{formatSelectedPair(snapshot.selectedPair)}</dd>
        <dt>Last failure</dt>
        <dd data-testid="rtc-last-failure">{snapshot.lastFailure ?? 'none'}</dd>
        <dt>Dropped</dt>
        <dd>{snapshot.dropped}</dd>
      </dl>

      <!-- Chrome makes this scroll container keyboard-focusable by itself; no tabindex needed. -->
      <ol class="events" aria-label="Diagnostic events">
        {#each eventLines as line, index (index)}
          <li>{line}</li>
        {/each}
      </ol>

      <button type="button" onclick={copy}>Copy Diagnostics</button>
      <p class="status" role="status" data-testid="rtc-copy-status">{status}</p>

      {#if fallbackText !== null}
        <textarea
          bind:this={textareaEl}
          class="fallback"
          readonly
          rows="6"
          aria-label="Diagnostics text"
          data-testid="rtc-diagnostics-text"
          value={fallbackText}
        ></textarea>
      {/if}
    </div>
  {/if}
</details>

<style>
  /* Over the top-left of the Video_Stage, below the Brand_Header; never over the Control_Bar. */
  .rtc-diagnostics {
    position: fixed;
    top: calc(var(--header-height) + var(--space-2));
    left: max(var(--space-2), env(safe-area-inset-left));
    z-index: 50;
    max-width: min(24rem, calc(100vw - 2 * var(--space-2)));
    background: rgb(11 10 18 / 0.92);
    color: var(--color-text);
    border: var(--panel-border);
    border-radius: var(--radius-md);
    font-size: 0.75rem;
  }

  summary {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: 0 var(--space-3);
    cursor: pointer;
    color: var(--color-text-muted);
    font-weight: var(--font-weight-strong);
  }

  summary:focus-visible,
  button:focus-visible,
  .events:focus-visible,
  .fallback:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .count {
    font-variant-numeric: tabular-nums;
    font-weight: normal;
  }

  .body {
    display: grid;
    gap: var(--space-2);
    max-height: 50vh;
    max-height: 50dvh;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0 var(--space-3) var(--space-3);
  }

  .facts {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 0.1rem var(--space-2);
    margin: 0;
  }

  dt {
    color: var(--color-text-muted);
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .facts dd,
  .events,
  .fallback {
    font-family: ui-monospace, 'SFMono-Regular', 'Roboto Mono', Menlo, Consolas, monospace;
    font-size: 0.75rem;
    line-height: var(--line-height-body);
  }

  .events {
    max-height: 12rem;
    overflow-y: auto;
    overscroll-behavior: contain;
    margin: 0;
    padding: var(--space-1) var(--space-2);
    list-style: none;
    background: var(--color-bg);
    border-radius: var(--radius-sm);
  }

  .events li {
    overflow-wrap: anywhere;
  }

  button {
    justify-self: start;
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: var(--space-2) var(--space-4);
    color: var(--color-text);
    background: transparent;
    border: 1px solid var(--color-border);
    border-radius: 999px;
    cursor: pointer;
    font-size: var(--font-size-sm);
  }

  .status:empty {
    display: none;
  }

  .status {
    margin: 0;
    color: var(--color-text-muted);
  }

  .fallback {
    width: 100%;
    box-sizing: border-box;
    color: var(--color-text);
    background: var(--color-bg);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    resize: vertical;
  }
</style>
