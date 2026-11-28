import { describe, expect, it } from "vitest";
import {
  CAMERA_CONSTRAINTS,
  classifyCameraError,
  createCameraController,
  type CameraState,
  type GetUserMedia,
} from "./cameraController";

// --- Mocks ---------------------------------------------------------------
// Every MediaStream, MediaStreamTrack, <video> sink, getUserMedia and
// DOMException below is a MOCK. These tests verify CameraController's state
// machine and resource handling only; they do not exercise a real camera.

interface MockTrack {
  kind: "video" | "audio";
  stopped: boolean;
  /** Registered "ended" listeners, to check listener cleanup. */
  endedListeners: Set<() => void>;
  stop(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  /** Simulates the browser ending the track (device unplugged, permission revoked). */
  end(): void;
}

function mockTrack(kind: "video" | "audio" = "video"): MockTrack {
  // Like a real MediaStreamTrack, stop() does not fire "ended".
  const endedListeners = new Set<() => void>();
  return {
    kind,
    stopped: false,
    endedListeners,
    stop() {
      this.stopped = true;
    },
    addEventListener(type, listener) {
      if (type === "ended") endedListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "ended") endedListeners.delete(listener);
    },
    end() {
      this.stopped = true;
      for (const listener of [...endedListeners]) listener();
    },
  };
}

/** Mock of the `<video>` element's `srcObject` slot. */
function mockVideo(): { srcObject: MediaProvider | null } {
  return { srcObject: null };
}

function mockStream(tracks: MockTrack[] = [mockTrack()]): MediaStream {
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  } as unknown as MediaStream;
}

/** Mock helper: a promise settled by the test, standing in for a pending browser call. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Mock `getUserMedia`: records constraints and returns test-controlled deferred promises. */
function mockGetUserMedia() {
  const calls: MediaStreamConstraints[] = [];
  const requests: ReturnType<typeof deferred<MediaStream>>[] = [];
  const fn: GetUserMedia = (constraints) => {
    calls.push(constraints);
    const d = deferred<MediaStream>();
    requests.push(d);
    return d.promise;
  };
  return { fn, calls, requests };
}

/** Mock of a `DOMException` rejection: only `name` matters to the controller. */
function mockDomError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

/** Controller wired to the mock `getUserMedia` in a mocked secure context. */
function setup() {
  const gum = mockGetUserMedia();
  const camera = createCameraController({ getUserMedia: gum.fn, isSecureContext: () => true });
  const states: CameraState[] = [];
  camera.subscribe((s) => states.push(s));
  return { gum, camera, states };
}

describe("CameraController", () => {
  it("starts idle with no stream", () => {
    const { camera } = setup();
    expect(camera.state).toBe("idle");
    expect(camera.error).toBeNull();
    expect(camera.getStream()).toBeNull();
  });

  it("requests video only at 480p ideal with no microphone", async () => {
    const { gum, camera } = setup();
    const started = camera.start();
    expect(gum.calls).toEqual([CAMERA_CONSTRAINTS]);
    expect(CAMERA_CONSTRAINTS.audio).toBe(false);
    expect(CAMERA_CONSTRAINTS.video).toMatchObject({ height: { ideal: 480 } });
    gum.requests[0]!.resolve(mockStream());
    await started;
  });

  it("reports requesting then active and exposes the stream on grant", async () => {
    const { gum, camera, states } = setup();
    const started = camera.start();
    expect(camera.state).toBe("requesting");
    const stream = mockStream();
    gum.requests[0]!.resolve(stream);
    await started;
    expect(camera.state).toBe("active");
    expect(camera.getStream()).toBe(stream);
    expect(states).toEqual(["requesting", "active"]);
  });

  it("ignores further start calls while a request is pending", async () => {
    const { gum, camera } = setup();
    const first = camera.start();
    const second = camera.start();
    expect(second).toBe(first);
    expect(gum.calls).toHaveLength(1);
    gum.requests[0]!.resolve(mockStream());
    await first;
    await camera.start(); // active: no new request
    expect(gum.calls).toHaveLength(1);
  });

  it.each([
    ["NotAllowedError", "denied", "permission-denied"],
    ["NotFoundError", "unavailable", "no-device"],
    ["NotReadableError", "unavailable", "busy"],
    ["AbortError", "unavailable", "failed"],
  ] as const)("classifies %s as %s/%s", async (name, state, reason) => {
    const { gum, camera } = setup();
    const started = camera.start();
    gum.requests[0]!.reject(mockDomError(name));
    await expect(started).resolves.toBeUndefined();
    expect(camera.state).toBe(state);
    expect(camera.error).toEqual({ reason, errorName: name });
    expect(camera.getStream()).toBeNull();
  });

  it("allows a retry after a failure", async () => {
    const { gum, camera } = setup();
    const first = camera.start();
    gum.requests[0]!.reject(mockDomError("NotAllowedError"));
    await first;
    const retry = camera.start();
    expect(gum.calls).toHaveLength(2);
    gum.requests[1]!.resolve(mockStream());
    await retry;
    expect(camera.state).toBe("active");
    expect(camera.error).toBeNull();
  });

  it("reports insecure-origin without calling getUserMedia", async () => {
    const gum = mockGetUserMedia();
    const camera = createCameraController({ getUserMedia: gum.fn, isSecureContext: () => false });
    await camera.start();
    expect(gum.calls).toHaveLength(0);
    expect(camera.state).toBe("unavailable");
    expect(camera.error?.reason).toBe("insecure-origin");
  });

  it("reports unsupported when getUserMedia is missing", async () => {
    const camera = createCameraController({ getUserMedia: null, isSecureContext: () => true });
    await camera.start();
    expect(camera.state).toBe("unavailable");
    expect(camera.error?.reason).toBe("unsupported");
  });

  it("stops a stream without a video track and reports failure", async () => {
    const { gum, camera } = setup();
    const audio = mockTrack("audio");
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([audio]));
    await started;
    expect(audio.stopped).toBe(true);
    expect(camera.state).toBe("unavailable");
    expect(camera.getStream()).toBeNull();
  });

  it("stop() stops every held track and reports stopped", async () => {
    const { gum, camera } = setup();
    const track = mockTrack();
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([track]));
    await started;
    camera.stop();
    expect(track.stopped).toBe(true);
    expect(camera.state).toBe("stopped");
    expect(camera.getStream()).toBeNull();
  });
});

describe("CameraController Request_Token and clean restart", () => {
  it("stop() while pending reports stopped and stops the late stream's tracks", async () => {
    const { gum, camera, states } = setup();
    const video = mockVideo();
    camera.attachVideo(video);
    const started = camera.start();
    camera.stop();
    expect(camera.state).toBe("stopped");

    const late = mockTrack();
    gum.requests[0]!.resolve(mockStream([late]));
    await started;

    expect(late.stopped).toBe(true);
    expect(late.endedListeners.size).toBe(0);
    expect(camera.state).toBe("stopped");
    expect(camera.getStream()).toBeNull();
    expect(video.srcObject).toBeNull();
    expect(states).toEqual(["requesting", "stopped"]);
  });

  it("dispose() while pending stops the late stream and reports nothing", async () => {
    const { gum, camera, states } = setup();
    const started = camera.start();
    camera.dispose();
    const late = mockTrack();
    gum.requests[0]!.resolve(mockStream([late]));
    await started;
    expect(late.stopped).toBe(true);
    expect(camera.getStream()).toBeNull();
    expect(states).toEqual(["requesting"]);
  });

  it("discards a rejection that settles after stop() without a state change", async () => {
    const { gum, camera, states } = setup();
    const started = camera.start();
    camera.stop();
    gum.requests[0]!.reject(mockDomError("NotAllowedError"));
    await expect(started).resolves.toBeUndefined();
    expect(camera.state).toBe("stopped");
    expect(camera.error).toBeNull();
    expect(states).toEqual(["requesting", "stopped"]);
  });

  it("start() after stop-while-pending issues a fresh request; the old one stays stale", async () => {
    const { gum, camera } = setup();
    const first = camera.start();
    camera.stop();
    const second = camera.start();
    expect(second).not.toBe(first);
    expect(gum.calls).toHaveLength(2);

    const fresh = mockStream();
    gum.requests[1]!.resolve(fresh);
    await second;
    const old = mockTrack();
    gum.requests[0]!.resolve(mockStream([old]));
    await first;

    expect(old.stopped).toBe(true);
    expect(camera.state).toBe("active");
    expect(camera.getStream()).toBe(fresh);
  });

  it("attaches the active stream to the video and clears srcObject on stop", async () => {
    const { gum, camera } = setup();
    const video = mockVideo();
    camera.attachVideo(video);
    const started = camera.start();
    const stream = mockStream();
    gum.requests[0]!.resolve(stream);
    await started;
    expect(video.srcObject).toBe(stream);

    camera.stop();
    expect(video.srcObject).toBeNull();
  });

  it("attaching a video while active sets srcObject; detaching clears it", async () => {
    const { gum, camera } = setup();
    const started = camera.start();
    const stream = mockStream();
    gum.requests[0]!.resolve(stream);
    await started;
    const video = mockVideo();
    camera.attachVideo(video);
    expect(video.srcObject).toBe(stream);
    camera.attachVideo(null);
    expect(video.srcObject).toBeNull();
  });

  it("restarts to active with a new stream after stop, without leftovers", async () => {
    const { gum, camera, states } = setup();
    const video = mockVideo();
    camera.attachVideo(video);
    const first = camera.start();
    const oldTrack = mockTrack();
    gum.requests[0]!.resolve(mockStream([oldTrack]));
    await first;
    camera.stop();
    expect(oldTrack.endedListeners.size).toBe(0);

    const second = camera.start();
    expect(gum.calls).toHaveLength(2);
    const fresh = mockStream();
    gum.requests[1]!.resolve(fresh);
    await second;

    expect(camera.state).toBe("active");
    expect(camera.getStream()).toBe(fresh);
    expect(video.srcObject).toBe(fresh);
    expect(states).toEqual(["requesting", "active", "stopped", "requesting", "active"]);
  });

  it("reports lost when a track ends unexpectedly and releases every resource", async () => {
    const { gum, camera, states } = setup();
    const video = mockVideo();
    camera.attachVideo(video);
    const videoTrack = mockTrack();
    const extra = mockTrack();
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([videoTrack, extra]));
    await started;

    videoTrack.end();

    expect(camera.state).toBe("lost");
    expect(camera.getStream()).toBeNull();
    expect(video.srcObject).toBeNull();
    expect(extra.stopped).toBe(true);
    expect(videoTrack.endedListeners.size).toBe(0);
    expect(extra.endedListeners.size).toBe(0);
    expect(states).toEqual(["requesting", "active", "lost"]);

    // Retry from lost works.
    const retry = camera.start();
    gum.requests[1]!.resolve(mockStream());
    await retry;
    expect(camera.state).toBe("active");
  });

  it("does not report lost for tracks stopped by stop()", async () => {
    const { gum, camera, states } = setup();
    const track = mockTrack();
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([track]));
    await started;
    camera.stop();
    track.end(); // even a late browser "ended" event has no listener left
    expect(camera.state).toBe("stopped");
    expect(states).toEqual(["requesting", "active", "stopped"]);
  });

  it("stop() with nothing pending still invalidates and reports stopped", () => {
    const { camera, states } = setup();
    camera.stop();
    expect(camera.state).toBe("stopped");
    expect(states).toEqual(["stopped"]);
  });
});

describe("classifyCameraError", () => {
  it("treats non-error values as a generic failure", () => {
    expect(classifyCameraError("boom")).toEqual({
      state: "unavailable",
      error: { reason: "failed", errorName: null },
    });
  });
});

describe("CameraController failure paths (Requirements 2.3 to 2.6)", () => {
  it.each([
    // [mocked DOMException name, expected state, expected reason]
    ["PermissionDeniedError", "denied", "permission-denied"], // legacy Chrome
    ["SecurityError", "denied", "permission-denied"], // permissions policy
    ["DevicesNotFoundError", "unavailable", "no-device"], // legacy Chrome
    ["TrackStartError", "unavailable", "busy"], // legacy Chrome
    ["OverconstrainedError", "unavailable", "failed"],
    ["TypeError", "unavailable", "failed"],
  ] as const)("classifies mocked %s as %s/%s", async (name, state, reason) => {
    const { gum, camera, states } = setup();
    const started = camera.start();
    gum.requests[0]!.reject(mockDomError(name));
    await started;
    expect(camera.state).toBe(state);
    expect(camera.error).toEqual({ reason, errorName: name });
    expect(states).toEqual(["requesting", state]);
  });

  it("classifies a synchronous throw from the mocked getUserMedia", async () => {
    const camera = createCameraController({
      getUserMedia: () => {
        throw mockDomError("NotAllowedError");
      },
      isSecureContext: () => true,
    });
    await expect(camera.start()).resolves.toBeUndefined();
    expect(camera.state).toBe("denied");
    expect(camera.error).toEqual({ reason: "permission-denied", errorName: "NotAllowedError" });
  });

  it("insecure origin reports a full error, never calls getUserMedia, even on retry", async () => {
    const gum = mockGetUserMedia();
    const camera = createCameraController({ getUserMedia: gum.fn, isSecureContext: () => false });
    const states: CameraState[] = [];
    camera.subscribe((s) => states.push(s));
    await camera.start();
    await camera.start();
    expect(gum.calls).toHaveLength(0);
    expect(camera.state).toBe("unavailable");
    expect(camera.error).toEqual({ reason: "insecure-origin", errorName: null });
    expect(camera.getStream()).toBeNull();
    // Never passes through "requesting": no request was issued.
    expect(states.every((s) => s === "unavailable")).toBe(true);
  });

  it("insecure origin takes precedence over a missing getUserMedia", async () => {
    const camera = createCameraController({ getUserMedia: null, isSecureContext: () => false });
    await camera.start();
    expect(camera.error).toEqual({ reason: "insecure-origin", errorName: null });
  });

  it("reports unsupported and no-video-track errors with a null errorName", async () => {
    const unsupported = createCameraController({ getUserMedia: null, isSecureContext: () => true });
    await unsupported.start();
    expect(unsupported.error).toEqual({ reason: "unsupported", errorName: null });

    const { gum, camera } = setup();
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([mockTrack("audio")]));
    await started;
    expect(camera.error).toEqual({ reason: "failed", errorName: null });
  });

  it("allows a retry after busy and clears the error while requesting", async () => {
    const { gum, camera, states } = setup();
    const first = camera.start();
    gum.requests[0]!.reject(mockDomError("NotReadableError"));
    await first;
    expect(camera.error?.reason).toBe("busy");
    const retry = camera.start();
    expect(camera.state).toBe("requesting");
    expect(camera.error).toBeNull();
    gum.requests[1]!.resolve(mockStream());
    await retry;
    expect(states).toEqual(["requesting", "unavailable", "requesting", "active"]);
  });

  it("stop() after a failure clears the error", async () => {
    const { gum, camera } = setup();
    const started = camera.start();
    gum.requests[0]!.reject(mockDomError("NotFoundError"));
    await started;
    camera.stop();
    expect(camera.state).toBe("stopped");
    expect(camera.error).toBeNull();
  });
});

describe("CameraController single-flight start (Requirement 2.11)", () => {
  it("repeated start calls while pending keep one request and one requesting notification", async () => {
    const { gum, camera, states } = setup();
    const first = camera.start();
    const others = [camera.start(), camera.start(), camera.start()];
    for (const p of others) expect(p).toBe(first);
    expect(gum.calls).toHaveLength(1);
    expect(states).toEqual(["requesting"]);
    gum.requests[0]!.resolve(mockStream());
    await Promise.all([first, ...others]);
    expect(states).toEqual(["requesting", "active"]);
  });

  it("start calls while a request is pending do not change the eventual failure", async () => {
    const { gum, camera, states } = setup();
    const first = camera.start();
    void camera.start();
    gum.requests[0]!.reject(mockDomError("NotAllowedError"));
    await first;
    expect(gum.calls).toHaveLength(1);
    expect(states).toEqual(["requesting", "denied"]);
  });
});

describe("CameraController stale results (Requirements 2.13, 2.14, 17.9)", () => {
  it("a stream resolving after dispose() is never attached to an attached video", async () => {
    const { gum, camera } = setup();
    const video = mockVideo();
    camera.attachVideo(video);
    const started = camera.start();
    camera.dispose();
    const late = mockTrack();
    const extra = mockTrack("audio");
    gum.requests[0]!.resolve(mockStream([late, extra]));
    await started;
    expect(late.stopped).toBe(true);
    expect(extra.stopped).toBe(true);
    expect(late.endedListeners.size).toBe(0);
    expect(video.srcObject).toBeNull();
    expect(camera.state).not.toBe("active");
  });

  it("a superseded stream is not attached, even after the fresh one is active", async () => {
    const { gum, camera, states } = setup();
    const video = mockVideo();
    camera.attachVideo(video);
    const first = camera.start();
    camera.stop();
    const second = camera.start();
    const fresh = mockStream();
    gum.requests[1]!.resolve(fresh);
    await second;
    const oldTracks = [mockTrack(), mockTrack()];
    const old = mockStream(oldTracks);
    gum.requests[0]!.resolve(old);
    await first;
    expect(oldTracks.every((t) => t.stopped && t.endedListeners.size === 0)).toBe(true);
    expect(video.srcObject).toBe(fresh);
    expect(camera.getStream()).toBe(fresh);
    // "active" reported exactly once, for the fresh stream.
    expect(states).toEqual(["requesting", "stopped", "requesting", "active"]);
  });

  it("a stale stream is not attached to a video attached after it settles", async () => {
    const { gum, camera } = setup();
    const started = camera.start();
    camera.stop();
    gum.requests[0]!.resolve(mockStream());
    await started;
    const video = mockVideo();
    camera.attachVideo(video);
    expect(video.srcObject).toBeNull();
  });

  it("a stale rejection while a newer request is pending keeps requesting", async () => {
    const { gum, camera, states } = setup();
    const first = camera.start();
    camera.stop();
    const second = camera.start();
    gum.requests[0]!.reject(mockDomError("NotReadableError"));
    await first;
    expect(camera.state).toBe("requesting");
    expect(camera.error).toBeNull();
    gum.requests[1]!.resolve(mockStream());
    await second;
    expect(camera.state).toBe("active");
    expect(states).toEqual(["requesting", "stopped", "requesting", "active"]);
  });

  it("a rejection settling after dispose() is discarded silently", async () => {
    const { gum, camera, states } = setup();
    const started = camera.start();
    camera.dispose();
    gum.requests[0]!.reject(mockDomError("NotAllowedError"));
    await expect(started).resolves.toBeUndefined();
    expect(camera.state).toBe("requesting");
    expect(camera.error).toBeNull();
    expect(states).toEqual(["requesting"]);
  });
});

describe("CameraController track loss (Requirement 2.9)", () => {
  it("a second ended event after lost is ignored", async () => {
    const { gum, camera, states } = setup();
    const a = mockTrack();
    const b = mockTrack();
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([a, b]));
    await started;
    a.end();
    b.end();
    expect(states).toEqual(["requesting", "active", "lost"]);
    expect(camera.error).toBeNull();
  });

  it("stop() after lost reports stopped", async () => {
    const { gum, camera } = setup();
    const track = mockTrack();
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([track]));
    await started;
    track.end();
    camera.stop();
    expect(camera.state).toBe("stopped");
  });
});

describe("CameraController subscribers and disposal", () => {
  it("every subscriber receives each transition exactly once; unsubscribe stops delivery", async () => {
    const { gum, camera } = setup();
    const a: CameraState[] = [];
    const b: CameraState[] = [];
    camera.subscribe((s) => a.push(s));
    const unsubscribeB = camera.subscribe((s) => b.push(s));
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream());
    await started;
    unsubscribeB();
    camera.stop();
    camera.stop(); // same state again: no duplicate notification
    expect(a).toEqual(["requesting", "active", "stopped"]);
    expect(b).toEqual(["requesting", "active"]);
  });

  it("dispose() releases an active stream, clears the video and silences listeners", async () => {
    const { gum, camera, states } = setup();
    const video = mockVideo();
    camera.attachVideo(video);
    const track = mockTrack();
    const started = camera.start();
    gum.requests[0]!.resolve(mockStream([track]));
    await started;
    camera.dispose();
    expect(track.stopped).toBe(true);
    expect(track.endedListeners.size).toBe(0);
    expect(video.srcObject).toBeNull();
    expect(camera.getStream()).toBeNull();
    expect(states).toEqual(["requesting", "active"]);
  });

  it("start(), stop() and attachVideo() are no-ops after dispose()", async () => {
    const { gum, camera, states } = setup();
    camera.dispose();
    await camera.start();
    camera.stop();
    const video = mockVideo();
    camera.attachVideo(video);
    expect(gum.calls).toHaveLength(0);
    expect(camera.state).toBe("idle");
    expect(states).toEqual([]);
  });
});
