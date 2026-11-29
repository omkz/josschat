/**
 * Outgoing_Media_Boundary (R10.1 to R10.3, R10.8, R10.12, R10.13, R11.1 to R11.4,
 * R14.2, R14.5).
 *
 * Owns the two outgoing tracks of a chat session and every control applied to them:
 *
 * - Outgoing_Video_Track: `render.canvas.captureStream(CAPTURE_FPS)`. The Render_Engine
 *   draws unmirrored and the Local_Preview is mirrored by CSS only, so the captured track
 *   is never mirrored here (R10.3). Effect switches redraw the same canvas, so the same
 *   track keeps flowing and nothing is renegotiated (R10.8).
 * - Microphone_Track: a separate audio-only `getUserMedia({ audio: true, video: false })`
 *   (R10.1). The M1 Camera_Controller keeps its own video-only request.
 *
 * Controls act on the tracks and on `RTCRtpSender.replaceTrack` only, never on the
 * Peer_Connection, so none of them renegotiates (R11.4):
 * - mute toggles `micTrack.enabled` (R11.1);
 * - camera-off sends a blank track that carries no camera content (R11.2) and camera-on
 *   sends the canvas track again (R11.3);
 * - mic retry attaches the new track to the reserved Audio_Transceiver's sender (R10.12);
 * - a render retry that replaces the Composite_Canvas yields a new capture track that is
 *   attached by `replaceTrack`; the old one is stopped (R10.13). A restore on the same
 *   canvas changes nothing.
 *
 * Lifetimes. Both outgoing tracks belong to the Start..Stop session, not to one Match:
 * they exist in the lobby too and survive Next. `start()` acquires them, `stop()` and
 * `dispose()` stop them (R14.2). A Match only lends its senders through `attach()`;
 * `detach()` returns them. Async results are guarded twice (R14.5):
 * - a microphone request that settles after `stop()`/`dispose()` is stale and its tracks
 *   are stopped (Request_Token);
 * - a result that settles after the Match changed is never applied to the old Match's
 *   senders: completions read the attachment that is current when they settle, identified
 *   by an attachment generation, and a session-scoped track then goes to the new Match's
 *   senders (or waits in the lobby).
 *
 * Framework-independent: no Svelte. The `/chat` view mirrors `snapshot` into UI state.
 */
import { CAPTURE_FPS } from "@josschat/shared";
import { classifyCameraError, type CameraError, type GetUserMedia } from "../camera/cameraController";
import type { RenderEngine } from "../render/renderEngine";
import { createRequestTokenSource, withRequestToken } from "../shared/request-token";

/** Audio only. Video comes from the Composite_Canvas, never from this request (R10.1). */
export const MICROPHONE_CONSTRAINTS: MediaStreamConstraints = Object.freeze({ audio: true, video: false });

/** Interval at which the blank track repaints, so the partner keeps receiving frames. */
export const BLANK_REPAINT_MS = 1_000;

/**
 * - `off`: not started, or stopped.
 * - `requesting`: the audio-only `getUserMedia` is pending.
 * - `active`: a live Microphone_Track exists (it may be muted).
 * - `denied` / `unavailable`: the request failed; `micError` holds the reason. Retryable.
 * - `lost`: the track ended (device removed or revoked). Retryable.
 */
export type MicState = "off" | "requesting" | "active" | "denied" | "unavailable" | "lost";

/** Same reasons as the Camera_Controller: permission-denied, no-device, busy, insecure-origin, unsupported, failed. */
export type MicError = CameraError;

/** What the Outgoing_Video_Track currently carries. */
export type VideoSource = "none" | "canvas" | "blank";

export interface MediaBoundarySnapshot {
  /** Between `start()` and `stop()`. */
  readonly active: boolean;
  readonly mic: MicState;
  readonly micError: MicError | null;
  readonly muted: boolean;
  readonly cameraOff: boolean;
  /** `blank` while camera-off or while no canvas track exists (camera or render error). */
  readonly videoSource: VideoSource;
  /** Set while senders of a Match are attached. */
  readonly matchId: string | null;
}

export type MediaBoundaryListener = (snapshot: MediaBoundarySnapshot) => void;

/** The part of `RTCRtpSender` the boundary uses. */
export type OutgoingSender = Pick<RTCRtpSender, "track" | "replaceTrack">;

export interface MediaSenders {
  /** Current_Match the senders belong to. */
  readonly matchId: string;
  /** Sender of the video transceiver added in the initial negotiation (R10.4). */
  readonly videoSender: OutgoingSender;
  /** Sender of the reserved Audio_Transceiver (R10.4). */
  readonly audioSender: OutgoingSender;
}

/**
 * Result of a mute or camera control. `elapsedMs` is measured locally from the call to
 * the outgoing track change at this boundary (R11.6); it says nothing about when the
 * partner sees or hears the change. `applied` is false when the control was superseded,
 * the Match changed or the boundary was disposed before the change took effect.
 */
export interface MediaControlResult {
  readonly applied: boolean;
  readonly elapsedMs: number;
}

/** A track with no camera content, plus the means to release what produces it. */
export interface BlankVideoSource {
  readonly track: MediaStreamTrack;
  dispose(): void;
}

export interface MediaBoundaryOptions {
  /** The M1 Render_Engine whose `canvas` is the Composite_Canvas. */
  readonly render: Pick<RenderEngine, "canvas" | "onStateChange">;
  /**
   * Injected for tests. Defaults to `navigator.mediaDevices.getUserMedia` bound to
   * `navigator.mediaDevices`, or `null` if the browser lacks it.
   */
  readonly getUserMedia?: GetUserMedia | null;
  /** Injected for tests. Defaults to `globalThis.isSecureContext`. */
  readonly isSecureContext?: () => boolean;
  /** Injected for tests. Defaults to a small canvas painted black (`createBlankCanvasSource`). */
  readonly createBlankSource?: () => BlankVideoSource | null;
  /** Injected for tests. Defaults to `performance.now`. */
  readonly now?: () => number;
}

export interface MediaBoundary {
  readonly snapshot: MediaBoundarySnapshot;
  /** Called on every snapshot change. Returns an unsubscribe function. */
  subscribe(listener: MediaBoundaryListener): () => void;
  /**
   * Start: captures the Composite_Canvas (when it exists) and requests the microphone.
   * Idempotent while active. Never rejects: mic failures go to `snapshot.mic`/`micError`.
   */
  start(): Promise<void>;
  /** Requests the microphone again after `denied`, `unavailable` or `lost`. No-op otherwise. */
  retryMic(): Promise<void>;
  /** Mute toggles `micTrack.enabled` only; synchronous (R11.1). Kept across retries and Next. */
  setMuted(muted: boolean): MediaControlResult;
  /** Camera-off sends the blank track; camera-on sends the canvas again (R11.2, R11.3). */
  setCameraOff(cameraOff: boolean): Promise<MediaControlResult>;
  /** Video track to add in the initial negotiation: blank while camera-off or without a canvas track. */
  getOutgoingVideoTrack(): MediaStreamTrack | null;
  /** Microphone_Track for the reserved Audio_Transceiver, or `null` when denied/unavailable. */
  getMicTrack(): MediaStreamTrack | null;
  /**
   * Lends the senders of a Match. Replaces any previous attachment. Senders whose track
   * differs from the current outgoing track are updated with `replaceTrack`.
   */
  attach(senders: MediaSenders): void;
  /** Returns the senders of the Match; no-op unless `matchId` (when given) is the attached one. */
  detach(matchId?: string): void;
  /** Stop: stops the Microphone_Track and every outgoing video track; preview unaffected (R14.2). */
  stop(): void;
  /** `stop()` plus unsubscribing from the Render_Engine. Terminal. */
  dispose(): void;
}

interface Attachment extends MediaSenders {
  readonly gen: number;
  /** Track last requested on each sender; avoids redundant `replaceTrack` calls. */
  sentVideo: MediaStreamTrack | null;
  sentAudio: MediaStreamTrack | null;
  /** `replaceTrack` calls per sender, run in call order. */
  videoChain: Promise<void>;
  audioChain: Promise<void>;
}

export function createMediaBoundary(options: MediaBoundaryOptions): MediaBoundary {
  const { render } = options;
  const getUserMedia = options.getUserMedia !== undefined ? options.getUserMedia : defaultGetUserMedia();
  const isSecureContext = options.isSecureContext ?? (() => globalThis.isSecureContext !== false);
  const createBlankSource = options.createBlankSource ?? createBlankCanvasSource;
  const now = options.now ?? (() => performance.now());

  const listeners = new Set<MediaBoundaryListener>();
  const micTokens = createRequestTokenSource();

  let disposed = false;
  let active = false;
  let mic: MicState = "off";
  let micError: MicError | null = null;
  let muted = false;
  let cameraOff = false;
  let micTrack: MediaStreamTrack | null = null;
  let canvasTrack: MediaStreamTrack | null = null;
  /** Canvas `canvasTrack` was captured from; compared on every render `ready` (R10.13). */
  let capturedCanvas: HTMLCanvasElement | null = null;
  let blank: BlankVideoSource | null = null;
  let attachment: Attachment | null = null;
  let attachmentGen = 0;
  /** Bumped by every camera control, so a superseded control reports `applied: false`. */
  let cameraControlGen = 0;
  let pendingMic: Promise<void> | null = null;
  let snapshot = buildSnapshot();

  const unsubscribeRender = render.onStateChange((state) => {
    if (state === "ready") onRenderReady();
  });

  function buildSnapshot(): MediaBoundarySnapshot {
    return Object.freeze({
      active,
      mic,
      micError,
      muted,
      cameraOff,
      videoSource: videoSourceOf(),
      matchId: attachment?.matchId ?? null,
    });
  }

  function videoSourceOf(): VideoSource {
    if (!active) return "none";
    return !cameraOff && canvasTrack ? "canvas" : "blank";
  }

  function publish(): void {
    const next = buildSnapshot();
    if (shallowEqual(next, snapshot)) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener(snapshot);
      } catch {
        // A failing listener must not break the boundary or other listeners.
      }
    }
  }

  // --- Video ---------------------------------------------------------------------------

  /** Track the video sender should carry right now. */
  function desiredVideoTrack(): MediaStreamTrack | null {
    if (!active) return null;
    if (!cameraOff && canvasTrack) return canvasTrack;
    return ensureBlank();
  }

  function ensureBlank(): MediaStreamTrack | null {
    if (!blank) {
      try {
        blank = createBlankSource();
      } catch {
        blank = null;
      }
    }
    return blank?.track ?? null;
  }

  function releaseBlank(): void {
    const source = blank;
    blank = null;
    if (!source) return;
    stopTrack(source.track);
    try {
      source.dispose();
    } catch {
      // Releasing the blank canvas must not block Stop.
    }
  }

  function capture(canvas: HTMLCanvasElement): MediaStreamTrack | null {
    try {
      // Unmirrored: the canvas holds the composite as drawn (R10.3).
      return canvas.captureStream(CAPTURE_FPS).getVideoTracks()[0] ?? null;
    } catch {
      return null;
    }
  }

  /** Captures `render.canvas` when no canvas track exists yet (start, or a late first `ready`). */
  function captureIfMissing(): void {
    if (canvasTrack || !render.canvas) return;
    capturedCanvas = render.canvas;
    canvasTrack = capture(capturedCanvas);
  }

  function onRenderReady(): void {
    if (disposed || !active) return; // Outside a session the next `start()` reads `render.canvas`.
    const canvas = render.canvas;
    // Restore on the same canvas: the captured track keeps working (design R10.13 case a).
    if (!canvas || canvas === capturedCanvas) return;
    const oldTrack = canvasTrack;
    capturedCanvas = canvas;
    canvasTrack = capture(canvas);
    // Camera-off keeps the blank on the sender; the new track waits for camera-on.
    const settled = syncVideo();
    if (oldTrack) void settled.finally(() => stopTrack(oldTrack));
    publish();
  }

  /**
   * Moves the attached video sender to `desiredVideoTrack()`. Resolves with true once the
   * sender carries it, false when nothing was attached or the attachment changed meanwhile.
   */
  function syncVideo(): Promise<boolean> {
    const target = attachment;
    if (!target) return Promise.resolve(false);
    const track = desiredVideoTrack();
    if (track === target.sentVideo) return target.videoChain.then(() => isCurrentAttachment(target));
    target.sentVideo = track;
    const result = target.videoChain.then(() => replaceQuietly(target.videoSender, track));
    target.videoChain = result.then(() => undefined);
    return result.then((ok) => ok && isCurrentAttachment(target));
  }

  // --- Audio ---------------------------------------------------------------------------

  function syncAudio(): void {
    const target = attachment;
    if (!target) return;
    const track = active ? micTrack : null;
    if (track === target.sentAudio) return;
    target.sentAudio = track;
    target.audioChain = target.audioChain.then(() => replaceQuietly(target.audioSender, track)).then(() => undefined);
  }

  /** Device removed or permission revoked: report `lost` and clear the audio sender. */
  function onMicEnded(): void {
    if (!micTrack || micTrack.readyState !== "ended") return;
    releaseMic();
    setMic("lost", null);
    syncAudio();
  }

  function releaseMic(): void {
    const track = micTrack;
    micTrack = null;
    if (!track) return;
    track.removeEventListener("ended", onMicEnded);
    stopTrack(track);
  }

  function setMic(next: MicState, error: MicError | null): void {
    mic = next;
    micError = error;
    publish();
  }

  function requestMic(): Promise<void> {
    if (pendingMic) return pendingMic;
    if (!getUserMedia) {
      setMic("unavailable", { reason: "unsupported", errorName: null });
      return Promise.resolve();
    }
    if (!isSecureContext()) {
      setMic("unavailable", { reason: "insecure-origin", errorName: null });
      return Promise.resolve();
    }
    const request = getUserMedia;
    setMic("requesting", null);
    const pending = (async () => {
      try {
        // Stale (Stop or dispose while pending): every track is stopped (R14.5).
        const result = await withRequestToken(micTokens, () => request(MICROPHONE_CONSTRAINTS), stopStream);
        if (result.status === "stale") return;
        const [track, ...extra] = result.value.getAudioTracks();
        for (const other of [...extra, ...result.value.getVideoTracks()]) stopTrack(other);
        if (!track) {
          setMic("unavailable", { reason: "no-device", errorName: null });
          return;
        }
        releaseMic();
        micTrack = track;
        track.enabled = !muted;
        track.addEventListener("ended", onMicEnded);
        if (track.readyState === "ended") {
          releaseMic();
          setMic("lost", null);
          return;
        }
        setMic("active", null);
        // Attached to the senders current now, never to those of a Match that ended
        // while the request was pending (R10.12, R14.5).
        syncAudio();
      } catch (error: unknown) {
        const classified = classifyCameraError(error);
        setMic(classified.state, classified.error);
      }
    })();
    pendingMic = pending;
    void pending.finally(() => {
      if (pendingMic === pending) pendingMic = null;
    });
    return pending;
  }

  // --- Attachment ----------------------------------------------------------------------

  function isCurrentAttachment(target: Attachment): boolean {
    return !disposed && attachment === target && attachment.gen === target.gen;
  }

  return {
    get snapshot() {
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      if (disposed) return Promise.resolve();
      if (active) return pendingMic ?? Promise.resolve();
      active = true;
      captureIfMissing();
      publish();
      syncVideo();
      return requestMic();
    },
    retryMic() {
      if (disposed || !active) return Promise.resolve();
      if (mic === "active" || mic === "requesting") return pendingMic ?? Promise.resolve();
      return requestMic();
    },
    setMuted(next) {
      const startedAt = now();
      muted = next;
      // Local and immediate: the sender keeps the same track (R11.1, R11.4).
      if (micTrack) micTrack.enabled = !muted;
      publish();
      return { applied: !disposed, elapsedMs: now() - startedAt };
    },
    async setCameraOff(next) {
      const startedAt = now();
      if (disposed) return { applied: false, elapsedMs: 0 };
      const control = ++cameraControlGen;
      cameraOff = next;
      if (!cameraOff) captureIfMissing();
      publish();
      if (!attachment) return { applied: true, elapsedMs: now() - startedAt };
      const ok = await syncVideo();
      return { applied: ok && control === cameraControlGen, elapsedMs: now() - startedAt };
    },
    getOutgoingVideoTrack() {
      return disposed ? null : desiredVideoTrack();
    },
    getMicTrack() {
      return disposed || !active ? null : micTrack;
    },
    attach(senders) {
      if (disposed) return;
      attachment = {
        matchId: senders.matchId,
        videoSender: senders.videoSender,
        audioSender: senders.audioSender,
        gen: ++attachmentGen,
        sentVideo: senders.videoSender.track,
        sentAudio: senders.audioSender.track,
        videoChain: Promise.resolve(),
        audioChain: Promise.resolve(),
      };
      syncVideo();
      syncAudio();
      publish();
    },
    detach(matchId) {
      if (!attachment) return;
      if (matchId !== undefined && attachment.matchId !== matchId) return;
      // The Peer_Connection owner closes the senders; completions of the old
      // attachment see a generation mismatch and are not applied to anything.
      attachment = null;
      attachmentGen += 1;
      publish();
    },
    stop() {
      if (disposed) return;
      stopSession();
      publish();
    },
    dispose() {
      if (disposed) return;
      stopSession();
      disposed = true;
      unsubscribeRender();
      listeners.clear();
    },
  };

  function stopSession(): void {
    active = false;
    micTokens.invalidate();
    pendingMic = null;
    attachment = null;
    attachmentGen += 1;
    cameraControlGen += 1;
    releaseMic();
    mic = "off";
    micError = null;
    stopTrack(canvasTrack);
    canvasTrack = null;
    capturedCanvas = null;
    releaseBlank();
  }
}

/**
 * Default blank source: a 16x16 canvas painted black and captured. It is repainted every
 * `BLANK_REPAINT_MS` because a canvas capture only emits frames when the canvas changes;
 * without repaints the partner would see a frozen track rather than a camera-off one.
 * Returns `null` when the browser cannot capture a canvas.
 */
export function createBlankCanvasSource(): BlankVideoSource | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 16;
  canvas.height = 16;
  const context = canvas.getContext("2d");
  if (!context || typeof canvas.captureStream !== "function") return null;
  const paint = (): void => {
    context.fillStyle = "#000";
    context.fillRect(0, 0, canvas.width, canvas.height);
  };
  paint();
  const track = canvas.captureStream(CAPTURE_FPS).getVideoTracks()[0];
  if (!track) return null;
  const timer = setInterval(paint, BLANK_REPAINT_MS);
  return {
    track,
    dispose() {
      clearInterval(timer);
      track.stop();
    },
  };
}

/**
 * `replaceTrack` never renegotiates. A rejection means the sender's Peer_Connection is
 * closed (its owner handles that) or the track kind mismatched; neither is retried here.
 */
async function replaceQuietly(sender: OutgoingSender, track: MediaStreamTrack | null): Promise<boolean> {
  try {
    await sender.replaceTrack(track);
    return true;
  } catch {
    return false;
  }
}

function stopTrack(track: MediaStreamTrack | null): void {
  if (!track) return;
  try {
    track.stop();
  } catch {
    // Stopping an already released track must not interrupt cleanup.
  }
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) stopTrack(track);
}

function shallowEqual(a: MediaBoundarySnapshot, b: MediaBoundarySnapshot): boolean {
  return (
    a.active === b.active &&
    a.mic === b.mic &&
    a.micError === b.micError &&
    a.muted === b.muted &&
    a.cameraOff === b.cameraOff &&
    a.videoSource === b.videoSource &&
    a.matchId === b.matchId
  );
}

function defaultGetUserMedia(): GetUserMedia | null {
  const devices = globalThis.navigator?.mediaDevices;
  if (!devices || typeof devices.getUserMedia !== "function") return null;
  return devices.getUserMedia.bind(devices);
}
