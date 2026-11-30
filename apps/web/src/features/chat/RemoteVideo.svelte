<script lang="ts">
  // Remote_Video (R10.6, R10.7, R10.10). Plays the partner's stream unmirrored
  // with audio. The MediaStream is bound to the element directly from
  // `onRemoteStream`; it never enters Svelte state. Only UI facts (stream
  // present, playback blocked, frames frozen) are runes.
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
  }

  let { controller, connected, placeholder }: Props = $props();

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

<section class="remote" aria-label="Partner's video" data-testid="remote-video">
  <!-- Unmirrored: shown as received (R10.6). Not muted, so the partner's audio plays. -->
  <video bind:this={videoEl} class:visible={hasStream} playsinline autoplay aria-hidden="true"></video>
  {#if !hasStream}
    <p class="placeholder">{placeholder}</p>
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
    background: var(--panel-bg);
    border: var(--panel-border);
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

  .placeholder {
    position: relative;
    max-width: 22rem;
    color: var(--color-text-muted);
    padding: var(--space-4);
    text-align: center;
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
    background: var(--color-accent);
    border: 1px solid var(--color-accent);
    color: var(--color-on-accent);
    font-weight: var(--font-weight-strong);
  }

  button:focus-visible {
    outline: var(--focus-ring-width) solid var(--focus-ring-color);
    outline-offset: var(--focus-ring-offset);
  }
</style>
