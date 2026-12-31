/**
 * Video_Frame_Clock (M4.3 design "Video_Frame_Clock"; Requirements 1.1, 3.5).
 *
 * Identifies distinct camera frames with `requestVideoFrameCallback` (rVFC),
 * so the loop can tell a new Video_Frame from a new animation frame.
 *
 * Framework-independent: no Svelte, no DOM globals. The element is passed to
 * `start`, and support is detected on that element.
 *
 * Time bases. `captureTimeMs` and `presentationTimeMs` come from the frame
 * metadata and are on the raw `performance.now()` time base, never effect
 * time. The callback's own `now` argument is never used as a frame time.
 *
 * Frame_Time origin. The first frame after `start` selects the origin:
 * `"capture"` when it reports `captureTime`, otherwise `"presentation"`. The
 * origin stays fixed until the next `start`, so times of different origins
 * are never mixed. Under `"capture"`, a later frame without `captureTime` has
 * `frameTimeMs = NaN`.
 *
 * `stop` (Paused_State, camera stop, dispose) cancels the callback and resets
 * `frameId` to 0, so a frame seen before a pause never counts as new after it.
 */

/** The subset of `VideoFrameCallbackMetadata` the clock reads. */
export interface VideoFrameMetadataLike {
  readonly presentedFrames: number;
  readonly presentationTime: number;
  readonly captureTime?: number;
}

/** The subset of `HTMLVideoElement` the clock uses. Both methods are feature-detected. */
export interface VideoFrameCallbackSource {
  requestVideoFrameCallback?(callback: (now: number, metadata: VideoFrameMetadataLike) => void): number;
  cancelVideoFrameCallback?(handle: number): void;
}

export type FrameTimeOrigin = "capture" | "presentation";

export interface VideoFrameInfo {
  /** Increments once per observed Video_Frame; 0 before the first frame after `start`. */
  readonly frameId: number;
  /** `metadata.presentedFrames` of the last observed frame; 0 before the first. */
  readonly presentedFrames: number;
  /** `metadata.captureTime` in ms, or `null` when the frame did not report it. */
  readonly captureTimeMs: number | null;
  /** `metadata.presentationTime` in ms; `NaN` before the first frame or when not finite. */
  readonly presentationTimeMs: number;
  /** The Frame_Time of the selected origin; `NaN` when missing. */
  readonly frameTimeMs: number;
  /** Selected by the first frame after `start`; `null` before it. */
  readonly frameTimeOrigin: FrameTimeOrigin | null;
}

export interface VideoFrameClock {
  /** True while started on an element that supports rVFC. */
  readonly supported: boolean;
  /** Starts observing `video`. A no-op for the element already observed; replaces any other element. */
  start(video: VideoFrameCallbackSource): void;
  /** Cancels the callback and resets the frame state. Idempotent. */
  stop(): void;
  /** The latest frame. Reused object, valid until the next frame callback. */
  latest(): VideoFrameInfo;
}

interface MutableFrameInfo {
  frameId: number;
  presentedFrames: number;
  captureTimeMs: number | null;
  presentationTimeMs: number;
  frameTimeMs: number;
  frameTimeOrigin: FrameTimeOrigin | null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function createVideoFrameClock(): VideoFrameClock {
  const info: MutableFrameInfo = {
    frameId: 0,
    presentedFrames: 0,
    captureTimeMs: null,
    presentationTimeMs: Number.NaN,
    frameTimeMs: Number.NaN,
    frameTimeOrigin: null,
  };
  let source: VideoFrameCallbackSource | null = null;
  let handle: number | null = null;
  let supported = false;
  // Bumped on every start/stop, so a callback registered before cannot update state after.
  let generation = 0;

  function resetInfo(): void {
    info.frameId = 0;
    info.presentedFrames = 0;
    info.captureTimeMs = null;
    info.presentationTimeMs = Number.NaN;
    info.frameTimeMs = Number.NaN;
    info.frameTimeOrigin = null;
  }

  function register(video: VideoFrameCallbackSource, mine: number): void {
    const onFrame = (_now: number, metadata: VideoFrameMetadataLike): void => {
      if (mine !== generation) return;
      handle = null;
      const captureTimeMs = finiteOrNull(metadata.captureTime);
      const presentationTimeMs = finiteOrNull(metadata.presentationTime) ?? Number.NaN;
      if (info.frameTimeOrigin === null) info.frameTimeOrigin = captureTimeMs !== null ? "capture" : "presentation";
      info.frameId += 1;
      info.presentedFrames = finiteOrNull(metadata.presentedFrames) ?? info.presentedFrames;
      info.captureTimeMs = captureTimeMs;
      info.presentationTimeMs = presentationTimeMs;
      info.frameTimeMs = info.frameTimeOrigin === "capture" ? (captureTimeMs ?? Number.NaN) : presentationTimeMs;
      register(video, mine);
    };
    try {
      handle = video.requestVideoFrameCallback!(onFrame);
    } catch {
      // Treated as unsupported from now on; frame-based values become "not measured".
      handle = null;
      supported = false;
    }
  }

  function stop(): void {
    generation += 1;
    if (source !== null && handle !== null) {
      try {
        source.cancelVideoFrameCallback?.(handle);
      } catch {
        // The generation check already ignores a late callback.
      }
    }
    source = null;
    handle = null;
    supported = false;
    resetInfo();
  }

  return {
    get supported() {
      return supported;
    },
    start(video) {
      if (video === source) return;
      stop();
      source = video;
      if (typeof video.requestVideoFrameCallback !== "function") return;
      supported = true;
      register(video, generation);
      if (!supported) resetInfo();
    },
    stop,
    latest: () => info,
  };
}
