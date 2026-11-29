import { describe, expect, it } from "vitest";
import { ICE_BUFFER_MAX, PROTOCOL_VERSION } from "@josschat/shared";
import { createSignalRouter, shouldApply, type InboundSignal } from "./signalRouter";

const A = "match-a";
const B = "match-b";

function ice(matchId: string, gen: number, n: number): Extract<InboundSignal, { type: "ice" }> {
  return {
    v: PROTOCOL_VERSION,
    type: "ice",
    matchId,
    gen,
    candidate: { candidate: `candidate:${n} 1 udp 1 10.0.0.1 ${1000 + n} typ host`, sdpMid: "0" },
  };
}

function offer(matchId: string, gen: number): InboundSignal {
  return { v: PROTOCOL_VERSION, type: "offer", matchId, gen, sdp: "v=0\r\n" };
}

describe("shouldApply", () => {
  it("requires both Match_ID and generation to equal the current ones", () => {
    const current = { matchId: A, gen: 2 };
    expect(shouldApply(offer(A, 2), current)).toBe(true);
    expect(shouldApply(offer(A, 1), current)).toBe(false);
    expect(shouldApply(offer(A, 3), current)).toBe(false);
    expect(shouldApply(offer(B, 2), current)).toBe(false);
    expect(shouldApply(offer(A, 2), null)).toBe(false);
  });
});

describe("createSignalRouter", () => {
  it("discards everything while there is no Current_Match", () => {
    const router = createSignalRouter();
    expect(router.accept(offer(A, 1))).toEqual({ action: "discard" });
    expect(router.accept(ice(A, 1, 0))).toEqual({ action: "discard" });
    expect(router.bufferedCount()).toBe(0);
  });

  it("buffers ICE before the remote description and drains it in arrival order", () => {
    const router = createSignalRouter();
    router.setCurrent({ matchId: A, gen: 1 });
    const candidates = [ice(A, 1, 1), ice(A, 1, 2), ice(A, 1, 3)];
    for (const c of candidates) expect(router.accept(c)).toEqual({ action: "buffer" });
    expect(router.accept(offer(A, 1))).toEqual({ action: "apply" });

    expect(router.drain()).toEqual([]);
    router.markRemoteDescriptionSet({ matchId: A, gen: 1 });
    expect(router.drain()).toEqual(candidates);
    expect(router.drain()).toEqual([]);
    expect(router.accept(ice(A, 1, 4))).toEqual({ action: "apply" });
  });

  it("bounds the buffer at ICE_BUFFER_MAX and discards the excess", () => {
    const router = createSignalRouter();
    router.setCurrent({ matchId: A, gen: 1 });
    for (let i = 0; i < ICE_BUFFER_MAX; i++) {
      expect(router.accept(ice(A, 1, i)).action).toBe("buffer");
    }
    expect(router.accept(ice(A, 1, ICE_BUFFER_MAX))).toEqual({ action: "discard" });
    router.markRemoteDescriptionSet();
    const drained = router.drain();
    expect(drained).toHaveLength(ICE_BUFFER_MAX);
    expect(drained[ICE_BUFFER_MAX - 1]).toEqual(ice(A, 1, ICE_BUFFER_MAX - 1));
  });

  it("clears the buffer and the remote-description flag when the match or generation changes", () => {
    const router = createSignalRouter();
    router.setCurrent({ matchId: A, gen: 1 });
    router.accept(ice(A, 1, 1));
    router.setCurrent({ matchId: A, gen: 1 });
    expect(router.bufferedCount()).toBe(1);

    router.setCurrent({ matchId: A, gen: 2 });
    expect(router.bufferedCount()).toBe(0);
    expect(router.accept(ice(A, 1, 2))).toEqual({ action: "discard" });
    expect(router.accept(ice(A, 2, 3))).toEqual({ action: "buffer" });

    router.markRemoteDescriptionSet();
    router.setCurrent({ matchId: B, gen: 1 });
    expect(router.isRemoteDescriptionSet()).toBe(false);
    expect(router.bufferedCount()).toBe(0);

    router.setCurrent(null);
    expect(router.accept(ice(B, 1, 4))).toEqual({ action: "discard" });
  });

  it("ignores a late markRemoteDescriptionSet for a previous target", () => {
    const router = createSignalRouter();
    router.setCurrent({ matchId: A, gen: 1 });
    router.setCurrent({ matchId: A, gen: 2 });
    router.markRemoteDescriptionSet({ matchId: A, gen: 1 });
    expect(router.isRemoteDescriptionSet()).toBe(false);
    expect(router.accept(ice(A, 2, 1))).toEqual({ action: "buffer" });
  });
});
