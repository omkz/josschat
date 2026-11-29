<script lang="ts">
  // Chat controls of the Lobby_Chat_View (R9.8, R10.5, R11.5, R12.3, R12.7,
  // R13.3). Presentational: availability comes from the controller snapshot
  // (`controlsFor` in chatMachine.ts) and every activation calls the
  // controller.
  //
  // Disabled pattern (same as the M1 Fallback_Controls): unavailable controls
  // use `aria-disabled="true"` instead of the native `disabled` attribute, so
  // they stay in the tab order and a control that becomes unavailable after
  // activation (Start, for example) keeps keyboard focus. Click handlers ignore
  // activation while unavailable, and the chat machine rejects it as well.
  //
  // The partner is never named: report and block target the Match by its
  // Match_ID only, inside the controller (R12.6, R15.4).
  import { REPORT_REASONS, type ReportReason } from '@josschat/shared';
  import type { ChatUiState } from '../../engines/rtc/chatController';
  import {
    describeMic,
    describeMicError,
    describeOutgoingVideo,
    formatElapsed,
    REPORT_NOTE,
    REPORT_REASON_LABELS,
  } from './chatText';
  import type { ChatControlTarget } from './lobbySession';

  interface Props {
    ui: ChatUiState;
    controller: ChatControlTarget;
    /** Called instead of `controller.start()`; the view also starts the camera. Defaults to `controller.start()`. */
    onstart?: () => void;
  }

  let { ui, controller, onstart }: Props = $props();

  type Disclosure = 'report' | 'block' | null;
  let disclosure = $state<Disclosure>(null);
  let reason = $state<ReportReason | null>(null);

  const controls = $derived(ui.controls);
  const micLine = $derived(describeMic(ui.media));
  const videoLine = $derived(describeOutgoingVideo(ui.media));
  const micError = $derived(describeMicError(ui.media));
  const canRetryMic = $derived(ui.media.active && micError !== null);
  const reportEnabled = $derived(controls.report && ui.moderationPending === null);
  const blockEnabled = $derived(controls.block && ui.moderationPending === null);
  // The report/block target is the Current_Match, else the previous one (R12.9).
  const targetLabel = $derived(ui.inMatch ? 'partner' : 'previous partner');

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

<section class="chat-controls panel" aria-labelledby="chat-heading" data-testid="chat-controls">
  <h2 id="chat-heading" class="visually-hidden">Chat controls</h2>

  <!-- Current Chat_State in text at all times (R13.3). The live region lives in the view. -->
  <div class="state" data-kind={ui.kind}>
    <p class="state-line">
      <span class="state-dot" aria-hidden="true"></span>
      <span class="visually-hidden">Chat state:</span>
      <span data-testid="chat-state">{ui.label}</span>
      {#if ui.kind === 'searching'}
        <span class="elapsed" data-testid="search-elapsed">
          <span class="visually-hidden">Searching for</span>
          {formatElapsed(ui.searchElapsedMs)}
        </span>
      {/if}
    </p>
    {#if ui.notice !== null}
      <p class="notice" data-tone={ui.notice.tone} data-testid="chat-notice">{ui.notice.text}</p>
    {/if}
  </div>

  <div class="row" role="group" aria-label="Matchmaking">
    <button type="button" class="primary" aria-disabled={!controls.start} onclick={when(() => controls.start, start)}>
      Start
    </button>
    <button type="button" aria-disabled={!controls.next} onclick={when(() => controls.next, () => controller.next())}>
      Next
    </button>
    <button type="button" aria-disabled={!controls.stop} onclick={when(() => controls.stop, () => controller.stop())}>
      Stop
    </button>
    {#if controls.reconnect}
      <button type="button" class="primary" onclick={() => controller.reconnect()}>Reconnect here</button>
    {/if}
  </div>

  <div class="row" role="group" aria-label="Your microphone and camera">
    <button
      type="button"
      aria-pressed={ui.media.muted}
      aria-disabled={!controls.mute}
      onclick={when(() => controls.mute, () => controller.setMuted(!ui.media.muted))}
    >
      {ui.media.muted ? 'Unmute' : 'Mute'}
    </button>
    <button
      type="button"
      aria-pressed={ui.media.cameraOff}
      aria-disabled={!controls.camera}
      onclick={when(() => controls.camera, () => void controller.setCameraOff(!ui.media.cameraOff))}
    >
      {ui.media.cameraOff ? 'Turn camera on' : 'Turn camera off'}
    </button>
  </div>

  <!-- Microphone and camera state at all times (R11.5). -->
  <ul class="media-status">
    <li data-tone={micLine.tone} data-testid="mic-state">{micLine.label}</li>
    <li data-tone={videoLine.tone} data-testid="video-state">{videoLine.label}</li>
  </ul>

  {#if micError !== null}
    <div class="alert" data-testid="mic-error">
      <p id="mic-error-text">{micError}</p>
      <button
        type="button"
        aria-describedby="mic-error-text"
        aria-disabled={!canRetryMic}
        onclick={when(() => canRetryMic, () => void controller.retryMic())}
      >
        Retry microphone
      </button>
    </div>
  {/if}

  <div class="row" role="group" aria-label="Safety">
    <button
      type="button"
      aria-disabled={!reportEnabled}
      aria-expanded={openStep === 'report'}
      onclick={when(() => reportEnabled, () => toggleDisclosure('report'))}
    >
      {ui.moderationPending === 'report' ? 'Sending report…' : `Report ${targetLabel}`}
    </button>
    <button
      type="button"
      aria-disabled={!blockEnabled}
      aria-expanded={openStep === 'block'}
      onclick={when(() => blockEnabled, () => toggleDisclosure('block'))}
    >
      {ui.moderationPending === 'block' ? 'Blocking…' : `Block ${targetLabel}`}
    </button>
  </div>

  {#if openStep === 'report'}
    <fieldset class="step" id="report-step">
      <legend>Why are you reporting your {targetLabel}?</legend>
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

  <!-- Privacy_Mode indicator and toggle; changeable only in idle (R9.8). -->
  <div class="privacy">
    <button
      type="button"
      role="switch"
      aria-checked={ui.privacyMode}
      aria-disabled={!controls.privacy}
      aria-describedby="privacy-hint"
      onclick={when(() => controls.privacy, () => controller.setPrivacy(!ui.privacyMode))}
    >
      Privacy mode: {ui.privacyMode ? 'on' : 'off'}
    </button>
    <p class="hint" id="privacy-hint" data-testid="privacy-state">
      {ui.privacyMode
        ? 'Relay only: your partner does not see your IP address. Connecting may take longer.'
        : 'Direct connections allowed when possible.'}
      {#if !controls.privacy}You can change this only when you are not searching or chatting.{/if}
    </p>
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

  .state {
    --tone: var(--color-text-muted);
    border-left: 3px solid var(--tone);
    padding-left: var(--space-3);
    display: grid;
    gap: var(--space-1);
  }

  .state[data-kind='searching'],
  .state[data-kind='connecting'],
  .state[data-kind='reconnecting'] {
    --tone: var(--color-pending);
  }

  .state[data-kind='connected'] {
    --tone: var(--color-ok);
  }

  .state[data-kind='error'],
  .state[data-kind='replaced'] {
    --tone: var(--color-error);
  }

  .state-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-weight: var(--font-weight-strong);
  }

  .state-dot {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 50%;
    background: var(--tone);
  }

  .elapsed {
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .notice {
    color: var(--color-text-muted);
  }

  .notice[data-tone='error'] {
    color: var(--color-error);
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .media-status {
    display: grid;
    gap: var(--space-1);
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }

  .media-status li[data-tone='error'] {
    color: var(--color-error);
  }

  .alert {
    display: grid;
    gap: var(--space-2);
    justify-items: start;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-error);
    border-radius: var(--radius-md);
    color: var(--color-error);
  }

  .step {
    display: grid;
    gap: var(--space-2);
    margin: 0;
    padding: var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    min-width: 0;
  }

  legend {
    padding: 0 var(--space-1);
    font-weight: var(--font-weight-strong);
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

  .privacy {
    display: grid;
    gap: var(--space-1);
    justify-items: start;
  }

  button {
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: var(--space-2) var(--space-4);
    color: var(--color-text);
    background: transparent;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
  }

  button.primary {
    background: var(--color-accent);
    border-color: var(--color-accent);
    color: var(--color-on-accent);
    font-weight: var(--font-weight-strong);
  }

  button[aria-pressed='true'],
  button[aria-checked='true'] {
    border-color: var(--color-accent);
    background: var(--color-selected);
  }

  button[aria-disabled='true'] {
    opacity: 0.55;
    cursor: not-allowed;
  }

  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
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
