/**
 * Camera_Controller: owns the camera MediaStream and reports its state.
 *
 * Framework-independent: exposes a plain `state` getter and a `subscribe`
 * callback. The Playground feature mirrors the state into Svelte for display.
 *
 * Every `getUserMedia` request runs under a fresh Request_Token
 * (Requirement 2.12). `stop()`, track loss and `dispose()` invalidate the
 * token, so a request that settles afterwards is stale: a stale stream has
 * every track stopped and is never attached or reported `active` (2.13); a
 * stale rejection is discarded without a state change (2.14).
 */

import { createRequestTokenSource, withRequestToken } from "../shared/request-token";

export type CameraState =
  | "idle"
  | "requesting"
  | "active"
  | "denied"
  | "unavailable"
  | "lost"
  | "stopped";

/**
 * Why the camera is not running. Lets the UI show a distinct message per
 * failure (Requirements 2.3 to 2.6) while the state set stays small.
 *
 * - `permission-denied`: user or policy refused access (state `denied`).
 * - `no-device`: no camera found (state `unavailable`).
 * - `busy`: camera in use by another application or hardware error (state `unavailable`).
 * - `insecure-origin`: page is not a secure context, camera needs HTTPS (state `unavailable`).
 * - `unsupported`: the browser exposes no `getUserMedia` (state `unavailable`).
 * - `failed`: any other start failure (state `unavailable`).
 */
export type CameraErrorReason =
  | "permission-denied"
  | "no-device"
  | "busy"
  | "insecure-origin"
  | "unsupported"
  | "failed";

export interface CameraError {
  readonly reason: CameraErrorReason;
  /** `DOMException.name` or similar, for diagnostics. Never contains media data. */
  readonly errorName: string | null;
}

export type CameraStateListener = (state: CameraState) => void;

export interface CameraController {
  /** Current state. Plain getter, not a Svelte store. */
  readonly state: CameraState;
  /** Failure detail for `denied` / `unavailable`; `null` in every other state. */
  readonly error: CameraError | null;
  /** Called on every state change. Returns an unsubscribe function. */
  subscribe(listener: CameraStateListener): () => void;
  /**
   * Requests video only, 480p ideal, no microphone. While a request is
   * pending, further calls issue no new request and return the pending
   * promise (Requirement 2.11). No-op while `active` or after `dispose()`.
   * Never rejects: failures are reported through `state` and `error`.
   */
  start(): Promise<void>;
  /**
   * User-visible stop. Always invalidates the Request_Token (even with no
   * pending request), stops every held track, clears the attached video's
   * `srcObject` and reports `stopped`. `start()` works again afterwards.
   */
  stop(): void;
  getStream(): MediaStream | null;
  /**
   * Sets the `<video>` element the controller manages. The active stream is
   * attached to it via `srcObject`; stop, loss and dispose clear `srcObject`.
   * Passing `null` detaches (and clears) the previous element.
   */
  attachVideo(video: VideoSink | null): void;
  /** Releases every resource. Safe to call from any state; terminal. */
  dispose(): void;
}

/** The part of `HTMLVideoElement` the controller touches. */
export type VideoSink = Pick<HTMLVideoElement, "srcObject">;

export type GetUserMedia = (constraints: MediaStreamConstraints) => Promise<MediaStream>;

export interface CameraControllerOptions {
  /**
   * Injected for tests. Defaults to `navigator.mediaDevices.getUserMedia`
   * bound to `navigator.mediaDevices`, or `null` if the browser lacks it.
   */
  readonly getUserMedia?: GetUserMedia | null;
  /** Injected for tests. Defaults to `globalThis.isSecureContext`. */
  readonly isSecureContext?: () => boolean;
}

/** Video only, 480p ideal, user-facing camera, no microphone (Requirement 2.1). */
export const CAMERA_CONSTRAINTS: MediaStreamConstraints = Object.freeze({
  audio: false,
  video: Object.freeze({
    width: { ideal: 640 },
    height: { ideal: 480 },
    facingMode: "user",
  }),
});

/** Maps a `getUserMedia` rejection to a state and reason (design Error Handling table). */
export function classifyCameraError(error: unknown): {
  state: "denied" | "unavailable";
  error: CameraError;
} {
  const errorName = errorNameOf(error);
  switch (errorName) {
    case "NotAllowedError":
    case "PermissionDeniedError": // legacy Chrome name
    case "SecurityError": // blocked by permissions policy
      return { state: "denied", error: { reason: "permission-denied", errorName } };
    case "NotFoundError":
    case "DevicesNotFoundError": // legacy Chrome name
      return { state: "unavailable", error: { reason: "no-device", errorName } };
    case "NotReadableError":
    case "TrackStartError": // legacy Chrome name
      return { state: "unavailable", error: { reason: "busy", errorName } };
    default:
      return { state: "unavailable", error: { reason: "failed", errorName } };
  }
}

export function createCameraController(options: CameraControllerOptions = {}): CameraController {
  const getUserMedia =
    options.getUserMedia !== undefined ? options.getUserMedia : defaultGetUserMedia();
  const isSecureContext = options.isSecureContext ?? defaultIsSecureContext;

  const listeners = new Set<CameraStateListener>();
  let state: CameraState = "idle";
  let error: CameraError | null = null;
  const tokens = createRequestTokenSource();
  let stream: MediaStream | null = null;
  let video: VideoSink | null = null;
  let pending: Promise<void> | null = null;
  let disposed = false;

  function setState(next: CameraState, nextError: CameraError | null = null): void {
    const changed = next !== state || nextError !== error;
    state = next;
    error = nextError;
    if (!changed) return;
    for (const listener of [...listeners]) {
      listener(next);
    }
  }

  function onTrackEnded(): void {
    // Only the held stream registers this listener, and every release path
    // removes it before stopping tracks, so this is always an unexpected end.
    if (disposed || !stream) return;
    tokens.invalidate();
    releaseStream();
    setState("lost");
  }

  function clearVideo(): void {
    if (video && video.srcObject !== null) video.srcObject = null;
  }

  /** Removes track listeners, stops every track, clears `srcObject`. */
  function releaseStream(): void {
    const held = stream;
    stream = null;
    clearVideo();
    if (!held) return;
    for (const track of held.getTracks()) {
      track.removeEventListener("ended", onTrackEnded);
    }
    stopAllTracks(held);
  }

  async function acquire(request: GetUserMedia): Promise<void> {
    let result;
    try {
      result = await withRequestToken(tokens, () => request(CAMERA_CONSTRAINTS), stopAllTracks);
    } catch (cause: unknown) {
      // Only current rejections reach here; stale ones resolve as "stale".
      const classified = classifyCameraError(cause);
      setState(classified.state, classified.error);
      return;
    }
    if (result.status === "stale") return;

    const acquired = result.value;
    if (acquired.getVideoTracks().length === 0) {
      stopAllTracks(acquired);
      setState("unavailable", { reason: "failed", errorName: null });
      return;
    }
    stream = acquired;
    for (const track of acquired.getTracks()) {
      track.addEventListener("ended", onTrackEnded);
    }
    if (video) video.srcObject = acquired;
    setState("active");
  }

  function start(): Promise<void> {
    if (disposed || state === "active") return Promise.resolve();
    if (pending) return pending;

    if (!isSecureContext()) {
      setState("unavailable", { reason: "insecure-origin", errorName: null });
      return Promise.resolve();
    }
    if (!getUserMedia) {
      setState("unavailable", { reason: "unsupported", errorName: null });
      return Promise.resolve();
    }

    // New request, new token: anything still outstanding becomes stale (2.12).
    tokens.invalidate();
    setState("requesting");
    const request = acquire(getUserMedia).finally(() => {
      if (pending === request) pending = null;
    });
    pending = request;
    return request;
  }

  function stop(): void {
    if (disposed) return;
    // Always invalidate, even with nothing pending (15.8, clean restart guarantee).
    tokens.invalidate();
    // A pending request is now stale; let the next start() issue a fresh one.
    pending = null;
    releaseStream();
    setState("stopped");
  }

  function attachVideo(next: VideoSink | null): void {
    if (disposed) return;
    if (video && video !== next) clearVideo();
    video = next;
    if (video && stream) video.srcObject = stream;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    tokens.invalidate();
    pending = null;
    releaseStream();
    video = null;
    listeners.clear();
  }

  return {
    get state() {
      return state;
    },
    get error() {
      return error;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    stop,
    getStream: () => stream,
    attachVideo,
    dispose,
  };
}

function stopAllTracks(target: MediaStream): void {
  for (const track of target.getTracks()) {
    track.stop();
  }
}

function errorNameOf(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "name" in error) {
    const { name } = error as { name: unknown };
    return typeof name === "string" ? name : null;
  }
  return null;
}

function defaultGetUserMedia(): GetUserMedia | null {
  const mediaDevices = globalThis.navigator?.mediaDevices;
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") return null;
  return (constraints) => mediaDevices.getUserMedia(constraints);
}

function defaultIsSecureContext(): boolean {
  // Browsers treat localhost as a secure context, so only real insecure origins fail.
  return globalThis.isSecureContext === true;
}
