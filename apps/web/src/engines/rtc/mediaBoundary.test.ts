import { CAPTURE_FPS } from "@josschat/shared";
import { describe, expect, it } from "vitest";
import type { RenderEngineState, RenderEngineStateListener } from "../render/renderEngine";
import { createMediaBoundary, MICROPHONE_CONSTRAINTS, type MediaSenders, type OutgoingSender } from "./mediaBoundary";
import { createPeerSession, type PeerConnectionLike } from "./peerConnection";
import { createSignalRouter } from "./signalRouter";

// --- Mocks ---------------------------------------------------------------
// Every MediaStreamTrack, MediaStream, canvas, RTCRtpSender, Render_Engine and
// getUserMedia below is a MOCK. These sanity tests check the boundary's track
// bookkeeping only; they do not capture a real canvas or open a microphone.
// The RTCPeerConnection in the "never renegotiates" suite is a MOCK as well.

interface MockTrack {
  kind: "audio" | "video";
  label: string;
  enabled: boolean;
  readyState: "live" | "ended";
  stop(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  end(): void;
}

function mockTrack(kind: "audio" | "video", label: string): MockTrack {
  const listeners = new Set<() => void>();
  return {
    kind,
    label,
    enabled: true,
    readyState: "live",
    stop() {
      this.readyState = "ended";
    },
    addEventListener(type, listener) {
      if (type === "ended") listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === "ended") listeners.delete(listener);
    },
    end() {
      this.readyState = "ended";
      for (const listener of [...listeners]) listener();
    },
  };
}

function mockStream(tracks: MockTrack[]): MediaStream {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  } as unknown as MediaStream;
}

/** Mock Composite_Canvas: records `captureStream` calls and the tracks it produced. */
function mockCanvas(label: string) {
  const captured: MockTrack[] = [];
  const fpsCalls: number[] = [];
  const canvas = {
    captureStream(fps: number) {
      fpsCalls.push(fps);
      const track = mockTrack("video", `${label}#${captured.length}`);
      captured.push(track);
      return mockStream([track]);
    },
  } as unknown as HTMLCanvasElement;
  return { canvas, captured, fpsCalls };
}

/** Mock Render_Engine exposing only `canvas` and `onStateChange`. */
function mockRender(initial: HTMLCanvasElement | null) {
  const listeners = new Set<RenderEngineStateListener>();
  return {
    canvas: initial,
    onStateChange(listener: RenderEngineStateListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(state: RenderEngineState) {
      for (const listener of [...listeners]) listener(state, null);
    },
    listenerCount: () => listeners.size,
  };
}

/** Mock RTCRtpSender: `replaceTrack` resolves on the next microtask and is recorded. */
function mockSender(initial: MockTrack | null) {
  const calls: (MockTrack | null)[] = [];
  const sender = {
    track: initial as unknown as MediaStreamTrack | null,
    async replaceTrack(track: MediaStreamTrack | null) {
      calls.push(track as unknown as MockTrack | null);
      await Promise.resolve();
      sender.track = track;
    },
  };
  return { sender: sender as OutgoingSender, calls };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(options: { mic?: () => Promise<MediaStream>; now?: () => number } = {}) {
  const first = mockCanvas("canvasA");
  const render = mockRender(first.canvas);
  const micRequests: MediaStreamConstraints[] = [];
  const blanks: MockTrack[] = [];
  const boundary = createMediaBoundary({
    render,
    isSecureContext: () => true,
    getUserMedia: (constraints) => {
      micRequests.push(constraints);
      return options.mic ? options.mic() : Promise.resolve(mockStream([mockTrack("audio", "mic")]));
    },
    createBlankSource: () => {
      const track = mockTrack("video", "blank");
      blanks.push(track);
      return { track: track as unknown as MediaStreamTrack, dispose: () => track.stop() };
    },
    ...(options.now ? { now: options.now } : {}),
  });
  return { boundary, render, first, micRequests, blanks };
}

function attachTo(boundary: ReturnType<typeof setup>["boundary"], matchId: string) {
  const video = mockSender(boundary.getOutgoingVideoTrack() as unknown as MockTrack);
  const audio = mockSender(boundary.getMicTrack() as unknown as MockTrack | null);
  const senders: MediaSenders = { matchId, videoSender: video.sender, audioSender: audio.sender };
  boundary.attach(senders);
  return { video, audio };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("mediaBoundary (sanity, mocks)", () => {
  it("captures the canvas at CAPTURE_FPS and requests audio only", async () => {
    const { boundary, first, micRequests } = setup();
    await boundary.start();
    expect(first.fpsCalls).toEqual([CAPTURE_FPS]);
    expect(micRequests).toEqual([MICROPHONE_CONSTRAINTS]);
    expect(MICROPHONE_CONSTRAINTS).toEqual({ audio: true, video: false });
    expect(boundary.getOutgoingVideoTrack()).toBe(first.captured[0]);
    expect(boundary.snapshot).toMatchObject({ active: true, mic: "active", videoSource: "canvas" });
  });

  it("mute toggles track.enabled without replaceTrack", async () => {
    const { boundary } = setup();
    await boundary.start();
    const { audio } = attachTo(boundary, "m1");
    const micTrack = boundary.getMicTrack() as unknown as MockTrack;
    expect(boundary.setMuted(true).applied).toBe(true);
    expect(micTrack.enabled).toBe(false);
    boundary.setMuted(false);
    expect(micTrack.enabled).toBe(true);
    await flush();
    expect(audio.calls).toEqual([]);
  });

  it("camera-off sends the blank track and camera-on restores the canvas track", async () => {
    const { boundary, first, blanks } = setup();
    await boundary.start();
    const { video } = attachTo(boundary, "m1");
    expect((await boundary.setCameraOff(true)).applied).toBe(true);
    expect(video.calls).toEqual([blanks[0]]);
    expect(boundary.snapshot.videoSource).toBe("blank");
    await boundary.setCameraOff(false);
    expect(video.calls).toEqual([blanks[0], first.captured[0]]);
    expect(first.captured[0]!.readyState).toBe("live");
  });

  it("replaces the track on a new canvas, stops the old one, ignores a same-canvas restore", async () => {
    const { boundary, render, first } = setup();
    await boundary.start();
    const { video } = attachTo(boundary, "m1");
    render.emit("ready"); // restore on the same canvas
    await flush();
    expect(video.calls).toEqual([]);
    expect(first.fpsCalls).toHaveLength(1);

    const second = mockCanvas("canvasB");
    render.canvas = second.canvas;
    render.emit("ready");
    await flush();
    expect(video.calls).toEqual([second.captured[0]]);
    expect(first.captured[0]!.readyState).toBe("ended");
  });

  it("keeps the blank track while camera-off when the canvas is replaced", async () => {
    const { boundary, render, first, blanks } = setup();
    await boundary.start();
    const { video } = attachTo(boundary, "m1");
    await boundary.setCameraOff(true);
    const second = mockCanvas("canvasB");
    render.canvas = second.canvas;
    render.emit("ready");
    await flush();
    expect(video.calls).toEqual([blanks[0]]);
    expect(first.captured[0]!.readyState).toBe("ended");
    await boundary.setCameraOff(false);
    expect(video.calls).toEqual([blanks[0], second.captured[0]]);
  });

  it("mic retry attaches the new track via replaceTrack", async () => {
    let fail = true;
    const { boundary } = setup({
      mic: () =>
        fail
          ? Promise.reject(new DOMException("denied", "NotAllowedError"))
          : Promise.resolve(mockStream([mockTrack("audio", "mic2")])),
    });
    await boundary.start();
    expect(boundary.snapshot.mic).toBe("denied");
    const { audio } = attachTo(boundary, "m1");
    boundary.setMuted(true);
    fail = false;
    await boundary.retryMic();
    const micTrack = boundary.getMicTrack() as unknown as MockTrack;
    expect(micTrack.label).toBe("mic2");
    expect(micTrack.enabled).toBe(false);
    expect(audio.calls).toEqual([micTrack]);
  });

  it("does not attach a mic result to the senders of a Match that ended meanwhile", async () => {
    const pending = deferred<MediaStream>();
    const { boundary } = setup({ mic: () => pending.promise });
    const started = boundary.start();
    const old = attachTo(boundary, "m1");
    boundary.detach("m1");
    const next = attachTo(boundary, "m2");
    const track = mockTrack("audio", "late");
    pending.resolve(mockStream([track]));
    await started;
    await flush();
    expect(old.audio.calls).toEqual([]);
    expect(next.audio.calls).toEqual([track]);
  });

  it("stops a mic result that settles after Stop, and stop() stops every outgoing track", async () => {
    const pending = deferred<MediaStream>();
    const { boundary, first, blanks, render } = setup({ mic: () => pending.promise });
    const started = boundary.start();
    await boundary.setCameraOff(true);
    expect(boundary.getOutgoingVideoTrack()).toBe(blanks[0]);
    boundary.stop();
    const late = mockTrack("audio", "late");
    pending.resolve(mockStream([late]));
    await started;
    await flush();
    expect(late.readyState).toBe("ended");
    expect(first.captured[0]!.readyState).toBe("ended");
    expect(blanks[0]!.readyState).toBe("ended");
    expect(boundary.snapshot).toMatchObject({ active: false, mic: "off", videoSource: "none" });
    boundary.dispose();
    expect(render.listenerCount()).toBe(0);
  });
});

describe("mediaBoundary lifetimes and timing (mocks)", () => {
  it("stops a mic result that settles after dispose", async () => {
    const pending = deferred<MediaStream>();
    const { boundary } = setup({ mic: () => pending.promise });
    const started = boundary.start();
    boundary.dispose();
    const late = mockTrack("audio", "late");
    const extraVideo = mockTrack("video", "unexpected");
    pending.resolve(mockStream([late, extraVideo]));
    await started;
    await flush();
    expect(late.readyState).toBe("ended");
    expect(extraVideo.readyState).toBe("ended");
    expect(boundary.getMicTrack()).toBeNull();
    expect(boundary.getOutgoingVideoTrack()).toBeNull();
  });

  it("reports the locally measured elapsedMs for mute and camera controls", async () => {
    let clock = 0;
    // MOCK clock: every read advances 5 ms.
    const { boundary } = setup({ now: () => (clock += 5) });
    await boundary.start();
    attachTo(boundary, "m1");
    expect(boundary.setMuted(true)).toEqual({ applied: true, elapsedMs: 5 });
    expect(await boundary.setCameraOff(true)).toEqual({ applied: true, elapsedMs: 5 });
    boundary.dispose();
    expect(await boundary.setCameraOff(false)).toEqual({ applied: false, elapsedMs: 0 });
  });

  it("reports applied: false for a camera control superseded or detached before it settled", async () => {
    const { boundary } = setup();
    await boundary.start();
    attachTo(boundary, "m1");
    const superseded = boundary.setCameraOff(true);
    const latest = boundary.setCameraOff(false);
    expect((await superseded).applied).toBe(false);
    expect((await latest).applied).toBe(true);

    const detached = boundary.setCameraOff(true);
    boundary.detach("m1");
    expect((await detached).applied).toBe(false);
  });
});

/** MOCK RTCPeerConnection that counts every negotiation step; senders are mock senders. */
class CountingPeerConnection implements PeerConnectionLike {
  static last: CountingPeerConnection | null = null;
  iceConnectionState: RTCIceConnectionState = "new";
  localDescription: { sdp: string } | null = null;
  onicecandidate: PeerConnectionLike["onicecandidate"] = null;
  oniceconnectionstatechange: PeerConnectionLike["oniceconnectionstatechange"] = null;
  ontrack: PeerConnectionLike["ontrack"] = null;
  readonly senders: ReturnType<typeof mockSender>[] = [];
  readonly negotiation = { createOffer: 0, createAnswer: 0, setLocalDescription: 0, setRemoteDescription: 0, setConfiguration: 0 };

  constructor() {
    CountingPeerConnection.last = this;
  }
  addTransceiver(trackOrKind: MediaStreamTrack | "audio" | "video") {
    const sender = mockSender(typeof trackOrKind === "string" ? null : (trackOrKind as unknown as MockTrack));
    this.senders.push(sender);
    return { sender: sender.sender as unknown as RTCRtpSender };
  }
  getTransceivers() {
    return [];
  }
  async createOffer() {
    this.negotiation.createOffer += 1;
    return { type: "offer" as const, sdp: "offer" };
  }
  async createAnswer() {
    this.negotiation.createAnswer += 1;
    return { type: "answer" as const, sdp: "answer" };
  }
  async setLocalDescription(description: RTCSessionDescriptionInit) {
    this.negotiation.setLocalDescription += 1;
    this.localDescription = { sdp: description.sdp ?? "" };
  }
  async setRemoteDescription() {
    this.negotiation.setRemoteDescription += 1;
  }
  async addIceCandidate() {}
  setConfiguration() {
    this.negotiation.setConfiguration += 1;
  }
  close() {}
}

describe("mediaBoundary with a Peer_Connection never renegotiates (mocks)", () => {
  it("mute, camera-off/on, mic retry and canvas replacement use replaceTrack only", async () => {
    let micFails = true;
    const { boundary, render, first, blanks } = setup({
      mic: () =>
        micFails
          ? Promise.reject(new DOMException("denied", "NotAllowedError"))
          : Promise.resolve(mockStream([mockTrack("audio", "mic2")])),
    });
    await boundary.start();
    const session = createPeerSession({
      matchId: "m1",
      gen: 1,
      role: "offerer",
      iceConfig: { iceServers: [] },
      privacyMode: false,
      videoTrack: boundary.getOutgoingVideoTrack(),
      micTrack: boundary.getMicTrack(),
      router: createSignalRouter(),
      send: () => undefined,
      RTCPeerConnection: CountingPeerConnection,
    });
    const pc = CountingPeerConnection.last!;
    await session.start();
    const afterInitial = { ...pc.negotiation };
    expect(afterInitial).toMatchObject({ createOffer: 1, setLocalDescription: 1 });

    boundary.attach({ matchId: "m1", videoSender: session.videoSender, audioSender: session.audioSender });
    const [audio, video] = pc.senders;

    boundary.setMuted(true);
    await boundary.setCameraOff(true);
    await boundary.setCameraOff(false);
    micFails = false;
    await boundary.retryMic();
    const second = mockCanvas("canvasB");
    render.canvas = second.canvas;
    render.emit("ready");
    await flush();

    expect(pc.negotiation).toEqual(afterInitial);
    expect(video!.calls).toEqual([blanks[0], first.captured[0], second.captured[0]]);
    expect(audio!.calls).toEqual([boundary.getMicTrack()]);
    expect((boundary.getMicTrack() as unknown as MockTrack).enabled).toBe(false);
    session.close();
    boundary.dispose();
  });
});
