/**
 * Remote_Video freeze detection (R10.10). Reports `frozen = true` once the
 * Remote_Video has shown no new frame for `REMOTE_FREEZE_MS`, and `false` as
 * soon as frames resume.
 *
 * New frames are detected with `requestVideoFrameCallback` where the browser
 * has it, otherwise by polling `currentTime`. A check interval evaluates the
 * elapsed time; it runs at event rate (a few times per second), never per
 * frame through Svelte state. The view starts a watcher only while the
 * Peer_Connection is connected and stops it otherwise.
 *
 * Framework-independent: no Svelte.
 */
import { REMOTE_FREEZE_MS } from '@josschat/shared';

/** How often the elapsed time (and, without rVFC, `currentTime`) is checked. */
export const FRAME_CHECK_INTERVAL_MS = 500;

/** The part of `HTMLVideoElement` the watcher reads. */
export interface FrameSource {
  readonly currentTime: number;
  requestVideoFrameCallback?(callback: () => void): number;
  cancelVideoFrameCallback?(handle: number): void;
}

export interface FrameWatchOptions {
  readonly onFrozenChange: (frozen: boolean) => void;
  readonly freezeMs?: number;
  readonly now?: () => number;
  readonly setInterval?: (callback: () => void, ms: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}

/** Starts watching `video`. Returns a function that stops the watcher; it is idempotent. */
export function watchRemoteFrames(video: FrameSource, options: FrameWatchOptions): () => void {
  const freezeMs = options.freezeMs ?? REMOTE_FREEZE_MS;
  const now = options.now ?? (() => performance.now());
  const setTimer = options.setInterval ?? ((callback, ms) => globalThis.setInterval(callback, ms));
  const clearTimer =
    options.clearInterval ?? ((handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>));

  let stopped = false;
  let frozen = false;
  let lastFrameAt = now();
  let lastTime = video.currentTime;
  let frameHandle: number | null = null;
  const useFrameCallback =
    typeof video.requestVideoFrameCallback === 'function' && typeof video.cancelVideoFrameCallback === 'function';

  function onFrame(): void {
    if (stopped) return;
    lastFrameAt = now();
    if (frozen) setFrozen(false);
    frameHandle = video.requestVideoFrameCallback?.(onFrame) ?? null;
  }

  function setFrozen(next: boolean): void {
    if (next === frozen) return;
    frozen = next;
    options.onFrozenChange(next);
  }

  function check(): void {
    if (stopped) return;
    if (!useFrameCallback) {
      const time = video.currentTime;
      if (time !== lastTime) {
        lastTime = time;
        lastFrameAt = now();
      }
    }
    setFrozen(now() - lastFrameAt >= freezeMs);
  }

  if (useFrameCallback) frameHandle = video.requestVideoFrameCallback?.(onFrame) ?? null;
  const interval = setTimer(check, FRAME_CHECK_INTERVAL_MS);

  return () => {
    if (stopped) return;
    stopped = true;
    clearTimer(interval);
    if (frameHandle !== null) video.cancelVideoFrameCallback?.(frameHandle);
    frameHandle = null;
  };
}
