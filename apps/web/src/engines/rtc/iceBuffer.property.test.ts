// Feature: m2-random-video-chat, Property 5: ICE buffering preserves arrival order and bound
/**
 * For any sequence of current-target ICE candidates arriving before the remote description
 * (and some after), the Signal_Router buffers at most ICE_BUFFER_MAX candidates, `drain()`
 * after `markRemoteDescriptionSet` returns exactly the first <= ICE_BUFFER_MAX buffered
 * candidates in arrival order, candidates after the remote description are applied directly,
 * and nothing is returned twice.
 *
 * **Validates: Requirements 8.6**
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ICE_BUFFER_MAX, PROTOCOL_VERSION } from "@josschat/shared";
import { createSignalRouter, type InboundSignal } from "./signalRouter";

type IceSignal = Extract<InboundSignal, { type: "ice" }>;

const TARGET = { matchId: "match-current", gen: 3 } as const;

function ice(n: number): IceSignal {
  return {
    v: PROTOCOL_VERSION,
    type: "ice",
    matchId: TARGET.matchId,
    gen: TARGET.gen,
    candidate: { candidate: `candidate:${n} 1 udp 1 10.0.0.1 ${1000 + n} typ host`, sdpMid: "0" },
  };
}

function offer(): InboundSignal {
  return { v: PROTOCOL_VERSION, type: "offer", matchId: TARGET.matchId, gen: TARGET.gen, sdp: "v=0\r\n" };
}

/**
 * Runs one scenario: `before` candidates arrive, optionally interleaved with drain attempts
 * while the remote description is still unset, then the description is set and drained
 * (possibly several times), then `after` candidates arrive.
 */
function runScenario(
  bufferMax: number,
  before: number,
  after: number,
  earlyDrains: readonly number[],
  offerAt: number,
  extraDrains: number,
): void {
  const router = createSignalRouter(bufferMax);
  router.setCurrent(TARGET);

  const sent = Array.from({ length: before }, (_, i) => ice(i));
  const returned: IceSignal[] = [];
  const earlyDrainSet = new Set(earlyDrains.map((d) => d % (before + 1)));

  for (let i = 0; i < before; i++) {
    if (i === offerAt) expect(router.accept(offer())).toEqual({ action: "apply" });
    if (earlyDrainSet.has(i)) {
      // Before the remote description, drain must not release anything.
      expect(router.drain()).toEqual([]);
    }
    const result = router.accept(sent[i]!);
    expect(result).toEqual({ action: i < bufferMax ? "buffer" : "discard" });
    expect(router.bufferedCount()).toBeLessThanOrEqual(bufferMax);
  }
  expect(router.bufferedCount()).toBe(Math.min(before, bufferMax));

  router.markRemoteDescriptionSet(TARGET);
  returned.push(...router.drain());
  for (let k = 0; k < extraDrains; k++) returned.push(...router.drain());

  // Exactly the first <= bufferMax candidates, in arrival order, each exactly once.
  expect(returned).toEqual(sent.slice(0, bufferMax));
  expect(router.bufferedCount()).toBe(0);

  for (let j = 0; j < after; j++) {
    expect(router.accept(ice(before + j))).toEqual({ action: "apply" });
    expect(router.bufferedCount()).toBe(0);
  }
  // Directly applied candidates are never re-released through drain.
  expect(router.drain()).toEqual([]);
}

describe("Property 5: ICE buffering preserves arrival order and bound", () => {
  it("holds for small buffer limits with overflow", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 0, max: 30 }),
        fc.integer({ min: 0, max: 10 }),
        fc.array(fc.nat(), { maxLength: 5 }),
        fc.integer({ min: -1, max: 30 }),
        fc.integer({ min: 0, max: 3 }),
        (bufferMax, before, after, earlyDrains, offerAt, extraDrains) => {
          runScenario(bufferMax, before, after, earlyDrains, offerAt, extraDrains);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("holds for the shipped ICE_BUFFER_MAX", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: ICE_BUFFER_MAX + 40 }),
        fc.integer({ min: 0, max: 10 }),
        fc.array(fc.nat(), { maxLength: 5 }),
        fc.integer({ min: -1, max: ICE_BUFFER_MAX + 40 }),
        fc.integer({ min: 0, max: 3 }),
        (before, after, earlyDrains, offerAt, extraDrains) => {
          runScenario(ICE_BUFFER_MAX, before, after, earlyDrains, offerAt, extraDrains);
        },
      ),
      { numRuns: 100 },
    );
  });
});
