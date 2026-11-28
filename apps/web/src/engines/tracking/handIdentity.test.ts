import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GESTURE } from "../gestures/constants";
import {
  createHandIdentityState,
  resolveHandIdentities,
  type HandIdentityState,
  type RawHandsInput,
} from "./handIdentity";

// Synthetic landmark fixtures: only wrist (0) and middle-finger MCP (9) matter.
// Both are placed at the requested palm centre.
interface FixtureHand {
  x: number;
  y: number;
  label?: "Left" | "Right";
  score?: number;
}

function hands(...list: FixtureHand[]): RawHandsInput {
  return {
    landmarks: list.map((h) => Array.from({ length: 21 }, () => ({ x: h.x, y: h.y, z: 0 }))),
    handedness: list.map((h) => [{ categoryName: h.label ?? "Right", score: h.score ?? 0.9 }]),
  };
}

const NONE = hands();
const FRAME_MS = 33;

describe("resolveHandIdentities", () => {
  it("keeps ids stable under small frame-to-frame displacement", () => {
    let state = createHandIdentityState();
    let r = resolveHandIdentities(state, hands({ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 }), 0);
    expect(r.assignedIds).toEqual([1, 2]);
    state = r.state;

    // Input order swapped and both hands moved slightly.
    r = resolveHandIdentities(state, hands({ x: 0.71, y: 0.5 }, { x: 0.31, y: 0.5 }), FRAME_MS);
    expect(r.assignedIds).toEqual([2, 1]);
    expect(r.expiredIds).toEqual([]);
  });

  it("assigns a new id when the observation is beyond the time-scaled displacement cap", () => {
    const first = resolveHandIdentities(createHandIdentityState(), hands({ x: 0.2, y: 0.5 }), 0);
    // Cap after 33 ms is 0.0015 * 33 ≈ 0.05; a jump of 0.5 is not eligible.
    const r = resolveHandIdentities(first.state, hands({ x: 0.7, y: 0.5 }), FRAME_MS);
    expect(r.assignedIds).toEqual([2]);
    expect(r.state.hands.map((h) => h.id)).toEqual([1, 2]);
    expect(r.state.hands[0]?.unmatchedSince).toBe(FRAME_MS);
  });

  it("keeps an unmatched id through the loss grace and expires it afterwards", () => {
    let state: HandIdentityState = resolveHandIdentities(
      createHandIdentityState(),
      hands({ x: 0.5, y: 0.5 }),
      0,
    ).state;

    let r = resolveHandIdentities(state, NONE, 100); // unmatched since 100
    state = r.state;
    r = resolveHandIdentities(state, NONE, 100 + GESTURE.LOSS_GRACE_MS - 1);
    expect(r.expiredIds).toEqual([]);
    state = r.state;

    // Reappears at the end of the grace window near its last position: same id.
    r = resolveHandIdentities(state, hands({ x: 0.52, y: 0.5 }), 100 + GESTURE.LOSS_GRACE_MS);
    expect(r.assignedIds).toEqual([1]);
    state = r.state;

    r = resolveHandIdentities(state, NONE, 1000);
    state = r.state;
    r = resolveHandIdentities(state, NONE, 1000 + GESTURE.LOSS_GRACE_MS + 1);
    expect(r.expiredIds).toEqual([1]);
    expect(r.state.hands).toEqual([]);

    // A hand at the old spot later gets a fresh id; 1 is never reused.
    r = resolveHandIdentities(r.state, hands({ x: 0.52, y: 0.5 }), 2000);
    expect(r.assignedIds).toEqual([2]);
  });

  it("breaks equal-distance ties by handedness, then score difference", () => {
    const start = resolveHandIdentities(
      createHandIdentityState(),
      hands({ x: 0.5, y: 0.5, label: "Left", score: 0.8 }),
      0,
    ).state;

    const byLabel = resolveHandIdentities(
      start,
      hands({ x: 0.48, y: 0.5, label: "Right", score: 0.8 }, { x: 0.52, y: 0.5, label: "Left", score: 0.8 }),
      FRAME_MS,
    );
    expect(byLabel.assignedIds).toEqual([2, 1]);

    const byScore = resolveHandIdentities(
      start,
      hands({ x: 0.48, y: 0.5, label: "Left", score: 0.3 }, { x: 0.52, y: 0.5, label: "Left", score: 0.75 }),
      FRAME_MS,
    );
    expect(byScore.assignedIds).toEqual([2, 1]);
  });

  it("lets the lower id claim a contested observation first", () => {
    const start = resolveHandIdentities(
      createHandIdentityState(),
      hands({ x: 0.5, y: 0.5 }, { x: 0.52, y: 0.5 }),
      0,
    ).state;
    // One observation within reach of both tracked hands.
    const r = resolveHandIdentities(start, hands({ x: 0.51, y: 0.5 }), FRAME_MS);
    expect(r.assignedIds).toEqual([1]);
    expect(r.state.hands.find((h) => h.id === 2)?.unmatchedSince).toBe(FRAME_MS);
  });

  it("does not mutate the previous state and skips malformed hands", () => {
    const prev = resolveHandIdentities(createHandIdentityState(), hands({ x: 0.5, y: 0.5 }), 0).state;
    const snapshot = structuredClone(prev);
    const input: RawHandsInput = {
      landmarks: [[{ x: 0.5, y: 0.5 }], ...hands({ x: 0.5, y: 0.5 }).landmarks],
      handedness: [[], ...hands({ x: 0.5, y: 0.5 }).handedness],
    };
    const r = resolveHandIdentities(prev, input, FRAME_MS);
    expect(r.assignedIds).toEqual([null, 1]);
    expect(prev).toEqual(snapshot);
  });

  it("property: ids are unique, ascending in state, and never reused", () => {
    const hand = fc.record({ x: fc.double({ min: 0, max: 1, noNaN: true }), y: fc.double({ min: 0, max: 1, noNaN: true }) });
    const frame = fc.record({ dt: fc.integer({ min: 1, max: 600 }), hands: fc.array(hand, { maxLength: 2 }) });
    fc.assert(
      fc.property(fc.array(frame, { maxLength: 40 }), (frames) => {
        let state = createHandIdentityState();
        let now = 0;
        const everExpired = new Set<number>();
        for (const f of frames) {
          now += f.dt;
          const r = resolveHandIdentities(state, hands(...f.hands), now);
          const assigned = r.assignedIds.filter((id): id is number => id !== null);
          expect(new Set(assigned).size).toBe(assigned.length);
          for (const id of assigned) expect(everExpired.has(id)).toBe(false);
          for (const id of r.expiredIds) everExpired.add(id);
          const ids = r.state.hands.map((h) => h.id);
          expect(ids).toEqual([...ids].sort((a, b) => a - b));
          for (const id of ids) expect(id).toBeLessThan(r.state.nextId);
          expect(r.state.nextId).toBeGreaterThanOrEqual(state.nextId);
          state = r.state;
        }
      }),
    );
  });
});
