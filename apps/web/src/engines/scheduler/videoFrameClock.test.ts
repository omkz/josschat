import { describe, expect, it } from "vitest";
import { createVideoFrameClock, type VideoFrameCallbackSource, type VideoFrameMetadataLike } from "./videoFrameClock";

/** Fake element with a controllable rVFC: `present` delivers one frame to the pending callback. */
function createFakeVideo() {
  let nextHandle = 1;
  const pending = new Map<number, (now: number, metadata: VideoFrameMetadataLike) => void>();
  let cancelled = 0;
  const element: VideoFrameCallbackSource = {
    requestVideoFrameCallback(callback) {
      const handle = nextHandle++;
      pending.set(handle, callback);
      return handle;
    },
    cancelVideoFrameCallback(handle) {
      if (pending.delete(handle)) cancelled += 1;
    },
  };
  return {
    element,
    present(metadata: VideoFrameMetadataLike) {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const cb of callbacks) cb(123_456, metadata);
    },
    get pendingCount() {
      return pending.size;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

describe("Video_Frame_Clock", () => {
  it("counts observed frames and copies presentedFrames, keeping one callback registered", () => {
    const clock = createVideoFrameClock();
    const video = createFakeVideo();
    clock.start(video.element);
    expect(clock.supported).toBe(true);
    expect(clock.latest().frameId).toBe(0);
    expect(clock.latest().frameTimeOrigin).toBeNull();
    video.present({ presentedFrames: 10, presentationTime: 100, captureTime: 90 });
    video.present({ presentedFrames: 13, presentationTime: 200, captureTime: 190 });
    const info = clock.latest();
    expect(info.frameId).toBe(2);
    // A presentedFrames jump of 3 means two frames the page never saw.
    expect(info.presentedFrames).toBe(13);
    expect(video.pendingCount).toBe(1);
  });

  it("selects the capture origin from the first frame and never mixes in presentation times", () => {
    const clock = createVideoFrameClock();
    const video = createFakeVideo();
    clock.start(video.element);
    video.present({ presentedFrames: 1, presentationTime: 100, captureTime: 80 });
    expect(clock.latest()).toMatchObject({ frameTimeOrigin: "capture", frameTimeMs: 80, captureTimeMs: 80, presentationTimeMs: 100 });
    video.present({ presentedFrames: 2, presentationTime: 133 });
    const info = clock.latest();
    expect(info.frameTimeOrigin).toBe("capture");
    expect(info.captureTimeMs).toBeNull();
    expect(info.presentationTimeMs).toBe(133);
    expect(Number.isNaN(info.frameTimeMs)).toBe(true);
  });

  it("selects the presentation origin when the first frame has no capture time, and never uses the callback's now", () => {
    const clock = createVideoFrameClock();
    const video = createFakeVideo();
    clock.start(video.element);
    video.present({ presentedFrames: 1, presentationTime: 100 });
    video.present({ presentedFrames: 2, presentationTime: 133, captureTime: 120 });
    expect(clock.latest()).toMatchObject({ frameTimeOrigin: "presentation", frameTimeMs: 133, captureTimeMs: 120 });
  });

  it("stop cancels the callback, resets the frame state and ignores a late callback", () => {
    const clock = createVideoFrameClock();
    const video = createFakeVideo();
    clock.start(video.element);
    video.present({ presentedFrames: 1, presentationTime: 100, captureTime: 90 });
    clock.stop();
    expect(video.cancelled).toBe(1);
    expect(clock.supported).toBe(false);
    expect(clock.latest()).toMatchObject({ frameId: 0, presentedFrames: 0, frameTimeOrigin: null, captureTimeMs: null });
    expect(Number.isNaN(clock.latest().frameTimeMs)).toBe(true);
  });

  it("a restart selects the origin again and starts frame ids from 1", () => {
    const clock = createVideoFrameClock();
    const video = createFakeVideo();
    clock.start(video.element);
    video.present({ presentedFrames: 1, presentationTime: 100, captureTime: 90 });
    clock.stop();
    clock.start(video.element);
    video.present({ presentedFrames: 5, presentationTime: 400 });
    expect(clock.latest()).toMatchObject({ frameId: 1, frameTimeOrigin: "presentation", frameTimeMs: 400 });
  });

  it("swapping the element cancels the old callback; frames of the old element are ignored", () => {
    const clock = createVideoFrameClock();
    const first = createFakeVideo();
    const second = createFakeVideo();
    clock.start(first.element);
    first.present({ presentedFrames: 1, presentationTime: 100 });
    clock.start(second.element);
    expect(first.cancelled).toBe(1);
    first.present({ presentedFrames: 2, presentationTime: 133 });
    expect(clock.latest().frameId).toBe(0);
    second.present({ presentedFrames: 7, presentationTime: 140 });
    expect(clock.latest()).toMatchObject({ frameId: 1, presentedFrames: 7 });
  });

  it("start with the element already observed is a no-op", () => {
    const clock = createVideoFrameClock();
    const video = createFakeVideo();
    clock.start(video.element);
    video.present({ presentedFrames: 1, presentationTime: 100 });
    clock.start(video.element);
    expect(clock.latest().frameId).toBe(1);
    expect(video.pendingCount).toBe(1);
  });

  it("reports unsupported for an element without rVFC, or when registration throws", () => {
    const clock = createVideoFrameClock();
    clock.start({});
    expect(clock.supported).toBe(false);
    expect(clock.latest().frameId).toBe(0);
    const throwing: VideoFrameCallbackSource = {
      requestVideoFrameCallback() {
        throw new Error("not allowed");
      },
    };
    clock.start(throwing);
    expect(clock.supported).toBe(false);
  });

  it("latest returns the same reused object", () => {
    const clock = createVideoFrameClock();
    const video = createFakeVideo();
    clock.start(video.element);
    const before = clock.latest();
    video.present({ presentedFrames: 1, presentationTime: 100 });
    expect(clock.latest()).toBe(before);
  });
});
