<!--
  Home_View (M2.5 R2, R4 to R8). One screen: Brand_Header with the
  Connection_Status, the split Video_Stage (Remote_Panel, Local_Panel), the
  Control_Bar and a Secondary_Panel that is closed by default.

  Reuses the M1 Playground session (camera, tracking, Render_Engine) with the
  same `bindPageLifecycle` and `{#key}` canvas/render-retry pattern as
  Playground.svelte. Frames, landmarks, media streams and sessions never enter
  Svelte reactive state; only UI snapshots do (M2 R14.3).

  Tester_Mode (mounted only after the Adult_Attestation gate, M2 R4.1) runs
  the chat controller on the session's Render_Engine (lobbySession.ts).
  Guest_Mode builds only the Playground session, so no chat controller,
  Signaling_Socket, Peer_Connection or microphone request exists (M2.5 R2.2).
  Its Control_Bar maps the camera control to the local preview and Start to
  the Login_View; every chat control is unavailable.
-->
<script lang="ts">
  import { createFireballSound } from './fireballSound.svelte';
  import ImpactMedia from './ImpactMedia.svelte';
  import ChatPanel from './ChatPanel.svelte';
  import { IDLE_TEXT_CHAT } from '../../engines/rtc/textChat';
  import FaceFilterPicker from '../playground/FaceFilterPicker.svelte';
  import { DEFAULT_FACE_FILTER, describeFaceFilterStatus, type FaceFilterId } from '../playground/faceFilters';
  import { tick, untrack, type Snippet } from 'svelte';
  import type { CameraError, CameraState } from '../../engines/camera/cameraController';
  import { IDLE_INTERACTION, NO_IMPACT_KEYS, type ChatController, type ChatUiState } from '../../engines/rtc/chatController';
  import type { RenderErrorReason } from '../../engines/render/webgl';
  import BrandHeader from '../../shared/components/BrandHeader.svelte';
  import type { AuthClient } from '../auth/authClient';
  import { describeCameraStatus } from '../playground/cameraStatus';
  import { describeCaptureStatus, LOOP_ERROR_MESSAGE } from '../playground/captureStatus';
  import { describeRenderError, RENDER_RETRY_LABEL } from '../playground/announcer';
  import { HOME_DEFAULT_EFFECT, type ActiveEffectId } from '../playground/effects';
  import type { OrchestratorSnapshot } from '../playground/orchestrator';
  import { bindPageLifecycle } from '../playground/playgroundSession';
  import { defaultGestureTracking } from '../playground/trackingPreference';
  import ChatControls from './ChatControls.svelte';
  import {
    describeMic,
    describeMicError,
    describeOutgoingVideo,
    formatElapsed,
    GESTURE_TRACKING_LABEL,
    GESTURE_TRACKING_UNAVAILABLE,
    GUEST_REMOTE_PLACEHOLDER,
    GUEST_STATUS_LABEL,
    PAUSED_IN_MATCH_NOTICE,
    remotePlaceholder,
    SIGN_OUT_FAILED,
    SIGNED_OUT_MESSAGE,
  } from './chatText';
  import FireballFlight from './FireballFlight.svelte';
  import FireballImpact from './FireballImpact.svelte';
  import { createImpactTrigger } from './impactTrigger';
  import {
    createGuestPlayground,
    createLobbySession,
    type ChatControlTarget,
    type GuestPlaygroundFactory,
    type HomeMode,
    type LobbyPlayground,
    type LobbySessionFactory,
    type LobbySessionOptions,
  } from './lobbySession';
  import RemoteVideo from './RemoteVideo.svelte';
  import RtcDiagnosticsPanel from './RtcDiagnosticsPanel.svelte';
  import type { RtcDiagnostics } from '../../engines/rtc/diagnostics';

  interface Props {
    /** Fixed for the lifetime of this view; Home.svelte mounts a new view on a mode change. */
    mode: HomeMode;
    auth: Pick<AuthClient, 'signOut'>;
    /** Signed-in Tester's own email (Tester_Mode only). The partner is never named. */
    email?: string;
    /** Focus the heading on mount (the gate was just confirmed). */
    focusHeading?: boolean;
    /** Tester_Mode: builds the Playground session and the chat controller. Injected in tests. */
    createLobby?: LobbySessionFactory;
    /** Guest_Mode: builds only the Playground session. Injected in tests. */
    createPlayground?: GuestPlaygroundFactory;
    /** Opens the Login_View. */
    navigate?: (path: '/login') => void;
    /** Extra line under the Connection_Status, such as the sign-in status notice. */
    headerNotice?: Snippet;
  }

  let {
    mode,
    auth,
    email = '',
    focusHeading = false,
    createLobby = createLobbySession,
    createPlayground = createGuestPlayground,
    navigate = (path) => window.location.assign(path),
    headerNotice,
  }: Props = $props();

  /** Every Home_View load starts in Gesture_Mode (M3.2 R1.1). */
  const INITIAL_HOME_EFFECT: ActiveEffectId = HOME_DEFAULT_EFFECT;

  /**
   * Gesture_Tracking_Setting (M3.2 R7.1): on for a Desktop_Device, off for a
   * Mobile_Device, kept for this page session only. Models still load only
   * after the user starts the camera (R7.8).
   */
  let trackingEnabled = $state(defaultGestureTracking());
  // Face_Filter for the page session (M5.1 Decision 4); a new session starts with it.
  let faceFilter = $state<FaceFilterId>(DEFAULT_FACE_FILTER);

  const guest = untrack(() => mode === 'guest');

  /** In Guest_Mode `controller` is null: nothing chat-related is ever constructed. */
  interface HomeSession {
    readonly playground: LobbyPlayground;
    readonly controller: ChatController | null;
    /** Present only for a Tester_Mode page loaded with `?rtcDebug=1`. */
    readonly diagnostics?: RtcDiagnostics;
  }

  function makeLobby(activeEffect: ActiveEffectId): HomeSession {
    const options: Omit<LobbySessionOptions, 'onSignedOut'> = {
      activeEffect,
      // Read at creation time: the initial value, or the current setting on a restore.
      trackingEnabled: untrack(() => trackingEnabled),
      faceFilter: untrack(() => faceFilter),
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
    };
    if (guest) return { playground: createPlayground(options), controller: null };
    // Deferred: the controller calls this from inside its own effect run.
    return createLobby({ ...options, onSignedOut: () => queueMicrotask(handleRevoked) });
  }

  // Raw state: replaced only on a back/forward-cache restore, never proxied.
  let lobby = $state.raw<HomeSession>(untrack(() => makeLobby(INITIAL_HOME_EFFECT)));

  let cameraState = $state<CameraState>('idle');
  let cameraError = $state<CameraError | null>(null);
  let loop = $state.raw<OrchestratorSnapshot>(untrack(() => lobby.playground.getSnapshot()));
  let chatUi = $state.raw<ChatUiState | null>(untrack(() => lobby.controller?.snapshot ?? null));

  function guestUiState(camera: CameraState): ChatUiState {
    return {
      kind: 'idle',
      label: GUEST_STATUS_LABEL,
      controls: {
        start: true,
        next: false,
        stop: false,
        mute: false,
        camera: camera !== 'requesting',
        report: false,
        block: false,
        privacy: false,
        reconnect: false,
      },
      notice: null,
      privacyMode: false,
      relayAvailable: null,
      searchElapsedMs: 0,
      inMatch: false,
      moderationPending: null,
      media: {
        active: false,
        mic: 'off',
        micError: null,
        muted: false,
        cameraOff: camera !== 'active',
        videoSource: 'none',
        matchId: null,
      },
      announcement: null,
      interaction: IDLE_INTERACTION,
      textChat: IDLE_TEXT_CHAT,
      impactKeys: NO_IMPACT_KEYS,
    };
  }

  const NOT_APPLIED = Object.freeze({ applied: false, elapsedMs: 0 });

  /** Guest Control_Bar target: the camera control drives the local preview; chat operations do nothing. */
  const guestControls: ChatControlTarget = {
    start: () => {},
    next: () => {},
    stop: () => {},
    reconnect: () => {},
    setPrivacy: () => {},
    setMuted: () => NOT_APPLIED,
    setCameraOff: async (off) => {
      if (off) lobby.playground.stopCamera();
      else lobby.playground.startCamera();
      return { applied: true, elapsedMs: 0 };
    },
    retryMic: async () => {},
    report: async () => {},
    block: async () => {},
  };

  /** Remote_Panel source in Guest_Mode: never a stream, so it shows the sign-in placeholder. */
  const NO_REMOTE_STREAM: Pick<ChatController, 'onRemoteStream' | 'remoteStream'> = {
    remoteStream: null,
    onRemoteStream: () => () => {},
  };

  // Guest_Mode: a fixed idle state whose only live parts are Start and the camera control.
  const ui = $derived<ChatUiState>(chatUi ?? guestUiState(cameraState));
  const controlTarget = $derived<ChatControlTarget>(lobby.controller ?? guestControls);
  const remoteSource = $derived(lobby.controller ?? NO_REMOTE_STREAM);
  let renderError = $state<RenderErrorReason | null>(null);
  let renderRecovering = $state(false);
  let canvasGeneration = $state(0);
  let videoEl = $state<HTMLVideoElement | null>(null);
  let canvasEl = $state<HTMLCanvasElement | null>(null);
  // Cross_Screen_Animation anchors (M3.1 R5.1): layout boxes only, never media.
  let stageEl = $state<HTMLElement | null>(null);
  let remoteCellEl = $state<HTMLElement | null>(null);
  let localCellEl = $state<HTMLElement | null>(null);

  let signedOut = $state(false);
  let signingOut = $state(false);
  let signOutError = $state(false);
  let politeText = $state('');
  let assertiveText = $state('');

  // Secondary_Panel (M2.5 R7).
  let panelOpen = $state(false);
  let toggleEl = $state<HTMLButtonElement | null>(null);
  let closeEl = $state<HTMLButtonElement | null>(null);

  const camera = $derived(describeCaptureStatus(describeCameraStatus(cameraState, cameraError), cameraState, loop.phase));
  const compositeVisible = $derived(
    cameraState === 'active' && renderError === null && !renderRecovering && loop.phase !== 'idle' && loop.phase !== 'disposed',
  );
  const renderErrorMessage = $derived(renderError === null ? null : describeRenderError(renderError));
  const showRenderRetry = $derived(renderError === 'context-lost');
  // M1 error state: the partner keeps hearing the Tester (R10.5); the boundary sends a blank picture.
  const localVideoFailed = $derived(renderError !== null || loop.phase === 'error' || camera.tone === 'error');
  const connected = $derived(ui.kind === 'connected');
  const micLine = $derived(describeMic(ui.media));
  const videoLine = $derived(describeOutgoingVideo(ui.media));
  const micError = $derived(describeMicError(ui.media));
  const canRetryMic = $derived(ui.media.active && micError !== null);
  // M3.2 R7.5: model load failure or a tracking tick failure. Chat, video and the Throw_Button do not depend on it.
  const trackingUnavailable = $derived(loop.models === 'error' || loop.error?.component === 'tracking');

  function selectFaceFilter(filter: FaceFilterId): void {
    faceFilter = filter;
    lobby.playground.selectFaceFilter(filter);
  }

  function retryFaceFilter(): void {
    lobby.playground.retryFaceFilter();
  }

  function toggleTracking(): void {
    trackingEnabled = !trackingEnabled;
    lobby.playground.setTrackingEnabled(trackingEnabled);
  }

  let disposed = false;
  function disposeLobby(): void {
    if (disposed) return;
    disposed = true;
    sound.stop();
    // Controller first (peer, socket, outgoing tracks), then camera, tracking and GPU objects.
    lobby.controller?.dispose();
    lobby.playground.dispose();
  }

  function connectLobby(): () => void {
    const current = lobby;
    disposed = false;
    current.playground.connect();
    const controller = current.controller;
    if (controller === null) return () => {};
    chatUi = controller.snapshot;
    const unsubscribe = controller.subscribe((next) => {
      chatUi = next;
    });
    controller.connect();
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
          // A new controller numbers its flights afresh: new triggers, no running Impacts.
          resetImpacts();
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

  // Combo_Reset on Match end, Next, Stop and a new Match (M3.2 R6.2). Primitive
  // keys: `ui` is a new object on every controller publish, but these notify
  // the effect only when their value changes.
  const comboMatchKey = $derived(ui.media.matchId);
  const comboKindKey = $derived(ui.kind);
  $effect(() => {
    void comboMatchKey;
    void comboKindKey;
    untrack(() => lobby.playground.resetCombo());
  });

  // Fireball Impacts (M7.1): one per panel, started once per landed key. The remote panel
  // shows outgoing landings, the local panel incoming ones. A null key (Match end, Next,
  // cancellation) removes that panel's Impact.
  let remoteTrigger = createImpactTrigger(untrack(() => ui.impactKeys.outgoing));
  let localTrigger = createImpactTrigger(untrack(() => ui.impactKeys.incoming));
  let remoteImpact = $state<string | null>(null);
  let localImpact = $state<string | null>(null);
  function resetImpacts(): void {
    remoteTrigger = createImpactTrigger(null);
    localTrigger = createImpactTrigger(null);
    remoteImpact = null;
    localImpact = null;
  }
  const remoteLandedKey = $derived(ui.impactKeys.outgoing);
  const localLandedKey = $derived(ui.impactKeys.incoming);
  $effect(() => {
    const key = remoteLandedKey;
    untrack(() => {
      if (key === null) remoteImpact = null;
      else if (remoteTrigger.next(key)) remoteImpact = key;
    });
  });
  $effect(() => {
    const key = localLandedKey;
    untrack(() => {
      if (key === null) localImpact = null;
      else if (localTrigger.next(key)) localImpact = key;
    });
  });
  // Camera stop and the Paused_State cancel pending flights without landing them and end
  // running Impacts (M7.1 safeguards).
  const flightsHalted = $derived(cameraState !== 'active' || loop.phase === 'paused');
  const sound = createFireballSound(() => ({
    scope: flightsHalted || loop.phase === 'disposed' ? null : connected ? ui.media.matchId : ui.inMatch ? null : 'local',
    flights: ui.interaction,
    landed: ui.impactKeys,
  }));
  $effect(() => {
    if (!flightsHalted) return;
    untrack(() => {
      lobby.controller?.cancelFlights();
      remoteImpact = null;
      localImpact = null;
    });
  });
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

  /**
   * Tester_Mode: Start also turns the camera on, so the partner sees the composite (R10.2).
   * Guest_Mode: Start stops the camera and opens the Login_View (M2.5 R2.4).
   */
  function start(): void {
    const controller = lobby.controller;
    if (controller === null) {
      lobby.playground.stopCamera();
      navigate('/login');
      return;
    }
    if (cameraState !== 'active' && cameraState !== 'requesting') lobby.playground.startCamera();
    controller.start();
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

  async function openPanel(): Promise<void> {
    panelOpen = true;
    await tick();
    closeEl?.focus();
  }

  function closePanel(): void {
    panelOpen = false;
    toggleEl?.focus();
  }

  function togglePanel(): void {
    if (panelOpen) closePanel();
    else void openPanel();
  }

  function onWindowKeydown(event: KeyboardEvent): void {
    if (!panelOpen || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    closePanel();
  }

  function focusOnMount(node: HTMLElement): void {
    if (focusHeading) node.focus();
  }
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="home" data-mode={guest ? 'guest' : 'tester'}>
  <BrandHeader>
    {#snippet status()}
      {#if signedOut}
        <p class="signed-out" role="status" data-testid="signed-out">{SIGNED_OUT_MESSAGE}</p>
      {:else}
        <!-- Connection_Status (M2.5 R6.1). The live regions below announce changes. -->
        <div class="connection" data-kind={ui.kind}>
          <p class="connection-line">
            <span class="dot" aria-hidden="true"></span>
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
            <p class="connection-notice" data-tone={ui.notice.tone} data-testid="chat-notice">{ui.notice.text}</p>
          {/if}
          {@render headerNotice?.()}
        </div>
      {/if}
    {/snippet}
  </BrandHeader>

  <main class="main" class:open={panelOpen}>
    <h1 class="visually-hidden" tabindex="-1" {@attach focusOnMount}>Video chat</h1>

    <!-- One live region pair for chat state changes (R13.6); visible text has no live role. -->
    <p class="visually-hidden" role="status" aria-live="polite" aria-atomic="true" data-testid="chat-announcer-polite">
      {politeText}
    </p>
    <p class="visually-hidden" role="alert" aria-atomic="true" data-testid="chat-announcer-assertive">{assertiveText}</p>

    <div class="stage" class:with-chat={!guest} bind:this={stageEl}>
      <div class="cell" bind:this={remoteCellEl}>
        <RemoteVideo
          controller={remoteSource}
          {connected}
          placeholder={guest ? GUEST_REMOTE_PLACEHOLDER : remotePlaceholder(ui.kind)}
          state={ui.kind}
        />
        <!-- Fireball Impact on the Remote_Panel (M7.1); never in the Composite_Canvas. -->
        {#key remoteImpact}
          {#if remoteImpact !== null}
            {@const key = remoteImpact}
            <FireballImpact
              onfinish={() => {
                if (remoteImpact === key) remoteImpact = null;
              }}
            />
          {/if}
        {/key}
      </div>

      <section class="cell local" aria-label="Your camera preview" bind:this={localCellEl}>
        <!-- Composite_Canvas drawn unmirrored and sent unmirrored; mirrored for this preview by CSS only (R4.8). -->
        <ImpactMedia>
          {#key canvasGeneration}
            <canvas
              bind:this={canvasEl}
              class:visible={compositeVisible}
              data-composite-state={loop.compositeMayBeFrozen ? 'possibly-frozen' : 'live'}
              aria-hidden="true"
            ></canvas>
          {/key}
        </ImpactMedia>
        <video bind:this={videoEl} class="source" muted playsinline autoplay aria-hidden="true"></video>
        {#if !compositeVisible}
          <p class="placeholder">{camera.stateLabel}</p>
        {/if}
        <!-- Fireball Impact on the Local_Panel (M7.1): a DOM layer over the preview, never transmitted. -->
        {#key localImpact}
          {#if localImpact !== null}
            {@const key = localImpact}
            <FireballImpact
              onfinish={() => {
                if (localImpact === key) localImpact = null;
              }}
            />
          {/if}
        {/key}
        {#if ui.inMatch && loop.compositeMayBeFrozen}
          <p class="badge" data-testid="paused-in-match">{PAUSED_IN_MATCH_NOTICE}</p>
        {/if}

        <!-- Camera, microphone and render errors over the affected panel, each with its retry (M2.5 R6.3). -->
        <div class="overlays">
          {#if camera.tone === 'error'}
            <div class="overlay">
              <p>{camera.message}</p>
              {#if camera.primaryAction === 'retry'}
                <button type="button" onclick={() => lobby.playground.startCamera()}>Retry camera</button>
              {/if}
            </div>
          {/if}
          {#if loop.phase === 'error'}
            <div class="overlay"><p>{LOOP_ERROR_MESSAGE}</p></div>
          {/if}
          {#if renderErrorMessage !== null}
            <div class="overlay">
              <p data-testid="render-error">{renderErrorMessage}</p>
              {#if showRenderRetry}
                <button type="button" onclick={retryRender}>{RENDER_RETRY_LABEL}</button>
              {/if}
            </div>
          {/if}
          {#if micError !== null}
            <div class="overlay" data-testid="mic-error">
              <p id="mic-error-text">{micError}</p>
              <button
                type="button"
                aria-describedby="mic-error-text"
                aria-disabled={!canRetryMic}
                onclick={() => {
                  if (canRetryMic) void controlTarget.retryMic();
                }}
              >
                Retry microphone
              </button>
            </div>
          {/if}
          {#if localVideoFailed && ui.inMatch}
            <p class="overlay notice">Your partner sees a blank picture but can still hear you.</p>
          {/if}
        </div>
      </section>
      {#if !guest && lobby.controller !== null}
        {@const chatController = lobby.controller}
        <!-- Text chat beside the video (M6.1), Tester_Mode only. -->
        <ChatPanel chat={ui.textChat} connected={ui.kind === 'connected'} onsend={(text) => chatController.sendChatMessage(text)} />
      {/if}

      <!--
        Cross_Screen_Animation (M3.1 R5.1, R5.3): drawn above the stage, outside
        the Composite_Canvas and the mirrored preview, so the outgoing track never
        carries it. Each flight id mounts a new instance; null unmounts it (R6.1).
      -->
      {#key ui.interaction.outgoing}
        {#if ui.interaction.outgoing !== null && stageEl !== null && localCellEl !== null && remoteCellEl !== null}
          <FireballFlight direction="outgoing" from={localCellEl} to={remoteCellEl} stage={stageEl} />
        {/if}
      {/key}
      {#key ui.interaction.incoming}
        {#if ui.interaction.incoming !== null && stageEl !== null && localCellEl !== null && remoteCellEl !== null}
          <FireballFlight direction="incoming" from={remoteCellEl} to={localCellEl} stage={stageEl} />
        {/if}
      {/key}
    </div>

    <div class="dock">
      <ChatControls {ui} controller={controlTarget} onstart={start}>
        {#snippet trailing()}
          <button
            type="button"
            class="toggle"
            bind:this={toggleEl}
            aria-expanded={panelOpen}
            aria-controls="home-settings"
            onclick={togglePanel}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
              <circle cx="16" cy="7" r="2" />
              <circle cx="10" cy="17" r="2" />
            </svg>
            <span class="visually-hidden">Settings</span>
          </button>
        {/snippet}
      </ChatControls>
    </div>

    {#if panelOpen}
      <section class="panel" id="home-settings" aria-labelledby="home-settings-heading">
        <div class="panel-head">
          <h2 id="home-settings-heading">Settings</h2>
          <button type="button" class="close" bind:this={closeEl} onclick={closePanel}>
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18" /></svg>
            <span class="visually-hidden">Close settings</span>
          </button>
        </div>

        <button type="button" class="switch" role="switch" aria-checked={sound.enabled} onclick={sound.toggle}>
          Sound effects<span aria-hidden="true">: {sound.enabled ? 'on' : 'off'}</span>
        </button>
        <!-- Tester-only sections: Privacy_Mode and account (M2.5 R7.4). -->
        {#if !guest}
          <section class="group" aria-labelledby="privacy-heading">
            <h3 id="privacy-heading">Privacy</h3>
            <!-- Privacy_Mode indicator and toggle; changeable only in idle (R9.8). -->
            <button
              type="button"
              class="switch"
              role="switch"
              aria-checked={ui.privacyMode}
              aria-disabled={!ui.controls.privacy}
              aria-describedby="privacy-hint"
              onclick={() => {
                if (ui.controls.privacy) controlTarget.setPrivacy(!ui.privacyMode);
              }}
            >
              Privacy mode: {ui.privacyMode ? 'on' : 'off'}
            </button>
            <p class="hint" id="privacy-hint" data-testid="privacy-state">
              {ui.privacyMode
                ? 'Relay only: your partner does not see your IP address. Connecting may take longer.'
                : 'Direct connections allowed when possible.'}
              {#if !ui.controls.privacy}You can change this only when you are not searching or chatting.{/if}
            </p>
          </section>

          <section class="group" aria-labelledby="account-heading">
            <h3 id="account-heading">Account</h3>
            <div class="account">
              <span class="email">{email}</span>
              <button type="button" aria-disabled={signingOut || signedOut} onclick={signOut}>
                {signingOut ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
            {#if signOutError}
              <p class="alert" role="alert">{SIGN_OUT_FAILED}</p>
            {/if}
          </section>
        {/if}

        <section class="group" aria-labelledby="media-heading">
          <h3 id="media-heading">Camera and microphone</h3>
          <ul class="media-status">
            <li data-tone={camera.tone}>
              <span class="visually-hidden">Camera state:</span>
              <span data-testid="camera-state">{camera.stateLabel}</span>. {camera.message}
            </li>
            <li data-tone={micLine.tone} data-testid="mic-state">{micLine.label}</li>
            <li data-tone={videoLine.tone} data-testid="video-state">{videoLine.label}</li>
          </ul>
        </section>

        <!-- Gesture_Tracking_Setting in both modes (M3.2 R7.1, R7.5). -->
        <section class="group" aria-labelledby="tracking-heading">
          <h3 id="tracking-heading">Tracking</h3>
          <button
            type="button"
            class="switch"
            role="switch"
            aria-checked={trackingEnabled}
            aria-describedby={trackingUnavailable ? 'tracking-unavailable' : undefined}
            data-testid="gesture-tracking-switch"
            onclick={toggleTracking}
          >
            {GESTURE_TRACKING_LABEL}<span aria-hidden="true">: {trackingEnabled ? 'on' : 'off'}</span>
          </button>
          {#if trackingUnavailable}
            <p class="hint alert" id="tracking-unavailable" data-testid="tracking-unavailable">
              {GESTURE_TRACKING_UNAVAILABLE}
            </p>
          {/if}
        </section>
        <!-- Face_Filter picker (M5.1 Decision 4), in both modes. -->
        <section class="group" aria-labelledby="face-filter-heading">
          <h3 id="face-filter-heading">Face filter</h3>
          <FaceFilterPicker
            faceFilter={loop.faceFilter}
            status={describeFaceFilterStatus(loop)}
            onselect={selectFaceFilter}
            onretry={retryFaceFilter}
          />
        </section>
      </section>
    {/if}
  </main>

  <!-- Opt-in RTC diagnostics (rtc-connection-diagnostics R2.4): fixed overlay, outside the grid. -->
  {#if lobby.diagnostics !== undefined}
    <RtcDiagnosticsPanel diagnostics={lobby.diagnostics} />
  {/if}
</div>

<style>
  /*
   * Layout (M2.5 R4). The page is exactly one viewport tall and never
   * scrolls: header, stage and Control_Bar rows, with the stage taking what
   * is left. The Secondary_Panel takes its own grid row (portrait) or column
   * (landscape), so it never covers the header or the Control_Bar.
   */
  .home {
    height: 100vh;
    height: 100dvh;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    overflow: hidden;
  }

  .main {
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr) auto auto;
    grid-template-areas:
      'stage'
      'panel'
      'dock';
  }

  /* Portrait: Remote_Panel on top, Local_Panel below, 50:50. */
  .stage {
    /* Positioned so the FireballFlight overlay is placed against it (M3.1 R5.1). */
    position: relative;
    grid-area: stage;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: repeat(2, minmax(0, 1fr));
    gap: var(--stage-gap);
    padding-left: max(var(--space-2), env(safe-area-inset-left));
    padding-right: max(var(--space-2), env(safe-area-inset-right));
    padding-bottom: var(--space-1);
  }

  .dock {
    grid-area: dock;
    min-width: 0;
    padding-left: env(safe-area-inset-left);
    padding-right: env(safe-area-inset-right);
    padding-bottom: env(safe-area-inset-bottom);
  }

  /* Bottom sheet between the stage and the Control_Bar; the stage shrinks instead of being covered. */
  .panel {
    grid-area: panel;
    min-height: 0;
    max-height: 45vh;
    max-height: 45dvh;
    overflow-y: auto;
    overscroll-behavior: contain;
    display: grid;
    align-content: start;
    gap: var(--space-4);
    margin: var(--space-2) max(var(--space-2), env(safe-area-inset-right)) 0 max(var(--space-2), env(safe-area-inset-left));
    padding: var(--space-3) var(--space-4) var(--space-4);
    background: var(--color-surface);
    border: var(--panel-border);
    border-radius: var(--panel-radius);
  }

  /* Text chat (M6.1): below the panels in portrait. */
  .stage.with-chat {
    grid-template-rows: repeat(2, minmax(0, 1fr)) minmax(8rem, 0.6fr);
  }
  /* Landscape (width >= height): panels side by side, Remote_Panel left; settings as a right side panel. */
  @media (min-aspect-ratio: 1/1) {
    .stage {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      grid-template-rows: minmax(0, 1fr);
    }
    /* Text chat (M6.1): a column beside the video. */
    .stage.with-chat {
      grid-template-columns: repeat(2, minmax(0, 1fr)) min(20rem, 26vw);
      grid-template-rows: minmax(0, 1fr);
    }

    .main.open {
      grid-template-columns: minmax(0, 1fr) min(22rem, 42vw);
      grid-template-rows: minmax(0, 1fr) auto;
      grid-template-areas:
        'stage panel'
        'dock panel';
    }

    .main.open .stage {
      padding-right: 0;
    }

    .panel {
      max-height: none;
      margin: 0 max(var(--space-2), env(safe-area-inset-right)) max(var(--space-2), env(safe-area-inset-bottom)) var(--space-2);
    }
  }

  .cell {
    position: relative;
    min-width: 0;
    min-height: 0;
  }

  .local {
    background: var(--panel-bg);
    border: var(--panel-border);
    box-shadow: var(--glow-preview);
    border-radius: var(--panel-radius);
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
    padding: var(--space-4);
    text-align: center;
    text-wrap: balance;
  }

  .badge {
    position: absolute;
    top: var(--space-2);
    left: var(--space-2);
    max-width: calc(100% - 2 * var(--space-2));
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    background: var(--color-bg);
    color: var(--color-pending);
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-strong);
  }

  .overlays {
    position: absolute;
    inset: auto var(--space-2) var(--space-2);
    display: grid;
    gap: var(--space-2);
    justify-items: center;
    max-height: calc(100% - 2 * var(--space-2));
    overflow-y: auto;
  }

  .overlays:empty {
    display: none;
  }

  .overlay {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: var(--space-2) var(--space-3);
    max-width: 30rem;
    padding: var(--space-2) var(--space-3);
    background: var(--color-bg);
    border: 1px solid var(--color-error);
    border-radius: var(--radius-md);
    color: var(--color-error);
    font-size: var(--font-size-sm);
    text-align: center;
  }

  .overlay.notice {
    border-color: var(--color-pending);
    color: var(--color-pending);
  }

  /* Connection_Status in the Brand_Header. */
  .connection {
    --tone: var(--color-text-muted);
    display: grid;
    justify-items: end;
    gap: 0.1rem;
  }

  .connection[data-kind='searching'],
  .connection[data-kind='connecting'],
  .connection[data-kind='reconnecting'] {
    --tone: var(--color-pending);
  }

  .connection[data-kind='connected'] {
    --tone: var(--color-ok);
  }

  .connection[data-kind='error'],
  .connection[data-kind='replaced'] {
    --tone: var(--color-error);
  }

  .connection-line {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--color-text);
    font-size: var(--font-size-md);
    font-weight: var(--font-weight-strong);
  }

  .dot {
    flex: none;
    width: 0.55rem;
    height: 0.55rem;
    border-radius: 50%;
    background: var(--tone);
    box-shadow: 0 0 0.5rem var(--tone);
  }

  .connection-line {
    padding: var(--space-1) var(--space-3);
    background: rgb(255 255 255 / 0.04);
    border: 1px solid color-mix(in srgb, var(--tone) 35%, transparent);
    border-radius: 999px;
  }

  .connection[data-kind='searching'] .dot,
  .connection[data-kind='connecting'] .dot,
  .connection[data-kind='reconnecting'] .dot {
    animation: pulse 1.4s ease-in-out infinite;
  }

  @keyframes pulse {
    50% {
      opacity: 0.35;
    }
  }

  /* Reduced_Motion: static dot (M2.5 R9.4). */
  @media (prefers-reduced-motion: reduce) {
    .connection .dot {
      animation: none;
    }
  }

  .elapsed {
    color: var(--color-text-muted);
    font-weight: normal;
    font-variant-numeric: tabular-nums;
  }

  .connection-notice {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    max-width: 22rem;
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
  }

  .connection-notice[data-tone='error'] {
    color: var(--color-error);
  }

  .signed-out {
    color: var(--color-pending);
  }

  /* Secondary_Panel contents. */
  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }

  h2 {
    font-size: var(--font-size-lg);
  }

  h3 {
    margin: 0;
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-strong);
    color: var(--color-text-muted);
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .group {
    display: grid;
    gap: var(--space-2);
    justify-items: start;
    min-width: 0;
  }

  .panel > .group + .group {
    padding-top: var(--space-3);
    border-top: 1px solid rgb(139 92 246 / 0.12);
  }


  .account {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-3);
  }

  .email {
    overflow-wrap: anywhere;
  }

  .hint {
    color: var(--color-text-muted);
    font-size: var(--font-size-sm);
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

  .media-status li[data-tone='error'],
  .alert {
    color: var(--color-error);
  }

  button {
    min-height: var(--target-min);
    min-width: var(--target-min);
    padding: var(--space-2) var(--space-4);
    color: var(--color-text);
    background: transparent;
    border: 1px solid var(--color-border);
    border-radius: 999px;
    cursor: pointer;
  }

  button[aria-disabled='true'] {
    opacity: 0.5;
    cursor: not-allowed;
  }

  button[aria-checked='true'] {
    border-color: var(--color-accent-text);
    background: var(--color-selected);
  }

  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }

  .overlay button {
    min-height: var(--target-min);
    padding-block: var(--space-1);
    color: var(--color-text);
  }

  .toggle,
  .close {
    display: grid;
    place-items: center;
    width: var(--target-min);
    padding: 0;
    background: transparent;
    border-color: transparent;
  }

  .toggle[aria-expanded='true'] {
    border-color: var(--color-accent-text);
    background: var(--color-selected);
  }

  .close {
    border-color: transparent;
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

  h1:focus {
    outline: none;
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
