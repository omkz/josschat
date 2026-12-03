<script lang="ts">
  // Control_Bar of the Home_View (M2.5 R5; M2 R9.8, R10.5, R12.3, R12.7).
  // Presentational: availability comes from the controller snapshot
  // (`controlsFor` in chatMachine.ts) and every activation calls the
  // controller.
  //
  // Disabled pattern (same as the M1 Fallback_Controls): unavailable controls
  // use `aria-disabled="true"` instead of the native `disabled` attribute, so
  // they stay in the tab order and a control that becomes unavailable after
  // activation (Start, for example) keeps keyboard focus. Click handlers ignore
  // activation while unavailable, and the chat machine rejects it as well.
  //
  // The report and block steps follow the bar in the DOM (focus order: bar,
  // then step, R10.3) and are placed above it by the grid.
  //
  // The partner is never named: report and block target the Match by its
  // Match_ID only, inside the controller (R12.6, R15.4).
  import type { Snippet } from 'svelte';
  import { REPORT_REASONS, type ReportReason } from '@josschat/shared';
  import type { ChatUiState } from '../../engines/rtc/chatController';
  import { REPORT_NOTE, REPORT_REASON_LABELS } from './chatText';
  import type { ChatControlTarget } from './lobbySession';

  interface Props {
    ui: ChatUiState;
    controller: ChatControlTarget;
    /** Called instead of `controller.start()`; the view also starts the camera. Defaults to `controller.start()`. */
    onstart?: () => void;
    /** Extra controls at the end of the bar, such as the Secondary_Panel toggle. */
    trailing?: Snippet;
  }

  let { ui, controller, onstart, trailing }: Props = $props();

  type Disclosure = 'report' | 'block' | null;
  let disclosure = $state<Disclosure>(null);
  let reason = $state<ReportReason | null>(null);

  const controls = $derived(ui.controls);
  const reportEnabled = $derived(controls.report && ui.moderationPending === null);
  const blockEnabled = $derived(controls.block && ui.moderationPending === null);
  // The report/block target is the Current_Match, else the previous one (R12.9).
  const targetLabel = $derived(ui.inMatch ? 'partner' : 'previous partner');
  // Primary_Action: "Next" while a Match exists, else "Start" (M2.5 R5.2).
  const primaryIsNext = $derived(ui.inMatch);
  const primaryEnabled = $derived(primaryIsNext ? controls.next : controls.start);

  // The report or block step closes when its action no longer applies.
  const openStep = $derived<Disclosure>(
    disclosure === 'report' && controls.report ? 'report' : disclosure === 'block' && controls.block ? 'block' : null,
  );

  /** Click handler that runs `action` only if the control applies at click time. */
  function when(enabled: () => boolean, action: () => void): () => void {
    return () => {
      if (enabled()) action();
    };
  }

  function start(): void {
    if (onstart) onstart();
    else controller.start();
  }

  function primary(): void {
    if (primaryIsNext) {
      if (controls.next) controller.next();
    } else if (controls.start) {
      start();
    }
  }

  function toggleDisclosure(next: Exclude<Disclosure, null>): void {
    disclosure = openStep === next ? null : next;
    reason = null;
  }

  function sendReport(): void {
    if (!reportEnabled || reason === null) return;
    const chosen = reason;
    disclosure = null;
    reason = null;
    void controller.report(chosen);
  }

  function confirmBlock(): void {
    if (!blockEnabled) return;
    disclosure = null;
    void controller.block();
  }

  function focusOnMount(node: HTMLElement): void {
    node.focus();
  }
</script>

<section class="dock" aria-labelledby="chat-controls-heading" data-testid="chat-controls">
  <h2 id="chat-controls-heading" class="visually-hidden">Chat controls</h2>

  <div class="bar">
    <div class="group media" role="group" aria-label="Your microphone and camera">
      <button
        type="button"
        class="icon"
        aria-pressed={ui.media.muted}
        aria-disabled={!controls.mute}
        onclick={when(() => controls.mute, () => controller.setMuted(!ui.media.muted))}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
          {#if ui.media.muted}<path class="slash" d="M4 4l16 16" />{/if}
        </svg>
        <span class="visually-hidden">{ui.media.muted ? 'Unmute microphone' : 'Mute microphone'}</span>
      </button>
      <button
        type="button"
        class="icon"
        aria-pressed={ui.media.cameraOff}
        aria-disabled={!controls.camera}
        onclick={when(() => controls.camera, () => void controller.setCameraOff(!ui.media.cameraOff))}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <rect x="3" y="6" width="13" height="12" rx="2.5" />
          <path d="M16 10.5l5-3v9l-5-3" />
          {#if ui.media.cameraOff}<path class="slash" d="M4 4l16 16" />{/if}
        </svg>
        <span class="visually-hidden">{ui.media.cameraOff ? 'Turn camera on' : 'Turn camera off'}</span>
      </button>
    </div>

    <div class="primary-slot">
      {#if controls.reconnect}
        <button type="button" class="primary" onclick={() => controller.reconnect()}>Reconnect here</button>
      {:else}
        <button type="button" class="primary" aria-disabled={!primaryEnabled} onclick={primary}>
          {primaryIsNext ? 'Next' : 'Start'}
        </button>
      {/if}
    </div>

    <div class="group safety" role="group" aria-label="Chat and safety">
      <button type="button" aria-disabled={!controls.stop} onclick={when(() => controls.stop, () => controller.stop())}>
        Stop
      </button>
      <button
        type="button"
        aria-disabled={!reportEnabled}
        aria-expanded={openStep === 'report'}
        onclick={when(() => reportEnabled, () => toggleDisclosure('report'))}
      >
        {#if ui.moderationPending === 'report'}Sending report…{:else}Report<span class="visually-hidden">{` ${targetLabel}`}</span>{/if}
      </button>
      <button
        type="button"
        aria-disabled={!blockEnabled}
        aria-expanded={openStep === 'block'}
        onclick={when(() => blockEnabled, () => toggleDisclosure('block'))}
      >
        {#if ui.moderationPending === 'block'}Blocking…{:else}Block<span class="visually-hidden">{` ${targetLabel}`}</span>{/if}
      </button>
      {@render trailing?.()}
    </div>
  </div>

  {#if openStep === 'report'}
    <fieldset class="step" id="report-step">
      <legend>Why are you reporting your {targetLabel}?</legend>
      <div class="reasons">
        {#each REPORT_REASONS as id, index (id)}
          <label class="reason">
            {#if index === 0}
              <input type="radio" name="report-reason" value={id} bind:group={reason} {@attach focusOnMount} />
            {:else}
              <input type="radio" name="report-reason" value={id} bind:group={reason} />
            {/if}
            <span>{REPORT_REASON_LABELS[id]}</span>
          </label>
        {/each}
      </div>
      <p class="hint" id="report-note">{REPORT_NOTE} You will not be matched with this person again.</p>
      <div class="row">
        <button
          type="button"
          class="primary"
          aria-describedby="report-note"
          aria-disabled={reason === null || !reportEnabled}
          onclick={sendReport}
        >
          Send report
        </button>
        <button type="button" onclick={() => (disclosure = null)}>Cancel</button>
      </div>
    </fieldset>
  {:else if openStep === 'block'}
    <div class="step" id="block-step" role="group" aria-labelledby="block-step-text">
      <p id="block-step-text">Block your {targetLabel}? You will not be matched with this person again.</p>
      <div class="row">
        <button type="button" class="primary" onclick={confirmBlock} {@attach focusOnMount}>Block</button>
        <button type="button" onclick={() => (disclosure = null)}>Cancel</button>
      </div>
    </div>
  {/if}
</section>

<style>
  /* Bar first in the DOM, step drawn above it. */
  .dock {
    container-type: inline-size;
    display: grid;
    grid-template-areas:
      'step'
      'bar';
    min-width: 0;
  }

  .bar {
    grid-area: bar;
    min-height: var(--control-bar-height);
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    grid-template-areas:
      'media primary'
      'safety safety';
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3) var(--space-3);
  }

  /* One row once the bar has room for every control (sized by the bar, not the viewport, so an open side panel counts). */
  @container (min-width: 36rem) {
    .bar {
      grid-template-columns: auto minmax(0, 1fr) auto;
      grid-template-areas: 'media primary safety';
      gap: var(--space-3);
    }

    .primary-slot {
      justify-items: center;
    }

    .primary-slot .primary {
      min-width: 10rem;
    }
  }

  /* Wide: Start/Next centred in the bar. */
  @container (min-width: 48rem) {
    .bar {
      grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    }

    .safety {
      justify-content: flex-end;
    }

    .primary-slot .primary {
      min-width: 12rem;
    }
  }

  .group {
    display: flex;
    gap: var(--space-2);
    min-width: 0;
  }

  /* Secondary controls sit in quiet grouped trays so Start/Next stands apart. */
  .media,
  .safety {
    align-items: center;
    padding: var(--space-1);
    background: rgb(255 255 255 / 0.03);
    border: 1px solid rgb(139 92 246 / 0.12);
    border-radius: 999px;
  }

  .media {
    grid-area: media;
  }

  .primary-slot {
    grid-area: primary;
    display: grid;
  }

  .safety {
    grid-area: safety;
  }

  /* Narrow: Stop, Report, Block share the second row; the trailing toggle keeps its size. */
  @container (max-width: 35.999rem) {
    .safety > button:not(.icon) {
      flex: 1 1 0;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  }

  button {
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: var(--space-2) var(--space-3);
    color: var(--color-text);
    background: rgb(255 255 255 / 0.04);
    border: 1px solid transparent;
    border-radius: 999px;
    font-size: var(--font-size-sm);
    cursor: pointer;
    white-space: nowrap;
    transition:
      background-color 120ms ease,
      border-color 120ms ease,
      filter 120ms ease;
  }

  button:hover:not([aria-disabled='true']) {
    background: rgb(255 255 255 / 0.08);
  }

  /* Secondary: borderless inside the tray; pressed/expanded state keeps the accent border. */
  .bar button:not(.primary) {
    border-color: transparent;
  }

  .bar button[aria-expanded='true'] {
    border-color: var(--color-accent);
    background: var(--color-selected);
  }

  button.icon {
    display: grid;
    place-items: center;
    padding: 0;
    width: var(--target-min);
  }

  svg {
    width: 1.375rem;
    height: 1.375rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  button.icon[aria-pressed='true'] {
    border-color: var(--color-accent);
    background: var(--color-selected);
  }

  button.primary {
    min-height: calc(var(--target-min) + var(--space-2));
    padding-inline: var(--space-6);
    background: var(--color-accent-fill);
    border: 1px solid var(--color-accent);
    color: var(--color-on-accent);
    box-shadow: var(--glow-button);
    font-size: var(--font-size-lg);
    font-weight: var(--font-weight-strong);
  }

  button.primary:active:not([aria-disabled='true']) {
    filter: brightness(0.95);
  }

  button.primary:hover:not([aria-disabled='true']) {
    background: var(--color-accent-fill);
    filter: brightness(1.08);
  }

  button[aria-disabled='true'] {
    opacity: 0.45;
    cursor: not-allowed;
    box-shadow: none;
  }

  button.primary[aria-disabled='true'] {
    background: var(--color-selected);
    border-color: var(--color-border);
    color: var(--color-text-muted);
    opacity: 0.8;
  }

  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  /* Report and block steps: a strip directly above the bar; scrolls inside so the stage stays visible. */
  .step {
    grid-area: step;
    display: grid;
    gap: var(--space-2);
    margin: 0 var(--space-3);
    padding: var(--space-3);
    max-height: 40vh;
    max-height: 40dvh;
    overflow-y: auto;
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--panel-radius);
    min-width: 0;
  }

  legend {
    float: left;
    width: 100%;
    padding: 0;
    font-weight: var(--font-weight-strong);
  }

  .reasons {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr));
    column-gap: var(--space-3);
  }

  .reason {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--target-min);
    cursor: pointer;
  }

  .reason input {
    width: 1.25rem;
    height: 1.25rem;
    margin: 0;
    flex: none;
    accent-color: var(--color-accent);
  }

  .reason input:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .hint {
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .step button {
    border-color: var(--color-border);
  }

  .step button.primary {
    border-color: var(--color-accent);
    min-height: var(--target-min);
    font-size: var(--font-size-md);
    padding-inline: var(--space-5);
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
    border: 0;
  }
</style>
