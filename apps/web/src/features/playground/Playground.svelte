<script lang="ts">
  // Playground view. Engine wiring and the teardown path live in
  // playgroundSession.ts; this component creates the real engines, mirrors
  // UI-meaningful facts into runes and disposes the session on unmount and on
  // pagehide. Engines, frames, landmarks and effect state stay outside
  // reactive state.
  import { tick, untrack } from 'svelte';
  import { VIEW_PATHS } from '../../view';
  import { createCameraController, type CameraError, type CameraState } from '../../engines/camera/cameraController';
  import { createTrackingEngine } from '../../engines/tracking/trackingEngine';
  import { createRenderEngine } from '../../engines/render/renderEngine';
  import type { RenderErrorReason } from '../../engines/render/webgl';
  import { createGhostVisual } from '../../engines/render/effects/ghostVisual';
  import { createFireballVisual } from '../../engines/render/effects/fireballVisual';
  import { createShieldVisual } from '../../engines/render/effects/shieldVisual';
  import { describeCameraStatus } from './cameraStatus';
  import {
    canRetryTracking,
    describeCaptureStatus,
    describeTracking,
    EFFECT_LABELS,
    LOOP_ERROR_MESSAGE,
    RESUMED_NOTICE,
    STRUGGLING_NOTICE,
    TRACKING_ERROR_MESSAGE,
  } from './captureStatus';
  import {
    createPlaygroundOrchestrator,
    qualitySelectionOf,
    type OrchestratorSnapshot,
    type QualitySelection,
  } from './orchestrator';
  import { DEFAULT_ACTIVE_EFFECT, EFFECT_DEFINITIONS, EFFECT_IDS, type ActiveEffectId } from './effects';
  import { createEffectVisualSwitcher } from './effectVisuals';
  import FallbackControls from './FallbackControls.svelte';
  import GestureHint from './GestureHint.svelte';
  import {
    describeEffectStates,
    describeFallbackControls,
    type FallbackControlId,
    type RenderAvailability,
  } from './fallbackAvailability';
  import { bindPageLifecycle, createPlaygroundSession, type PlaygroundSession } from './playgroundSession';
  import DiagnosticsPanel from './diagnostics/DiagnosticsPanel.svelte';
  import DiagnosticsExportButton from './diagnostics/DiagnosticsExportButton.svelte';
  import QualitySelector from './diagnostics/QualitySelector.svelte';
  import {
    createAnnouncer,
    describeRenderError,
    RENDER_RECOVERING_MESSAGE,
    RENDER_RETRY_LABEL,
    type AnnouncerInput,
  } from './announcer';
  import { createReducedMotionSource, matchReducedMotion } from './reducedMotion';

  /** Creates a fresh, unconnected set of engines and the session that owns them. */
  function createSession(activeEffect: ActiveEffectId): PlaygroundSession {
    // One media query and one `change` listener per session (Requirement 14.6);
    // the session adds the listener on connect and removes it on dispose.
    const reducedMotion = createReducedMotionSource(matchReducedMotion(window));
    const camera = createCameraController();
    const tracking = createTrackingEngine();
    const render = createRenderEngine();
    // Only the Active_Effect's visuals are registered; a switch disposes the
    // previous Effect's GPU objects (Requirement 15.2).
    const visuals = createEffectVisualSwitcher(
      render,
      {
        ghost: [createGhostVisual],
        spell: [createFireballVisual, createShieldVisual],
      },
      () => {
        renderError = 'renderer-init-failed';
      },
    );
    const orchestrator = createPlaygroundOrchestrator({
      tracking,
      render,
      frames: {
        request: (callback) => window.requestAnimationFrame(callback),
        cancel: (handle) => window.cancelAnimationFrame(handle),
      },
      now: () => performance.now(),
      isPageHidden: () => document.hidden,
      reducedMotion: () => reducedMotion.current,
      activeEffect,
      visuals,
    });
    return createPlaygroundSession({
      engines: { camera, tracking, render, visuals, orchestrator },
      view: {
        onCamera(state, error) {
          cameraState = state;
          cameraError = error;
        },
        onLoop(snapshot) {
          loop = snapshot;
        },
        onRenderError(reason) {
          renderError = reason;
        },
        onRenderRecovering(recovering) {
          renderRecovering = recovering;
        },
      },
      document,
      getVideo: () => videoEl,
      getCanvas: () => canvasEl,
      reducedMotion,
      onTeardownError: (step, cause) => console.error(`Playground teardown step "${step}" failed`, cause),
    });
  }

  // Plain variable: replaced only when the page returns from the back/forward cache.
  let session = createSession(DEFAULT_ACTIVE_EFFECT);

  let cameraState = $state<CameraState>('idle');
  let cameraError = $state<CameraError | null>(null);
  let loop = $state.raw<OrchestratorSnapshot>(session.getSnapshot());
  let renderError = $state<RenderErrorReason | null>(null);
  // WebGL context lost, restore pending (Requirement 6.8).
  let renderRecovering = $state(false);
  // Bumped by the render retry so the {#key} block creates a fresh canvas: a
  // canvas whose context stayed lost cannot produce a working context again.
  let canvasGeneration = $state(0);
  let videoEl = $state<HTMLVideoElement | null>(null);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  let controlsEl = $state<HTMLElement | null>(null);
  let statusEl = $state<HTMLElement | null>(null);
  let effectPickerEl = $state<HTMLFieldSetElement | null>(null);

  const status = $derived(
    describeCaptureStatus(describeCameraStatus(cameraState, cameraError), cameraState, loop.phase),
  );
  const trackingLine = $derived(describeTracking(loop));
  const compositeVisible = $derived(
    cameraState === 'active' &&
      renderError === null &&
      !renderRecovering &&
      loop.phase !== 'idle' &&
      loop.phase !== 'disposed',
  );
  const renderAvailability = $derived<RenderAvailability>(
    renderRecovering ? 'recovering' : renderError !== null ? 'failed' : 'ok',
  );
  // Fallback_Controls: camera/loop/render gate over the reducer validity in the snapshot (Requirements 6.8, 11.3, 11.4).
  const fallbackControls = $derived(
    describeFallbackControls(loop.fallback, cameraState, loop.phase, renderAvailability),
  );
  // Retry control after a failed context restore (Requirement 6.8).
  const showRenderRetry = $derived(renderError === 'context-lost');
  const effectStateLine = $derived(describeEffectStates(loop.activeEffect, loop.effectStates));
  const renderErrorMessage = $derived(renderError === null ? null : describeRenderError(renderError));
  // Tracking-stage failure (Requirement 15.4): rendering and the Fallback_Controls keep running.
  const trackingFailed = $derived(loop.error?.component === 'tracking');
  // Retry control for a model-load error (Requirement 4.9) or a tracking failure (Requirement 15.4).
  const showTrackingRetry = $derived(canRetryTracking(cameraState, loop));

  // Live regions (Requirement 14.8). The announcer decides the text; this view
  // owns its one recheck timer for the tracking debounce.
  const announcer = createAnnouncer();
  let politeAnnouncement = $state('');
  let assertiveAnnouncement = $state('');
  let announceTimer: ReturnType<typeof setTimeout> | null = null;

  function clearAnnounceTimer(): void {
    if (announceTimer !== null) clearTimeout(announceTimer);
    announceTimer = null;
  }

  function announce(input: AnnouncerInput): void {
    clearAnnounceTimer();
    const result = announcer.step(input, performance.now());
    if (result.polite !== null) politeAnnouncement = result.polite;
    if (result.assertive !== null) assertiveAnnouncement = result.assertive;
    if (result.recheckAtMs !== null) {
      const delay = Math.max(0, result.recheckAtMs - performance.now());
      announceTimer = setTimeout(() => announce(input), delay);
    }
  }

  // Runs on camera, render-error and snapshot changes; snapshots are replaced
  // only when a UI-meaningful field changes, never per frame.
  $effect(() => {
    const input: AnnouncerInput = {
      cameraState,
      cameraError,
      phase: loop.phase,
      activeEffect: loop.activeEffect,
      models: loop.models,
      tracked: loop.tracked,
      renderError,
      renderRecovering,
      failedModels: loop.failedModels,
      trackingFailed: loop.error?.component === 'tracking',
      deviceStruggling: loop.deviceStruggling,
    };
    untrack(() => announce(input));
    return clearAnnounceTimer;
  });

  // Runs once after mount. `untrack` keeps state read inside `connect` (the
  // bound elements) from re-running this effect, which would dispose the session.
  $effect(() =>
    untrack(() => {
      session.connect();
      // pagehide instead of beforeunload (see playgroundSession.ts): every
      // leave releases everything; a back/forward-cache restore builds a
      // fresh, idle session with the same Active_Effect.
      const unbindPage = bindPageLifecycle(window, {
        onLeave: () => session.dispose(),
        onRestore: () => {
          const effect = session.getSnapshot().activeEffect;
          session.dispose();
          session = createSession(effect);
          session.connect();
        },
      });
      return () => {
        unbindPage();
        session.dispose();
      };
    }),
  );

  // The <video> is the hidden source for tracking and the composite texture.
  $effect(() => {
    const video = videoEl;
    untrack(() => session.attachVideo(video));
  });

  /** Clicking a control can remove it; keep keyboard focus inside the panel. */
  async function keepFocus(): Promise<void> {
    await tick();
    const active = document.activeElement;
    if (active && active !== document.body && controlsEl?.contains(active)) return;
    const next = controlsEl?.querySelector<HTMLButtonElement>('button');
    (next ?? statusEl)?.focus();
  }

  function startCamera(): void {
    session.startCamera();
    void keepFocus();
  }

  function stopCamera(): void {
    session.stopCamera();
    void keepFocus();
  }

  /** Effect picker change (Requirements 7.2, 7.3); the snapshot mirrors the result. */
  function selectEffect(effect: ActiveEffectId): void {
    session.selectEffect(effect);
    void syncEffectPicker();
  }

  /**
   * `checked` is a one-way mirror of the snapshot. If a selection is not
   * applied (session disposed), the snapshot does not change and Svelte would
   * leave the user's click checked, so restore the radios to the real
   * Active_Effect.
   */
  async function syncEffectPicker(): Promise<void> {
    await tick();
    const active = loop.activeEffect;
    for (const input of effectPickerEl?.querySelectorAll<HTMLInputElement>('input[type="radio"]') ?? []) {
      input.checked = input.value === active;
    }
  }

  /** Same Action_Reducer entry point as gestures (Requirement 11.7); the snapshot mirrors the result. */
  function activateFallback(id: FallbackControlId): void {
    session.dispatchFallback(id);
  }

  function retryTracking(): void {
    session.retryTracking();
    void keepFocus();
  }

  /**
   * Re-initializes rendering on a fresh canvas without restarting the camera
   * (Requirement 6.8). The {#key} block replaces the canvas element; the
   * session then initializes the Render_Engine on it, which releases the old
   * renderer and its listeners.
   */
  async function retryRender(): Promise<void> {
    canvasGeneration += 1;
    await tick();
    session.retryRender();
    void keepFocus();
  }

  function dismissNotice(): void {
    session.dismissPausedNotice();
    void keepFocus();
  }

  /** Manual Quality_Tier or Automatic (Requirement 13.7); camera, gestures and effects continue (13.5). */
  function selectQuality(selection: QualitySelection): void {
    session.selectQuality(selection);
  }
  function dismissStrugglingNotice(): void {
    session.dismissStrugglingNotice();
    void keepFocus();
  }
</script>

<main class="playground">
  <header>
    <h1>Playground</h1>
    <a href={VIEW_PATHS.landing}>Back to start</a>
  </header>

  <section class="preview" aria-label="Camera preview">
    <!-- Composite_Canvas, drawn unmirrored; mirrored and scaled through CSS only (Requirements 3.1, 3.5, 3.8). -->
    {#key canvasGeneration}
      <canvas
        bind:this={canvasEl}
        class:visible={compositeVisible}
        data-composite-state={loop.compositeMayBeFrozen ? 'possibly-frozen' : 'live'}
        aria-hidden="true"
      ></canvas>
    {/key}
    <!-- Hidden source for tracking and the composite; never shown directly. -->
    <video bind:this={videoEl} class="source" muted playsinline autoplay aria-hidden="true"></video>
    {#if !compositeVisible}
      <p class="placeholder">Camera preview appears here.</p>
    {:else if loop.phase === 'paused'}
      <p class="badge">Paused</p>
    {/if}
  </section>

  <!-- Control panel: stacked below the Preview under 1024px, beside it from 1024px (Requirements 14.1, 14.2). -->
  <div class="sidebar">
    <section class="panel" aria-labelledby="effect-heading">
      <h2 id="effect-heading">Effect</h2>
      <!-- Native radio group: Tab reaches the group, arrow keys move and select (Requirement 7.6). -->
      <fieldset class="effect-picker" bind:this={effectPickerEl}>
        <legend class="visually-hidden">Choose one effect</legend>
        {#each EFFECT_IDS as id (id)}
          {@const effect = EFFECT_DEFINITIONS[id]}
          <label class="effect-option">
            <input
              type="radio"
              name="active-effect"
              value={id}
              checked={loop.activeEffect === id}
              aria-labelledby="effect-label-{id}"
              aria-describedby="effect-description-{id}"
              onchange={() => selectEffect(id)}
            />
            <!-- Name from the label only; the description is the accessible description, not part of the name. -->
            <span class="effect-text">
              <span class="effect-label" id="effect-label-{id}">{effect.label}</span>
              <span class="effect-description" id="effect-description-{id}">{effect.description}</span>
            </span>
          </label>
        {/each}
      </fieldset>
    </section>

    <GestureHint effect={loop.activeEffect} />

    <FallbackControls controls={fallbackControls} stateLine={effectStateLine} onactivate={activateFallback} />

    <section class="panel" aria-labelledby="camera-heading">
      <h2 id="camera-heading">Camera</h2>
      <div class="status" data-tone={status.tone} tabindex="-1" bind:this={statusEl}>
        <p class="state">
          <span class="state-dot" aria-hidden="true"></span>
          <span class="visually-hidden">Camera state:</span>
          <span data-testid="camera-state">{status.stateLabel}</span>
        </p>
        <p class="message">{status.message}</p>
      </div>
      <!--
        Live regions (Requirement 14.8), always rendered so they exist before
        their content changes. Text comes from announcer.ts; the visible
        status, notice and error elements have no live role of their own.
      -->
      <p class="visually-hidden" role="status" aria-live="polite" aria-atomic="true" data-testid="announcer-polite">
        {politeAnnouncement}
      </p>
      <p class="visually-hidden" role="alert" aria-atomic="true" data-testid="announcer-assertive">
        {assertiveAnnouncement}
      </p>

      {#if cameraState === 'active' && loop.pausedNotice}
        <div class="notice">
          <p id="paused-notice-text">{RESUMED_NOTICE}</p>
          <button type="button" aria-describedby="paused-notice-text" onclick={dismissNotice}>Dismiss notice</button>
        </div>
      {/if}

      <!-- Requirement 13.6: lowest Quality_Tier and FPS still below the degrade threshold. Clears itself when the condition ends. -->
      {#if cameraState === 'active' && loop.strugglingNotice}
        <div class="notice" data-testid="struggling-notice">
          <p id="struggling-notice-text">{STRUGGLING_NOTICE}</p>
          <button type="button" aria-describedby="struggling-notice-text" onclick={dismissStrugglingNotice}>
            Dismiss notice
          </button>
        </div>
      {/if}

      {#if loop.phase === 'error'}
        <p class="alert">{LOOP_ERROR_MESSAGE}</p>
      {:else if cameraState === 'active' && trackingFailed}
        <p class="alert">{TRACKING_ERROR_MESSAGE}</p>
      {/if}
      {#if renderErrorMessage !== null}
        <p class="alert" data-testid="render-error">{renderErrorMessage}</p>
      {:else if renderRecovering}
        <p class="alert" data-testid="render-recovering">{RENDER_RECOVERING_MESSAGE}</p>
      {/if}

      {#if trackingLine !== null}
        <p class="tracking" data-testid="tracking-state">
          Effect: {EFFECT_LABELS[loop.activeEffect]}. {trackingLine}
        </p>
      {/if}

      <div class="controls" bind:this={controlsEl}>
        {#if status.primaryAction === 'start'}
          <button type="button" class="primary" onclick={startCamera}>Start camera</button>
        {:else if status.primaryAction === 'retry'}
          <button type="button" class="primary" onclick={startCamera}>Retry camera</button>
        {/if}
        {#if showTrackingRetry}
          <button type="button" onclick={retryTracking}>
            {trackingFailed ? 'Restart tracking' : 'Retry loading models'}
          </button>
        {/if}
        {#if showRenderRetry}
          <button type="button" onclick={retryRender}>{RENDER_RETRY_LABEL}</button>
        {/if}
        {#if status.canStop}
          <button type="button" onclick={stopCamera}>
            {cameraState === 'requesting' ? 'Cancel camera request' : 'Stop camera'}
          </button>
        {/if}
      </div>
    </section>
    <!-- Reads through the current session; `session` is replaced on a back/forward-cache restore. -->
    <DiagnosticsPanel read={() => session.readDiagnostics()}>
      {#snippet controls()}
        <QualitySelector value={qualitySelectionOf(loop)} onSelect={selectQuality} />
      {/snippet}
      {#snippet actions()}
        <DiagnosticsExportButton read={() => session.readDiagnostics()} readHistory={() => session.readDiagnosticsHistory()} />
      {/snippet}
    </DiagnosticsPanel>
  </div>
</main>

<style>
  /*
   * Layout (Requirements 14.1, 14.2, 14.10). CSS only: orientation and
   * viewport changes reflow these rules without touching the camera, the
   * <video> or the Composite_Canvas element.
   *
   * The Preview box keeps the camera's 4:3 aspect (640 x 480 ideal request)
   * and its width is capped so its height never exceeds the viewport minus
   * the page chrome above it, so the whole Preview is visible without
   * scrolling. svh (small viewport height, browser UI shown) is the worst
   * case on mobile; vh is the fallback for browsers without it. The canvas
   * drawing-buffer size is set by Render_Engine and is independent of this
   * CSS box; object-fit: contain letterboxes any other camera aspect.
   */
  .playground {
    --pg-pad: var(--space-4);
    --pg-gap: var(--space-4);
    --pg-header-h: var(--target-min);
    /* Viewport height left for the Preview: top padding, header, gap and bottom padding. */
    --pg-preview-max-h: calc(100vh - var(--pg-header-h) - 2 * var(--pg-pad) - var(--pg-gap));
    width: 100%;
    max-width: var(--layout-max-width);
    min-height: 100vh;
    min-height: 100dvh;
    margin-inline: auto;
    padding: var(--pg-pad);
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas:
      'header'
      'preview'
      'sidebar';
    align-content: start;
    gap: var(--pg-gap);
  }

  @supports (height: 100svh) {
    .playground {
      --pg-preview-max-h: calc(100svh - var(--pg-header-h) - 2 * var(--pg-pad) - var(--pg-gap));
    }
  }

  header {
    grid-area: header;
    min-height: var(--pg-header-h);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
  }

  h1 {
    font-size: var(--font-size-xl);
    font-weight: var(--font-weight-strong);
    letter-spacing: 0.01em;
  }

  h2 {
    font-size: var(--font-size-lg);
  }

  header a {
    display: inline-flex;
    align-items: center;
    min-height: var(--target-min);
  }

  .preview {
    grid-area: preview;
    justify-self: center;
    position: relative;
    aspect-ratio: 4 / 3;
    width: min(100%, calc(var(--pg-preview-max-h) * 4 / 3));
    background: var(--color-preview-backdrop);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    box-shadow: var(--glow-preview);
    overflow: hidden;
    display: grid;
    place-items: center;
  }

  .sidebar {
    grid-area: sidebar;
    display: grid;
    gap: var(--pg-gap);
    align-content: start;
    min-width: 0;
  }

  /* Wide layout: Preview and control panel side by side (Requirement 14.1). */
  @media (min-width: 1024px) {
    .playground {
      --pg-pad: var(--space-5);
      --pg-gap: var(--space-5);
      grid-template-columns: minmax(0, 1fr) var(--layout-sidebar-width);
      grid-template-areas:
        'header header'
        'preview sidebar';
    }

    .preview {
      position: sticky;
      top: var(--pg-pad);
      align-self: start;
    }
  }

  canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    transform: scaleX(-1);
    visibility: hidden;
  }

  canvas.visible {
    visibility: visible;
  }

  /* Kept in layout (not display: none) so the browser keeps decoding frames. */
  video.source {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
  }

  .placeholder {
    color: var(--color-text-muted);
    padding: var(--space-4);
    text-align: center;
  }

  .badge {
    position: absolute;
    top: var(--space-2);
    left: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--color-bg);
    color: var(--color-pending);
    font-weight: var(--font-weight-strong);
  }

  .panel {
    display: grid;
    gap: var(--space-3);
    align-content: start;
    padding: var(--space-4);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
  }

  .status {
    --tone: var(--color-text-muted);
    border-left: 3px solid var(--tone);
    padding-left: var(--space-3);
    outline: none;
  }

  .status:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-accent);
    outline-offset: var(--focus-ring-offset);
  }

  .status[data-tone='ok'] {
    --tone: var(--color-ok);
  }

  .status[data-tone='pending'] {
    --tone: var(--color-pending);
  }

  .status[data-tone='error'] {
    --tone: var(--color-error);
  }

  .state {
    display: flex;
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

  .message,
  .tracking {
    color: var(--color-text-muted);
  }

  .message {
    margin-top: var(--space-1);
  }

  .notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-pending);
    border-radius: var(--radius-md);
  }

  .alert {
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-error);
    border-radius: var(--radius-md);
    color: var(--color-error);
  }

  .effect-picker {
    display: grid;
    gap: var(--space-2);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }

  .effect-option {
    display: flex;
    align-items: flex-start;
    gap: var(--space-3);
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
  }

  .effect-option:has(input:checked) {
    border-color: var(--color-accent);
    background: var(--color-selected);
  }

  /*
   * Token-styled radio (Requirement 14.9) instead of the browser default, so
   * the boundary colour is a known token: --color-border on --color-surface
   * when unchecked, --color-accent on --color-selected when checked. Still a
   * native radio input, so keyboard behaviour and semantics are unchanged.
   */
  .effect-option input {
    appearance: none;
    display: grid;
    place-content: center;
    width: 1.25rem;
    height: 1.25rem;
    margin: 0.1rem 0 0;
    flex: none;
    border: 2px solid var(--color-border);
    border-radius: 50%;
    background: transparent;
    cursor: pointer;
  }

  .effect-option input::before {
    content: '';
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--color-accent);
    transform: scale(0);
  }

  .effect-option input:checked {
    border-color: var(--color-accent);
  }

  .effect-option input:checked::before {
    transform: scale(1);
  }

  /*
   * Focus ring on the whole option card, which is the visible click target;
   * the 2px offset gap shows the panel surface. Fallback ring on the radio
   * itself where :has() is unsupported.
   */
  .effect-option input:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  @supports selector(:has(*)) {
    .effect-option:has(input:focus-visible) {
      outline: var(--focus-ring-width) solid var(--focus-ring-color);
      outline-offset: var(--focus-ring-offset);
    }

    .effect-option input:focus-visible {
      outline: none;
    }
  }

  /* Forced colours (Windows High Contrast): use the system radio, which follows the user's palette. */
  @media (forced-colors: active) {
    .effect-option input {
      appearance: auto;
      border: 0;
    }

    .effect-option input::before {
      content: none;
    }
  }

  .effect-text {
    display: grid;
    gap: 0.15rem;
  }

  .effect-label {
    font-weight: var(--font-weight-strong);
  }

  .effect-description {
    color: var(--color-text-muted);
  }

  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  button {
    min-height: var(--target-min);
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

  button:focus-visible,
  a:focus-visible {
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
