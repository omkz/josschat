<!--
  Lobby_Chat_View body, mounted only after the Adult_Attestation gate (R4.1).
  One continuous view: local preview, Remote_Video and the chat controls.

  Reuses the M1 Playground session (camera, tracking, Render_Engine) with the
  same `bindPageLifecycle` and `{#key}` canvas/render-retry pattern as
  Playground.svelte. The chat controller runs on the session's Render_Engine
  (lobbySession.ts). Frames, landmarks, media streams and sessions never enter
  Svelte reactive state; only UI snapshots do (R14.3).
-->
<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { CameraError, CameraState } from '../../engines/camera/cameraController';
  import type { ChatUiState } from '../../engines/rtc/chatController';
  import type { RenderErrorReason } from '../../engines/render/webgl';
  import type { AuthClient } from '../auth/authClient';
  import { describeCameraStatus } from '../playground/cameraStatus';
  import { describeCaptureStatus, LOOP_ERROR_MESSAGE } from '../playground/captureStatus';
  import { describeRenderError, RENDER_RETRY_LABEL } from '../playground/announcer';
  import { DEFAULT_ACTIVE_EFFECT, type ActiveEffectId } from '../playground/effects';
  import EffectPicker from '../playground/EffectPicker.svelte';
  import type { OrchestratorSnapshot } from '../playground/orchestrator';
  import { bindPageLifecycle } from '../playground/playgroundSession';
  import ChatControls from './ChatControls.svelte';
  import { PAUSED_IN_MATCH_NOTICE, remotePlaceholder, SIGN_OUT_FAILED, SIGNED_OUT_MESSAGE } from './chatText';
  import { createLobbySession, type LobbySession, type LobbySessionFactory } from './lobbySession';
  import RemoteVideo from './RemoteVideo.svelte';

  interface Props {
    auth: Pick<AuthClient, 'signOut'>;
    /** Signed-in Tester's own email. The partner is never named. */
    email: string;
    /** Focus the heading on mount (the gate was just confirmed). */
    focusHeading?: boolean;
    /** Builds the Playground session and the chat controller. Injected in tests. */
    createLobby?: LobbySessionFactory;
    /** Opens the Login_View. */
    navigate?: (path: '/login') => void;
  }

  let {
    auth,
    email,
    focusHeading = false,
    createLobby = createLobbySession,
    navigate = (path) => window.location.assign(path),
  }: Props = $props();

  function makeLobby(activeEffect: ActiveEffectId): LobbySession {
    return createLobby({
      activeEffect,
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
      getVideo: () => videoEl,
      getCanvas: () => canvasEl,
      onVisualsError: () => {
        renderError = 'renderer-init-failed';
      },
      // Deferred: the controller calls this from inside its own effect run.
      onSignedOut: () => queueMicrotask(handleRevoked),
    });
  }

  // Raw state: replaced only on a back/forward-cache restore, never proxied.
  let lobby = $state.raw<LobbySession>(untrack(() => makeLobby(DEFAULT_ACTIVE_EFFECT)));

  let cameraState = $state<CameraState>('idle');
  let cameraError = $state<CameraError | null>(null);
  let loop = $state.raw<OrchestratorSnapshot>(untrack(() => lobby.playground.getSnapshot()));
  let ui = $state.raw<ChatUiState>(untrack(() => lobby.controller.snapshot));
  let renderError = $state<RenderErrorReason | null>(null);
  let renderRecovering = $state(false);
  let canvasGeneration = $state(0);
  let videoEl = $state<HTMLVideoElement | null>(null);
  let canvasEl = $state<HTMLCanvasElement | null>(null);

  let signedOut = $state(false);
  let signingOut = $state(false);
  let signOutError = $state(false);
  let politeText = $state('');
  let assertiveText = $state('');

  const camera = $derived(describeCaptureStatus(describeCameraStatus(cameraState, cameraError), cameraState, loop.phase));
  const compositeVisible = $derived(
    cameraState === 'active' && renderError === null && !renderRecovering && loop.phase !== 'idle' && loop.phase !== 'disposed',
  );
  const renderErrorMessage = $derived(renderError === null ? null : describeRenderError(renderError));
  const showRenderRetry = $derived(renderError === 'context-lost');
  // M1 error state: the partner keeps hearing the Tester (R10.5); the boundary sends a blank picture.
  const localVideoFailed = $derived(renderError !== null || loop.phase === 'error' || camera.tone === 'error');
  const connected = $derived(ui.kind === 'connected');

  let disposed = false;
  function disposeLobby(): void {
    if (disposed) return;
    disposed = true;
    // Controller first (peer, socket, outgoing tracks), then camera, tracking and GPU objects.
    lobby.controller.dispose();
    lobby.playground.dispose();
  }

  function connectLobby(): () => void {
    const current = lobby;
    disposed = false;
    current.playground.connect();
    ui = current.controller.snapshot;
    const unsubscribe = current.controller.subscribe((next) => {
      ui = next;
    });
    current.controller.connect();
    return unsubscribe;
  }

  // Runs once after mount; `untrack` keeps state read inside from re-running it.
  $effect(() =>
    untrack(() => {
      let unsubscribe = connectLobby();
      const unbindPage = bindPageLifecycle(window, {
        onLeave: () => {
          unsubscribe();
          disposeLobby();
        },
        onRestore: () => {
          const effect = lobby.playground.getSnapshot().activeEffect;
          unsubscribe();
          disposeLobby();
          lobby = makeLobby(effect);
          loop = lobby.playground.getSnapshot();
          unsubscribe = connectLobby();
        },
      });
      return () => {
        unbindPage();
        unsubscribe();
        disposeLobby();
      };
    }),
  );

  $effect(() => {
    const video = videoEl;
    const playground = lobby.playground;
    untrack(() => playground.attachVideo(video));
  });

  // Live region (R13.6): re-announce identical texts by clearing first.
  $effect(() => {
    const announcement = ui.announcement;
    if (announcement === null) return;
    untrack(() => {
      if (announcement.politeness === 'assertive') {
        assertiveText = '';
        void tick().then(() => (assertiveText = announcement.text));
      } else {
        politeText = '';
        void tick().then(() => (politeText = announcement.text));
      }
    });
  });

  /** Start also turns the camera on, so the partner sees the composite (R10.2). */
  function start(): void {
    if (cameraState !== 'active' && cameraState !== 'requesting') lobby.playground.startCamera();
    lobby.controller.start();
  }

  async function retryRender(): Promise<void> {
    canvasGeneration += 1;
    await tick();
    lobby.playground.retryRender();
  }

  function handleRevoked(): void {
    signedOut = true;
    disposeLobby();
    navigate('/login');
  }

  async function signOut(): Promise<void> {
    if (signingOut || signedOut) return;
    signingOut = true;
    signOutError = false;
    const result = await auth.signOut();
    signingOut = false;
    if (result.kind !== 'ok') {
      signOutError = true;
      return;
    }
    signedOut = true;
    disposeLobby();
    navigate('/login');
  }

  function focusOnMount(node: HTMLElement): void {
    if (focusHeading) node.focus();
  }
</script>

<main class="lobby">
  <header>
    <h1 tabindex="-1" {@attach focusOnMount}>Lobby</h1>
    <div class="account">
      <span class="muted">Signed in as {email}</span>
      <button type="button" aria-disabled={signingOut || signedOut} onclick={signOut}>
        {signingOut ? 'Signing out…' : 'Sign out'}
      </button>
    </div>
  </header>

  <!-- One live region pair for chat state changes (R13.6); visible text has no live role. -->
  <p class="visually-hidden" role="status" aria-live="polite" aria-atomic="true" data-testid="chat-announcer-polite">
    {politeText}
  </p>
  <p class="visually-hidden" role="alert" aria-atomic="true" data-testid="chat-announcer-assertive">{assertiveText}</p>

  {#if signedOut}
    <p class="signed-out" role="status" data-testid="signed-out">{SIGNED_OUT_MESSAGE}</p>
  {/if}
  {#if signOutError}
    <p class="alert" role="alert">{SIGN_OUT_FAILED}</p>
  {/if}

  <div class="media">
    <RemoteVideo controller={lobby.controller} {connected} placeholder={remotePlaceholder(ui.kind)} />

    <section class="local" aria-label="Your camera preview">
      <!-- Composite_Canvas drawn unmirrored and sent unmirrored; mirrored for this preview by CSS only. -->
      {#key canvasGeneration}
        <canvas
          bind:this={canvasEl}
          class:visible={compositeVisible}
          data-composite-state={loop.compositeMayBeFrozen ? 'possibly-frozen' : 'live'}
          aria-hidden="true"
        ></canvas>
      {/key}
      <video bind:this={videoEl} class="source" muted playsinline autoplay aria-hidden="true"></video>
      {#if !compositeVisible}
        <p class="placeholder">{camera.stateLabel}</p>
      {/if}
    </section>
  </div>

  <div class="sidebar">
    <ChatControls {ui} controller={lobby.controller} onstart={start} />

    <section class="panel" aria-labelledby="camera-heading">
      <h2 id="camera-heading">Camera and effect</h2>
      <p class="status" data-tone={camera.tone}>
        <span class="visually-hidden">Camera state:</span>
        <span data-testid="camera-state">{camera.stateLabel}</span>. {camera.message}
      </p>

      {#if ui.inMatch && loop.compositeMayBeFrozen}
        <p class="notice" data-testid="paused-in-match">{PAUSED_IN_MATCH_NOTICE}</p>
      {/if}
      {#if loop.phase === 'error'}
        <p class="alert">{LOOP_ERROR_MESSAGE}</p>
      {/if}
      {#if renderErrorMessage !== null}
        <p class="alert" data-testid="render-error">{renderErrorMessage}</p>
      {/if}
      {#if localVideoFailed && ui.inMatch}
        <p class="notice">Your partner sees a blank picture but can still hear you.</p>
      {/if}

      <div class="row">
        {#if camera.primaryAction === 'retry'}
          <button type="button" onclick={() => lobby.playground.startCamera()}>Retry camera</button>
        {/if}
        {#if showRenderRetry}
          <button type="button" onclick={retryRender}>{RENDER_RETRY_LABEL}</button>
        {/if}
      </div>

      <EffectPicker activeEffect={loop.activeEffect} onselect={(effect) => lobby.playground.selectEffect(effect)} />
    </section>
  </div>
</main>

<style>
  .lobby {
    width: 100%;
    max-width: var(--layout-max-width);
    min-height: 100vh;
    min-height: 100dvh;
    margin-inline: auto;
    padding: var(--space-4);
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-areas:
      'header'
      'media'
      'sidebar';
    align-content: start;
    gap: var(--space-4);
  }

  /* Side by side from 1024px, stacked below (R13.8). */
  @media (min-width: 1024px) {
    .lobby {
      padding: var(--space-5);
      gap: var(--space-5);
      grid-template-columns: minmax(0, 1fr) var(--layout-sidebar-width);
      grid-template-areas:
        'header header'
        'media sidebar';
    }

    .media {
      position: sticky;
      top: var(--space-5);
      align-self: start;
    }
  }

  header {
    grid-area: header;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
  }

  h1 {
    font-size: var(--font-size-xl);
    font-weight: var(--font-weight-strong);
  }

  h1:focus {
    outline: none;
  }

  h1:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  h2 {
    font-size: var(--font-size-lg);
  }

  .account {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);
  }

  .muted {
    color: var(--color-text-muted);
  }

  .media {
    grid-area: media;
    display: grid;
    gap: var(--space-3);
    min-width: 0;
  }

  .local {
    position: relative;
    aspect-ratio: 4 / 3;
    width: min(100%, 20rem);
    justify-self: end;
    background: var(--color-preview-backdrop);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
    box-shadow: var(--glow-preview);
    overflow: hidden;
    display: grid;
    place-items: center;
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
    position: relative;
    color: var(--color-text-muted);
    padding: var(--space-3);
    text-align: center;
  }

  .sidebar {
    grid-area: sidebar;
    display: grid;
    gap: var(--space-4);
    align-content: start;
    min-width: 0;
  }

  .panel {
    display: grid;
    gap: var(--space-3);
    padding: var(--space-4);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-lg);
  }

  .status[data-tone='error'],
  .alert {
    color: var(--color-error);
  }

  .notice,
  .signed-out {
    color: var(--color-pending);
  }

  .row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .row:empty {
    display: none;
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

  button[aria-disabled='true'] {
    opacity: 0.55;
    cursor: not-allowed;
  }

  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  /* No motion in this view; keep any inherited transition off for Reduced_Motion. */
  @media (prefers-reduced-motion: reduce) {
    .lobby :global(*) {
      transition: none !important;
      animation: none !important;
    }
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
