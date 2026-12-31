<script lang="ts">
  // Remote_Video (R10.6, R10.7, R10.10). Plays the partner's stream unmirrored
  // with audio. The MediaStream is bound to the element directly from
  // `onRemoteStream`; it never enters Svelte state. Only UI facts (stream
  // present, playback blocked, frames frozen) are runes.
  import ImpactMedia from './ImpactMedia.svelte';
  import { untrack } from 'svelte';
  import type { ChatController } from '../../engines/rtc/chatController';
  import { PARTNER_VIDEO_PAUSED, TAP_TO_PLAY_HINT, TAP_TO_PLAY_LABEL } from './chatText';
  import { watchRemoteFrames } from './remoteFrameWatch';

  interface Props {
    controller: Pick<ChatController, 'onRemoteStream' | 'remoteStream'>;
    /** The Peer_Connection is connected; the freeze watcher runs only then. */
    connected: boolean;
    /** Placeholder text while there is no remote stream. */
    placeholder: string;
    /** Chat state kind; styling only (empty-panel accent), never read by logic. */
    state?: string;
    /** Accessible name of the panel; defaults to the partner's video. */
    label?: string;
  }

  let { controller, connected, placeholder, state: panelState = 'idle', label = "Partner's video" }: Props = $props();

  let videoEl = $state<HTMLVideoElement | null>(null);
  let hasStream = $state(false);
  let playBlocked = $state(false);
  let frozen = $state(false);

  function bindStream(video: HTMLVideoElement, stream: MediaStream | null): void {
    if (video.srcObject !== stream) video.srcObject = stream;
    hasStream = stream !== null;
    frozen = false;
    if (stream === null) {
      playBlocked = false;
      return;
    }
    void play(video);
  }

  async function play(video: HTMLVideoElement): Promise<void> {
    try {
      await video.play();
      playBlocked = false;
    } catch (error: unknown) {
      // Autoplay with sound refused (NotAllowedError): offer an explicit control (R10.7).
      // An AbortError only means a newer stream replaced this one.
      if (error instanceof DOMException && error.name === 'AbortError') return;
      if (video.srcObject !== null) playBlocked = true;
    }
  }

  function tapToPlay(): void {
    if (videoEl) void play(videoEl);
  }

  // Binds the remote stream for the lifetime of the element.
  $effect(() => {
    const video = videoEl;
    // Tracked: a controller replaced after a back/forward-cache restore re-binds.
    const source = controller;
    if (video === null) return;
    return untrack(() => {
      bindStream(video, source.remoteStream);
      const unsubscribe = source.onRemoteStream((stream) => bindStream(video, stream));
      return () => {
        unsubscribe();
        video.srcObject = null;
      };
    });
  });

  // "Partner's video is paused" after REMOTE_FREEZE_MS without a new frame (R10.10).
  $effect(() => {
    const video = videoEl;
    if (video === null || !connected || !hasStream || playBlocked) {
      frozen = false;
      return;
    }
    return untrack(() =>
      watchRemoteFrames(video, {
        onFrozenChange: (next) => {
          frozen = next;
        },
      }),
    );
  });
</script>

<section class="remote" aria-label={label} data-testid="remote-video">
  <!-- Unmirrored: shown as received (R10.6). Not muted, so the partner's audio plays. -->
  <ImpactMedia>
    <video bind:this={videoEl} class:visible={hasStream} playsinline autoplay aria-hidden="true"></video>
  </ImpactMedia>
  {#if !hasStream}
    <div class="empty" data-state={panelState}>
      <span class="sigil" aria-hidden="true">
        <svg viewBox="0 0 24 24" focusable="false">
          <circle cx="12" cy="9" r="3.5" />
          <path d="M5 20c.8-3.6 3.8-5.5 7-5.5s6.2 1.9 7 5.5" />
        </svg>
      </span>
      <p class="placeholder">{placeholder}</p>
    </div>
  {:else if playBlocked}
    <div class="overlay">
      <p id="tap-to-play-hint">{TAP_TO_PLAY_HINT}</p>
      <button type="button" class="primary" aria-describedby="tap-to-play-hint" onclick={tapToPlay}>
        {TAP_TO_PLAY_LABEL}
      </button>
    </div>
  {:else if frozen}
    <p class="badge" data-testid="remote-frozen">{PARTNER_VIDEO_PAUSED}</p>
  {/if}
</section>

<style>
  /* Fills its Video_Stage cell; same panel treatment as the Local_Panel (M2.5 R4.3). */
  .remote {
    position: relative;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
    background: radial-gradient(ellipse 70% 60% at 50% 40%, rgb(139 92 246 / 0.07), transparent 75%), var(--panel-bg);
    border: var(--panel-border);
    box-shadow: var(--glow-preview);
    border-radius: var(--panel-radius);
    overflow: hidden;
    display: grid;
    place-items: center;
  }

  video {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    visibility: hidden;
  }

  video.visible {
    visibility: visible;
  }

  .empty {
    --tone: var(--color-accent);
    position: relative;
    display: grid;
    justify-items: center;
    gap: var(--space-3);
    max-width: 22rem;
    padding: var(--space-4);
  }

  .empty[data-state='connected'],
  .empty[data-state='searching'],
  .empty[data-state='connecting'],
  .empty[data-state='reconnecting'] {
    --tone: var(--color-accent);
  }

  .empty[data-state='error'],
  .empty[data-state='replaced'] {
    --tone: var(--color-error);
  }

  /* Faint spectral ring around a neutral silhouette; decorative only. */
  .sigil {
    display: grid;
    place-items: center;
    width: 4.5rem;
    height: 4.5rem;
    color: var(--tone);
    border: 1px solid color-mix(in srgb, var(--tone) 40%, transparent);
    border-radius: 50%;
    background: radial-gradient(circle, color-mix(in srgb, var(--tone) 14%, transparent), transparent 70%);
    box-shadow: 0 0 2rem -0.5rem color-mix(in srgb, var(--tone) 55%, transparent);
  }

  .empty[data-state='searching'] .sigil,
  .empty[data-state='connecting'] .sigil,
  .empty[data-state='reconnecting'] .sigil {
    animation: halo 2s ease-in-out infinite;
  }

  @keyframes halo {
    50% {
      opacity: 0.55;
      transform: scale(0.96);
    }
  }

  /* Reduced_Motion: static ring. */
  @media (prefers-reduced-motion: reduce) {
    .sigil {
      animation: none;
    }
  }

  .sigil svg {
    width: 2.25rem;
    height: 2.25rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .placeholder {
    color: var(--color-text);
    font-size: var(--font-size-lg);
    line-height: var(--line-height-tight);
    text-align: center;
    text-wrap: balance;
  }

  .overlay {
    position: relative;
    display: grid;
    gap: var(--space-2);
    justify-items: center;
    max-width: calc(100% - 2 * var(--space-3));
    padding: var(--space-3) var(--space-4);
    background: var(--color-bg);
    border-radius: var(--radius-md);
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

  button {
    min-height: var(--target-min);
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius-md);
    cursor: pointer;
  }

  button.primary {
    background: var(--color-accent-fill);
    border: 1px solid var(--color-accent);
    color: var(--color-on-accent);
    box-shadow: var(--glow-button);
    font-weight: var(--font-weight-strong);
  }

  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
</style>
