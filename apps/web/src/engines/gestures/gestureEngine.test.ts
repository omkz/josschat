import { describe, expect, it } from "vitest";
import {
  createFireballContext,
  reduceFireball,
  type FireballAction,
  type FireballContext,
  type FireballState,
} from "../effects/fireball";
import { createShieldContext, reduceShield, type ShieldAction, type ShieldContext } from "../effects/shield";
import type { NormalizedPoint, TrackedHandObservation } from "../tracking/types";
import { GESTURE, SHIELD_POSE_BINDING } from "./constants";
import {
  createGestureState,
  flushGesturesOnResume,
  selectFireballCandidate,
  stepGestures,
  type GestureEvent,
  type GestureInput,
  type GestureState,
  type HysteresisConfig,
} from "./gestureEngine";
import { classifyPose, scorePoses, SCORED_POSES, type Pose } from "./poseClassifier";

// Synthetic hand in palm units: wrist at origin, fingers pointing +y, middle MCP at distance 1.
interface Shape {
  fingers: [boolean, boolean, boolean, boolean]; // index, middle, ring, pinky extended
  thumbOut: boolean;
}
interface Placement {
  cx?: number;
  cy?: number;
  scale?: number; // palm size in units of frame height
  angle?: number; // radians
  aspect?: number; // frame width / height
}

const MCP: ReadonlyArray<readonly [number, number]> = [
  [-0.3, 0.95],
  [0, 1],
  [0.25, 0.95],
  [0.48, 0.85],
];

function handPoints(shape: Shape, p: Placement = {}): NormalizedPoint[] {
  const local: Array<[number, number]> = Array.from({ length: 21 }, () => [0, 0] as [number, number]);
  local[1] = [-0.2, 0.2];
  local[2] = [-0.4, 0.4];
  local[3] = shape.thumbOut ? [-0.55, 0.6] : [-0.15, 0.5];
  local[4] = shape.thumbOut ? [-0.7, 0.8] : [0.1, 0.55];
  MCP.forEach(([mx, my], f) => {
    const base = 5 + f * 4;
    local[base] = [mx, my];
    if (shape.fingers[f]) {
      local[base + 1] = [mx, my + 0.45];
      local[base + 2] = [mx, my + 0.73];
      local[base + 3] = [mx, my + 0.98];
    } else {
      local[base + 1] = [mx, my + 0.35];
      local[base + 2] = [mx, my + 0.1];
      local[base + 3] = [mx * 0.8, 0.6];
    }
  });
  const { cx = 0.5, cy = 0.7, scale = 0.2, angle = 0, aspect = 1 } = p;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return local.map(([x, y]) => {
    // Rotate, scale, flip y (image y grows downward), then normalize x by frame width.
    const X = (x * c - y * s) * scale;
    const Y = (x * s + y * c) * scale;
    return { x: (cx + X) / aspect, y: cy - Y, z: 0 };
  });
}

const OPEN_PALM: Shape = { fingers: [true, true, true, true], thumbOut: true };
const SHIELD: Shape = { fingers: [true, true, true, true], thumbOut: false };
const FIST: Shape = { fingers: [false, false, false, false], thumbOut: false };
const VICTORY: Shape = { fingers: [true, true, false, false], thumbOut: false };
const POINTING: Shape = { fingers: [true, false, false, false], thumbOut: true };

const classify = (points: NormalizedPoint[], aspect = 1) =>
  classifyPose(scorePoses(points, aspect), GESTURE.ENTER_THRESHOLD);

describe("scorePoses / classifyPose", () => {
  it("classifies each fixture as exactly its pose", () => {
    expect(classify(handPoints(OPEN_PALM))).toBe("openPalm");
    expect(classify(handPoints(SHIELD))).toBe("shieldPose");
    expect(classify(handPoints(FIST))).toBe("fist");
    expect(classify(handPoints(VICTORY))).toBe("victory");
    expect(classify(handPoints(POINTING))).toBe("none");
    for (const shape of [OPEN_PALM, SHIELD, FIST, VICTORY, POINTING]) {
      const scores = scorePoses(handPoints(shape));
      expect(SCORED_POSES.filter((pose) => scores[pose] > 0.5).length).toBeLessThanOrEqual(1);
    }
  });

  it("is invariant to rotation, hand size and frame aspect", () => {
    for (const shape of [OPEN_PALM, SHIELD, FIST, VICTORY]) {
      const ref = scorePoses(handPoints(shape));
      const aspect = 16 / 9;
      const moved = scorePoses(handPoints(shape, { cx: 0.6, scale: 0.08, angle: 1.1, aspect }), aspect);
      for (const pose of SCORED_POSES) expect(moved[pose]).toBeCloseTo(ref[pose], 9);
    }
  });

  it("scores degenerate input as none", () => {
    expect(classify(handPoints(OPEN_PALM).slice(0, 20))).toBe("none");
    expect(classify(Array.from({ length: 21 }, () => ({ x: 0.5, y: 0.5, z: 0 })))).toBe("none");
    expect(classify(handPoints(OPEN_PALM), Number.NaN)).toBe("none");
  });
});

function obs(handId: number, points: NormalizedPoint[], lastSeenAt: number): TrackedHandObservation {
  return { handId, landmarks: points, smoothed: points, handedness: { categoryName: "Right", score: 0.9 }, lastSeenAt };
}
function input(...hands: TrackedHandObservation[]): GestureInput {
  return { hands, face: null, activeEffect: "spell", fireballState: "idle", fireballLock: null };
}

/** Feeds `(handObservations, now)` frames and returns every emitted event. */
function run(frames: Array<[TrackedHandObservation[], number]>, start: GestureState = createGestureState()) {
  let state = start;
  const events: GestureEvent[] = [];
  for (const [hands, now] of frames) {
    const r = stepGestures(state, input(...hands), now);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
}

describe("stepGestures hysteresis", () => {
  const palm = handPoints(OPEN_PALM);
  const fist = handPoints(FIST);

  it("emits one start after MIN_HOLD_MS and one end after EXIT_HOLD_MS, timed by lastSeenAt", () => {
    const frames: Array<[TrackedHandObservation[], number]> = [];
    for (let t = 0; t <= 300; t += 30) frames.push([[obs(1, palm, t)], t]);
    for (let t = 330; t <= 600; t += 30) frames.push([[obs(1, fist, t)], t]);
    const { events } = run(frames);
    expect(events).toEqual([
      { type: "gesture-start", pose: "openPalm", handId: 1, now: 180 },
      { type: "gesture-end", pose: "openPalm", handId: 1, now: 450 },
      { type: "gesture-start", pose: "fist", handId: 1, now: 510 },
    ]);
  });

  it("does not advance timers on stale reused observations", () => {
    // Fresh sample at t=0, then the same result reused while `now` keeps advancing.
    const frames: Array<[TrackedHandObservation[], number]> = [];
    for (let now = 0; now <= 1000; now += 16) frames.push([[obs(1, palm, 0)], now]);
    expect(run(frames).events).toEqual([]);
    // A fresh sample past MIN_HOLD_MS then starts the pose.
    frames.push([[obs(1, palm, GESTURE.MIN_HOLD_MS)], 1010]);
    expect(run(frames).events).toEqual([{ type: "gesture-start", pose: "openPalm", handId: 1, now: 1010 }]);
  });

  it("resets the enter hold when the score drops below enter before MIN_HOLD_MS", () => {
    const { events } = run([
      [[obs(1, palm, 0)], 0],
      [[obs(1, palm, 100)], 100],
      [[obs(1, fist, 130)], 130],
      [[obs(1, palm, 160)], 160],
      [[obs(1, palm, 300)], 300],
      [[obs(1, palm, 340)], 340],
    ]);
    expect(events).toEqual([{ type: "gesture-start", pose: "openPalm", handId: 1, now: 340 }]);
  });

  it("keeps hysteresis independent per hand", () => {
    const frames: Array<[TrackedHandObservation[], number]> = [];
    for (let t = 0; t <= 200; t += 20) {
      // Hand 2 alternates fist/palm every frame and never holds anything; hand 1 holds a palm.
      frames.push([[obs(1, palm, t), obs(2, (t / 20) % 2 === 0 ? fist : palm, t)], t]);
    }
    const { events, state } = run(frames);
    expect(events).toEqual([{ type: "gesture-start", pose: "openPalm", handId: 1, now: 180 }]);
    expect(state.perHand[1]?.poseHold.openPalm.active).toBe(true);
    expect(state.perHand[2]?.poseHold.openPalm.active).toBe(false);
  });

  it("is pure and deterministic", () => {
    const frames: Array<[TrackedHandObservation[], number]> = [];
    for (let t = 0; t <= 600; t += 25) frames.push([[obs(1, t < 300 ? palm : fist, t)], t]);
    const start = createGestureState();
    const snapshot = JSON.stringify(start);
    const a = run(frames, start);
    const b = run(frames, start);
    expect(JSON.stringify(start)).toBe(snapshot);
    expect(b.events).toEqual(a.events);
    expect(b.state).toEqual(a.state);
    // Absent hands keep their state unchanged by reference.
    const r = stepGestures(a.state, input(), 700);
    expect(r.state).toBe(a.state);
    expect(r.events).toEqual([]);
  });
});

describe("stepGestures loss grace, gating, candidate and precedence (sanity)", () => {
  const palm = handPoints(OPEN_PALM);
  const shield = handPoints(SHIELD);
  const victory = handPoints(VICTORY);
  const grace = GESTURE.LOSS_GRACE_MS;

  /** Holds `points` on hand 1 at 30 ms steps from 0 to `until`, returning the state. */
  function hold(points: NormalizedPoint[], until: number, extra: Partial<GestureInput> = {}) {
    let state = createGestureState();
    const events: GestureEvent[] = [];
    for (let t = 0; t <= until; t += 30) {
      const r = stepGestures(state, { ...input(obs(1, points, t)), ...extra }, t);
      state = r.state;
      events.push(...r.events);
    }
    return { state, events };
  }

  it("keeps state within the loss grace and emits gesture-end + hand-lost once after it", () => {
    const { state, events } = hold(palm, 300);
    expect(events).toEqual([{ type: "gesture-start", pose: "openPalm", handId: 1, now: 180 }]);
    const within = stepGestures(state, input(), 300 + grace);
    expect(within.events).toEqual([]);
    expect(within.state).toBe(state);
    const lost = stepGestures(within.state, input(), 301 + grace);
    expect(lost.events).toEqual([
      { type: "gesture-end", pose: "openPalm", handId: 1, now: 301 + grace },
      { type: "hand-lost", handId: 1, now: 301 + grace },
    ]);
    expect(lost.state.perHand[1]).toBeUndefined();
    expect(stepGestures(lost.state, input(), 1000 + grace).events).toEqual([]);
  });

  it("runs handlers only for the Active_Effect", () => {
    expect(hold(victory, 300).events).toEqual([]);
    expect(hold(victory, 300, { activeEffect: "ghost" }).events).toEqual([
      { type: "gesture-start", pose: "victory", handId: 1, now: 180 },
    ]);
    expect(hold(palm, 300, { activeEffect: "ghost" }).events).toEqual([]);
    expect(hold(palm, 300, { activeEffect: null }).events).toEqual([]);
  });

  it("selects one Fireball candidate among same-step openPalm starts, only while idle and unlocked", () => {
    const big = handPoints(OPEN_PALM, { cx: 0.3, scale: 0.25 });
    const small = handPoints(OPEN_PALM, { cx: 0.5, scale: 0.15 });
    let state = createGestureState();
    let candidate: number | null = null;
    for (let t = 0; t <= 180; t += 30) {
      const r = stepGestures(state, input(obs(1, small, t), obs(2, big, t)), t);
      state = r.state;
      candidate = r.fireballCandidate;
    }
    expect(candidate).toBe(2);
    // Locked or not idle: no candidate.
    const locked: Partial<GestureInput> = { fireballState: "summoned", fireballLock: { lockedHandId: 1, sequenceKind: "gesture" } };
    let s2 = createGestureState();
    for (let t = 0; t <= 180; t += 30) {
      const r = stepGestures(s2, { ...input(obs(1, small, t), obs(2, big, t)), ...locked }, t);
      s2 = r.state;
      expect(r.fireballCandidate).toBeNull();
    }
  });

  it("orders candidates by recent lock, palm area, centre proximity, then id", () => {
    const at = (cx: number, scale: number) => handPoints(OPEN_PALM, { cx, scale });
    const h = (id: number, p: NormalizedPoint[]) => obs(id, p, 0);
    expect(selectFireballCandidate([h(1, at(0.3, 0.15)), h(2, at(0.3, 0.25))], { handId: 1, at: 0 }, grace)).toBe(1);
    expect(selectFireballCandidate([h(1, at(0.3, 0.15)), h(2, at(0.3, 0.25))], { handId: 1, at: 0 }, grace + 1)).toBe(2);
    expect(selectFireballCandidate([h(1, at(0.2, 0.2)), h(2, at(0.45, 0.2))], null, 0)).toBe(2);
    expect(selectFireballCandidate([h(2, at(0.5, 0.2)), h(1, at(0.5, 0.2))], null, 0)).toBe(1);
    expect(selectFireballCandidate([], null, 0)).toBeNull();
  });

  it("does not make a hand holding the Shield_Pose a Fireball candidate", () => {
    let state = hold(shield, 300).state;
    expect(state.perHand[1]?.poseHold.shieldPose.active).toBe(true);
    let candidate: number | null = null;
    const events: GestureEvent[] = [];
    for (let t = 330; t <= 600; t += 30) {
      const r = stepGestures(state, input(obs(1, palm, t)), t);
      state = r.state;
      events.push(...r.events);
      if (r.events.some((e) => e.type === "gesture-start" && e.pose === "openPalm")) candidate = r.fireballCandidate;
    }
    // The shield ends first; the open palm starts in a later step and is then eligible.
    expect(events.map((e) => e.type === "hand-lost" ? e.type : `${e.type}:${e.pose}`)).toEqual([
      "gesture-end:shieldPose",
      "gesture-start:openPalm",
    ]);
    expect(candidate).toBe(1);
  });

  it("defers Shield_Pose transitions on the Locked_Hand while summoned or charging", () => {
    const locked: Partial<GestureInput> = { fireballState: "charging", fireballLock: { lockedHandId: 1, sequenceKind: "gesture" } };
    const { state, events } = hold(shield, 300, locked);
    expect(events).toEqual([]);
    // Another hand still raises the Shield, and the lock lifting releases the deferred start.
    expect(hold(shield, 300, { ...locked, fireballLock: { lockedHandId: 7, sequenceKind: "gesture" } }).events).toHaveLength(1);
    const after = stepGestures(state, { ...input(obs(1, shield, 330)), fireballState: "released", fireballLock: locked.fireballLock! }, 330);
    expect(after.events).toEqual([{ type: "gesture-start", pose: "shieldPose", handId: 1, now: 330 }]);
  });

  it("emits only the openPalm start when Shield_Pose and Open_Palm start in the same step while idle", () => {
    // Thumb halfway between tucked and extended: openPalm and shieldPose both score 0.5.
    const both = palm.map((p, i) => (i === 4 ? { x: 0.5 - 0.32 * 0.2, y: 0.7 - 0.85 * 0.2, z: 0 } : p));
    const scores = scorePoses(both);
    expect(scores.openPalm).toBeCloseTo(0.5, 6);
    expect(scores.shieldPose).toBeCloseTo(0.5, 6);
    const per = (v: number) => ({ openPalm: v, fist: v, victory: v, shieldPose: v });
    const config: HysteresisConfig = { enterThreshold: per(0.45), exitThreshold: per(0.3), minHoldMs: 60, exitHoldMs: 60 };
    const runBoth = (extra: Partial<GestureInput>) => {
      let state = createGestureState();
      const out: Array<{ events: readonly GestureEvent[]; candidate: number | null }> = [];
      for (let t = 0; t <= 120; t += 30) {
        const r = stepGestures(state, { ...input(obs(1, both, t)), ...extra }, t, config);
        state = r.state;
        if (r.events.length > 0) out.push({ events: r.events, candidate: r.fireballCandidate });
      }
      return out;
    };
    expect(runBoth({})).toEqual([
      { events: [{ type: "gesture-start", pose: "openPalm", handId: 1, now: 60 }], candidate: 1 },
      { events: [{ type: "gesture-start", pose: "shieldPose", handId: 1, now: 90 }], candidate: null },
    ]);
    // Not idle: no precedence, both start together and there is no candidate.
    expect(runBoth({ fireballState: "cooldown", fireballLock: { lockedHandId: 1, sequenceKind: "gesture" } })).toEqual([
      {
        events: [
          { type: "gesture-start", pose: "openPalm", handId: 1, now: 60 },
          { type: "gesture-start", pose: "shieldPose", handId: 1, now: 60 },
        ],
        candidate: null,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Task 10.4: Shield_Pose distinctness, replay determinism, Locked_Hand rules
// and Shield/Fireball precedence. All landmark sets below are synthetic
// fixtures (FAKE input), not recordings from a real camera.
// ---------------------------------------------------------------------------

const FIXTURES: ReadonlyArray<readonly [Pose, Shape]> = [
  ["openPalm", OPEN_PALM],
  ["shieldPose", SHIELD],
  ["fist", FIST],
  ["victory", VICTORY],
  ["none", POINTING],
];

/** Rotations every 30°, three hand sizes, landscape/portrait frame aspects. */
const PLACEMENTS: readonly Placement[] = (() => {
  const out: Placement[] = [];
  for (let k = 0; k < 12; k++) {
    for (const scale of [0.05, 0.12, 0.3]) {
      for (const aspect of [1, 4 / 3, 16 / 9, 9 / 16]) {
        out.push({ angle: (k * Math.PI) / 6, scale, aspect, cx: 0.5 * aspect, cy: 0.5 });
      }
    }
  }
  return out;
})();

/** Deterministic PRNG (mulberry32), so the synthetic sweep is reproducible. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function blendPoints(a: readonly NormalizedPoint[], b: readonly NormalizedPoint[], w: number): NormalizedPoint[] {
  return a.map((p, i) => {
    const q = b[i]!;
    return { x: p.x + (q.x - p.x) * w, y: p.y + (q.y - p.y) * w, z: p.z + (q.z - p.z) * w };
  });
}

describe("Shield_Pose distinctness (5.1, 10.7, 17.20)", () => {
  it("classifies every fixture as its own pose across rotations, scales and frame aspects", () => {
    expect(SHIELD_POSE_BINDING).toBe("fourFingersThumbTucked");
    const mismatches: string[] = [];
    for (const p of PLACEMENTS) {
      for (const [pose, shape] of FIXTURES) {
        const got = classify(handPoints(shape, p), p.aspect);
        if (got !== pose) mismatches.push(`${pose} -> ${got} @ ${JSON.stringify(p)}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("keeps Shield_Pose apart from its nearest neighbours: thumb out is Open_Palm, ring and pinky curled is Victory, all curled is Fist", () => {
    const variants: ReadonlyArray<readonly [Shape, Pose]> = [
      [{ ...SHIELD, thumbOut: true }, "openPalm"],
      [{ ...SHIELD, fingers: [true, true, false, false] }, "victory"],
      [{ ...SHIELD, fingers: [false, false, false, false] }, "fist"],
      // One finger curled breaks both Shield_Pose and Open_Palm.
      [{ ...SHIELD, fingers: [true, true, true, false] }, "none"],
    ];
    for (const p of PLACEMENTS) {
      for (const [shape, pose] of variants) expect(classify(handPoints(shape, p), p.aspect)).toBe(pose);
    }
  });

  it("never classifies a synthetic landmark set as Shield_Pose and as Open_Palm, Fist or Victory at the same time", () => {
    const rand = prng(0x5eed);
    const seen: Record<Pose, number> = { openPalm: 0, fist: 0, victory: 0, shieldPose: 0, none: 0 };
    const violations: string[] = [];
    let checked = 0;
    const check = (points: NormalizedPoint[], aspect: number, label: string) => {
      checked++;
      const scores = scorePoses(points, aspect);
      const entered = SCORED_POSES.filter((pose) => scores[pose] >= GESTURE.ENTER_THRESHOLD[pose]);
      // Structural bound, independent of the tuned thresholds: at most one pose scores above 0.5.
      const aboveHalf = SCORED_POSES.filter((pose) => scores[pose] > 0.5);
      if (entered.length > 1 || aboveHalf.length > 1) violations.push(`${label}: ${JSON.stringify(scores)}`);
      seen[classifyPose(scores, GESTURE.ENTER_THRESHOLD)]++;
    };

    // (a) Continuous blends between every pair of fixtures, sweeping scores across the thresholds.
    for (let pi = 0; pi < PLACEMENTS.length; pi += 3) {
      const p = PLACEMENTS[pi]!;
      for (let i = 0; i < FIXTURES.length; i++) {
        for (let j = i + 1; j < FIXTURES.length; j++) {
          const a = handPoints(FIXTURES[i]![1], p);
          const b = handPoints(FIXTURES[j]![1], p);
          for (let k = 0; k <= 50; k++) check(blendPoints(a, b, k / 50), p.aspect!, `blend ${i}-${j} w=${k / 50}`);
        }
      }
    }
    // (b) Fixtures with per-landmark noise of up to ±0.3 palm units, at random placements.
    for (let n = 0; n < 4000; n++) {
      const [, shape] = FIXTURES[Math.floor(rand() * FIXTURES.length)]!;
      const p = PLACEMENTS[Math.floor(rand() * PLACEMENTS.length)]!;
      const noise = 0.3 * p.scale!;
      const points = handPoints(shape, p).map((q) => ({
        x: q.x + ((rand() - 0.5) * 2 * noise) / p.aspect!,
        y: q.y + (rand() - 0.5) * 2 * noise,
        z: (rand() - 0.5) * noise,
      }));
      check(points, p.aspect!, `noisy #${n}`);
    }
    // (c) Fully random landmark sets.
    for (let n = 0; n < 4000; n++) {
      const points = Array.from({ length: 21 }, () => ({ x: rand(), y: rand(), z: (rand() - 0.5) * 0.2 }));
      check(points, 1, `random #${n}`);
    }

    expect(violations).toEqual([]);
    expect(checked).toBeGreaterThan(10_000);
    // Coverage guard: the sweep reaches every label, Shield_Pose included.
    for (const pose of ["openPalm", "fist", "victory", "shieldPose", "none"] as const) {
      expect(seen[pose]).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// TEST-ONLY orchestrator model. It routes GestureEvents to the real Fireball
// and Shield reducers exactly as documented in gestureEngine.ts ("Fireball
// routing"). It is not production code; the real orchestrator lives in
// features/playground and is verified separately.
// ---------------------------------------------------------------------------

interface World {
  readonly gesture: GestureState;
  readonly fireball: FireballContext;
  readonly shield: ShieldContext;
}

interface Applied {
  readonly now: number;
  readonly target: "fireball" | "shield";
  readonly rule: string;
  readonly handId: number | null;
}

interface TickTrace {
  readonly now: number;
  readonly events: readonly GestureEvent[];
  readonly candidate: number | null;
  readonly applied: readonly Applied[];
  readonly fireball: FireballContext;
  readonly shield: ShieldContext;
  readonly gesture: GestureState;
}

interface Frame {
  readonly hands: TrackedHandObservation[];
  readonly now: number;
  readonly fallback?: "summon" | "charge" | "release" | "cancel";
}

function createWorld(): World {
  return { gesture: createGestureState(), fireball: createFireballContext(0), shield: createShieldContext(0) };
}

function lockSnapshot(fb: FireballContext): GestureInput["fireballLock"] {
  return fb.sequenceKind === "none" ? null : { lockedHandId: fb.lockedHandId, sequenceKind: fb.sequenceKind };
}

function orchestratorTick(world: World, frame: Frame, config?: HysteresisConfig): { world: World; trace: TickTrace } {
  const { now } = frame;
  const lock = lockSnapshot(world.fireball);
  const fireballState = world.fireball.state;
  const r = stepGestures(
    world.gesture,
    { hands: frame.hands, face: null, activeEffect: "spell", fireballState, fireballLock: lock },
    now,
    config,
  );
  let fireball = world.fireball;
  let shield = world.shield;
  const applied: Applied[] = [];
  const toFireball = (action: FireballAction) => {
    const res = reduceFireball(fireball, action);
    if (!res.accepted) return;
    fireball = res.context;
    applied.push({ now, target: "fireball", rule: res.rule!, handId: "handId" in action ? action.handId : null });
  };
  const toShield = (action: ShieldAction & { handId: number }) => {
    const res = reduceShield(shield, action);
    if (!res.accepted) return;
    shield = res.context;
    applied.push({ now, target: "shield", rule: `shield.${shield.state}`, handId: action.handId });
  };

  for (const e of r.events) {
    if (e.type === "hand-lost") {
      toFireball({ type: "handLost", handId: e.handId, now });
      toShield({ type: "handLost", handId: e.handId, now });
      continue;
    }
    if (e.handId === "face") continue;
    const phase = e.type === "gesture-start" ? "start" : "end";
    if (e.pose === "shieldPose") {
      toShield({ type: "gesture", pose: "shieldPose", handId: e.handId, phase, now });
      continue;
    }
    if (e.pose !== "openPalm" && e.pose !== "fist") continue;
    const routed =
      lock === null
        ? fireballState === "idle" && phase === "start" && e.pose === "openPalm" && e.handId === r.fireballCandidate
        : lock.sequenceKind === "gesture" && e.handId === lock.lockedHandId;
    if (routed) toFireball({ type: "gesture", pose: e.pose, handId: e.handId, phase, now });
  }
  if (frame.fallback !== undefined) toFireball({ type: "fallback", action: frame.fallback, now });
  toFireball({ type: "tick", now });

  const next: World = { gesture: r.state, fireball, shield };
  return {
    world: next,
    trace: { now, events: r.events, candidate: r.fireballCandidate, applied, fireball, shield, gesture: r.state },
  };
}

function runWorld(frames: readonly Frame[], config?: HysteresisConfig) {
  let world = createWorld();
  const ticks: TickTrace[] = [];
  for (const frame of frames) {
    const r = orchestratorTick(world, frame, config);
    world = r.world;
    ticks.push(r.trace);
  }
  return { world, ticks, applied: ticks.flatMap((t) => t.applied) };
}

/** Hand 1: small, left of centre. Hand 2: larger and centred, so the selection policy ranks it higher. */
const SMALL_LEFT = (shape: Shape) => handPoints(shape, { cx: 0.3, scale: 0.15 });
const BIG_CENTRE = (shape: Shape) => handPoints(shape, { cx: 0.5, scale: 0.25 });

/** Builds 30 ms render frames; `cadence` > 30 reuses the previous inference (stale observations). */
function framesFrom(
  until: number,
  shape1: (t: number) => Shape | null,
  shape2: (t: number) => Shape | null,
  opts: { cadence?: number; fallback?: Record<number, Frame["fallback"]> } = {},
): Frame[] {
  const cadence = opts.cadence ?? 30;
  const frames: Frame[] = [];
  for (let now = 0; now <= until; now += 30) {
    const seen = now - (now % cadence);
    const hands: TrackedHandObservation[] = [];
    const s1 = shape1(seen);
    if (s1) hands.push(obs(1, SMALL_LEFT(s1), seen));
    const s2 = shape2(seen);
    if (s2) hands.push(obs(2, BIG_CENTRE(s2), seen));
    const fallback = opts.fallback?.[now];
    frames.push(fallback === undefined ? { hands, now } : { hands, now, fallback });
  }
  return frames;
}

const compact = (a: readonly Applied[]) => a.map((x) => `${x.now} ${x.target}:${x.rule}:${x.handId ?? "-"}`);
const eventsOf = (ticks: readonly TickTrace[], handId: number) =>
  ticks.flatMap((t) => t.events).filter((e) => e.handId === handId);
const label = (e: GestureEvent) => (e.type === "hand-lost" ? `${e.now} hand-lost` : `${e.now} ${e.type}:${e.pose}`);

/**
 * Synthetic recorded-style two-hand session with 60 ms hand inference cadence
 * over 30 ms render ticks (every other tick reuses a stale observation).
 * Hand 1 summons, a higher-ranked hand 2 appears and gestures throughout,
 * hand 1 charges and releases, the Fireball cools down, then both hands leave.
 */
function recordedTwoHandSession(): Frame[] {
  return framesFrom(
    3300,
    (t) => (t < 900 ? OPEN_PALM : t < 1200 ? FIST : t < 2700 ? OPEN_PALM : null),
    (t) => (t < 300 ? null : t < 720 ? OPEN_PALM : t < 1020 ? FIST : t < 2700 ? OPEN_PALM : null),
    { cadence: 60 },
  );
}

describe("replay of recorded/synthetic landmark sequences (5.11, 5.12, 17.3)", () => {
  it("asserts the gesture events and reducer transitions of a two-hand session", () => {
    const { ticks, applied } = runWorld(recordedTwoHandSession());
    expect(compact(applied)).toEqual([
      "180 fireball:idle.summon.gesture:1",
      "1080 fireball:summoned.charge.gesture:1",
      "1380 fireball:charging.release.gesture:1",
      "1980 fireball:released.flightEnd:-",
      "2490 fireball:cooldown.end:-",
    ]);
    expect(eventsOf(ticks, 1).map(label)).toEqual([
      "180 gesture-start:openPalm",
      "1020 gesture-end:openPalm",
      "1080 gesture-start:fist",
      "1320 gesture-end:fist",
      "1380 gesture-start:openPalm",
      "3060 gesture-end:openPalm",
      "3060 hand-lost",
    ]);
    // Hand 2's poses are recognised but never reach the Fireball reducer.
    expect(eventsOf(ticks, 2).map(label)).toEqual([
      "480 gesture-start:openPalm",
      "840 gesture-end:openPalm",
      "900 gesture-start:fist",
      "1140 gesture-end:fist",
      "1200 gesture-start:openPalm",
      "3060 gesture-end:openPalm",
      "3060 hand-lost",
    ]);
    expect(ticks.filter((t) => t.candidate !== null).map((t) => [t.now, t.candidate])).toEqual([[180, 1]]);
  });

  it("produces identical events, states and transitions when replayed twice", () => {
    const frames = recordedTwoHandSession();
    const snapshot = JSON.stringify(frames);
    const a = runWorld(frames);
    const b = runWorld(frames);
    // A structurally equal copy (fresh objects) replays identically too: only values matter.
    const c = runWorld(structuredClone(frames));
    expect(JSON.stringify(frames)).toBe(snapshot);
    expect(b.ticks).toEqual(a.ticks);
    expect(c.ticks).toEqual(a.ticks);
    expect(b.world).toEqual(a.world);
  });
});

describe("Locked_Hand and candidate selection (5.8, 5.13-5.17, 9.16, 9.17, 17.12, 17.18)", () => {
  it("a higher-ranked second hand never takes over an active sequence", () => {
    const frames = recordedTwoHandSession();
    const { ticks } = runWorld(frames);
    // Hand 2 is the policy's choice whenever both hands are visible.
    const both = frames.find((f) => f.now === 1200)!;
    expect(selectFireballCandidate(both.hands, null, 1200)).toBe(2);
    ticks.forEach((t, i) => {
      if (t.fireball.state === "idle") {
        expect(t.fireball.lockedHandId).toBeNull();
        expect(t.fireball.sequenceKind).toBe("none");
      } else {
        expect(t.fireball.lockedHandId).toBe(1);
        expect(t.fireball.sequenceKind).toBe("gesture");
      }
      // No candidate at all when the step's input snapshot had an active sequence, even on hand 2's starts.
      const before = i === 0 ? createFireballContext(0) : ticks[i - 1]!.fireball;
      if (before.state !== "idle") expect(t.candidate).toBeNull();
    });
    // Hand 2's fist (900) and open palm (1200) happen in summoned/charging and change nothing.
    const at = (now: number) => ticks.find((t) => t.now === now)!;
    expect(at(900).fireball.state).toBe("summoned");
    expect(at(900).applied).toEqual([]);
    expect(at(1200).fireball.state).toBe("charging");
    expect(at(1200).applied).toEqual([]);
  });

  it("produces no candidate while a sequence is active, for every non-idle state and lock kind", () => {
    const palmSmall = SMALL_LEFT(OPEN_PALM);
    const palmBig = BIG_CENTRE(OPEN_PALM);
    const cases: ReadonlyArray<{ fireballState: FireballState; fireballLock: GestureInput["fireballLock"] }> = [
      { fireballState: "summoned", fireballLock: { lockedHandId: 1, sequenceKind: "gesture" } },
      { fireballState: "charging", fireballLock: { lockedHandId: 1, sequenceKind: "gesture" } },
      { fireballState: "released", fireballLock: { lockedHandId: 1, sequenceKind: "gesture" } },
      { fireballState: "cooldown", fireballLock: { lockedHandId: 1, sequenceKind: "gesture" } },
      { fireballState: "summoned", fireballLock: { lockedHandId: null, sequenceKind: "manual" } },
      { fireballState: "charging", fireballLock: { lockedHandId: null, sequenceKind: "manual" } },
      { fireballState: "released", fireballLock: { lockedHandId: null, sequenceKind: "manual" } },
    ];
    const runCase = (extra: Partial<GestureInput>) => {
      let state = createGestureState();
      const starts: string[] = [];
      const candidates: Array<number | null> = [];
      for (let t = 0; t <= 240; t += 30) {
        const r = stepGestures(state, { ...input(obs(1, palmSmall, t), obs(2, palmBig, t)), ...extra }, t);
        state = r.state;
        for (const e of r.events) if (e.type === "gesture-start") starts.push(`${e.now} ${e.pose}:${e.handId}`);
        candidates.push(r.fireballCandidate);
      }
      return { starts, candidates };
    };
    for (const c of cases) {
      const r = runCase(c);
      // Pose events are still emitted for every hand; only the candidate is withheld.
      expect(r.starts).toEqual(["180 openPalm:1", "180 openPalm:2"]);
      expect(r.candidates.every((x) => x === null)).toBe(true);
    }
    // Idle and unlocked: the policy picks the higher-ranked hand; other effects: none.
    expect(runCase({}).candidates.filter((x) => x !== null)).toEqual([2]);
    expect(runCase({ activeEffect: "ghost" }).candidates.every((x) => x === null)).toBe(true);
    expect(runCase({ activeEffect: null }).candidates.every((x) => x === null)).toBe(true);
  });

  it("cancels when the Locked_Hand is lost, even with the higher-ranked hand visible, then lets that hand summon", () => {
    const frames = framesFrom(
      1400,
      (t) => (t <= 300 ? OPEN_PALM : null),
      (t) => (t < 210 ? null : t < 750 ? OPEN_PALM : t < 990 ? FIST : OPEN_PALM),
    );
    const { ticks, applied } = runWorld(frames);
    expect(compact(applied)).toEqual([
      "180 fireball:idle.summon.gesture:1",
      "720 fireball:summoned.cancel.handLost:1",
      "1170 fireball:idle.summon.gesture:2",
    ]);
    // Hand 2's open palm at 390 started while summoned with hand 1 locked: ignored.
    expect(eventsOf(ticks, 2).map(label)[0]).toBe("390 gesture-start:openPalm");
    expect(ticks.find((t) => t.now === 390)!.applied).toEqual([]);
    // Lock cleared by the loss, and the held open palm of hand 2 does not summon on its own.
    for (const t of ticks.filter((x) => x.now >= 720 && x.now < 1170)) {
      expect(t.fireball).toMatchObject({ state: "idle", lockedHandId: null, sequenceKind: "none" });
    }
    expect(ticks.at(-1)!.fireball).toMatchObject({ state: "summoned", lockedHandId: 2, sequenceKind: "gesture" });
  });

  it.each([
    { palmFrom: 480, expected: 1, why: "within the loss grace: the recent Locked_Hand wins" },
    { palmFrom: 600, expected: 2, why: "past the loss grace: palm area decides" },
  ])("resumes selection after a cancel ($why)", ({ palmFrom, expected }) => {
    const frames = framesFrom(
      palmFrom + 300,
      (t) => (t < 330 ? OPEN_PALM : t < palmFrom ? FIST : OPEN_PALM),
      (t) => (t < palmFrom ? FIST : OPEN_PALM),
      { fallback: { 300: "cancel" } },
    );
    const { ticks, applied } = runWorld(frames);
    const startAt = palmFrom + GESTURE.MIN_HOLD_MS;
    expect(compact(applied)).toEqual([
      "180 fireball:idle.summon.gesture:1",
      "300 fireball:summoned.cancel.fallback:-",
      `${startAt} fireball:idle.summon.gesture:${expected}`,
    ]);
    const startTick = ticks.find((t) => t.now === startAt)!;
    // Both hands started the open palm in the same step; the policy chose one.
    expect(startTick.events.filter((e) => e.type === "gesture-start").map((e) => e.handId)).toEqual([1, 2]);
    expect(startTick.candidate).toBe(expected);
    expect(startAt - 300 <= GESTURE.LOSS_GRACE_MS).toBe(expected === 1);
  });

  it("holds no Locked_Hand and ignores Fireball gestures from every hand during a Manual_Sequence (5.19, 9.22)", () => {
    const frames = framesFrom(
      1530,
      (t) => (t >= 900 ? null : t < 300 ? OPEN_PALM : t < 600 ? FIST : SHIELD),
      (t) => (t >= 900 ? null : OPEN_PALM),
      { fallback: { 0: "summon", 1500: "charge", 1530: "release" } },
    );
    const { ticks, applied } = runWorld(frames);
    expect(compact(applied)).toEqual([
      "0 fireball:idle.summon.fallback:-",
      "780 shield:shield.raised:1",
      "1290 shield:shield.lowered:1",
      "1500 fireball:summoned.charge.fallback:-",
      "1530 fireball:charging.release.fallback:-",
    ]);
    // Open palm (180, both hands) and fist (480, hand 1) are recognised but not routed.
    const starts = ticks.flatMap((t) => t.events).filter((e) => e.type === "gesture-start").map(label);
    expect(starts).toEqual([
      "180 gesture-start:openPalm",
      "180 gesture-start:openPalm",
      "480 gesture-start:fist",
      "780 gesture-start:shieldPose",
    ]);
    for (const t of ticks) {
      expect(t.candidate).toBeNull();
      expect(t.fireball.lockedHandId).toBeNull();
    }
    // Hand loss beyond the grace (1290) does not cancel the Manual_Sequence.
    expect(ticks.find((t) => t.now === 1290)!.fireball).toMatchObject({ state: "summoned", sequenceKind: "manual" });
  });
});

describe("Shield/Fireball precedence fixtures (5.18, 10.8-10.10, 17.13)", () => {
  type Snapshot = { name: string; fireballState: FireballState; fireballLock: GestureInput["fireballLock"] };
  const gestureLock = { lockedHandId: 1, sequenceKind: "gesture" } as const;
  const manualLock = { lockedHandId: null, sequenceKind: "manual" } as const;
  const SNAPSHOTS: ReadonlyArray<Snapshot & { locksHand1: boolean }> = [
    { name: "idle, unlocked", fireballState: "idle", fireballLock: null, locksHand1: false },
    { name: "summoned, gesture lock on 1", fireballState: "summoned", fireballLock: gestureLock, locksHand1: true },
    { name: "charging, gesture lock on 1", fireballState: "charging", fireballLock: gestureLock, locksHand1: true },
    { name: "summoned, manual", fireballState: "summoned", fireballLock: manualLock, locksHand1: false },
    { name: "charging, manual", fireballState: "charging", fireballLock: manualLock, locksHand1: false },
    { name: "released, gesture lock on 1", fireballState: "released", fireballLock: gestureLock, locksHand1: false },
    { name: "cooldown, gesture lock on 1", fireballState: "cooldown", fireballLock: gestureLock, locksHand1: false },
  ];

  it.each(SNAPSHOTS)("Shield_Pose held by both hands: $name", ({ fireballState, fireballLock, locksHand1 }) => {
    let state = createGestureState();
    const starts: string[] = [];
    for (let t = 0; t <= 300; t += 30) {
      const hands = [obs(1, SMALL_LEFT(SHIELD), t), obs(2, BIG_CENTRE(SHIELD), t)];
      const r = stepGestures(state, { ...input(...hands), fireballState, fireballLock }, t);
      state = r.state;
      expect(r.fireballCandidate).toBeNull();
      for (const e of r.events) starts.push(`${e.now} ${e.type === "hand-lost" ? e.type : e.pose}:${e.handId}`);
    }
    // 10.8: deferred only on the Locked_Hand while summoned/charging; 10.9: accepted from any hand otherwise.
    expect(starts).toEqual(locksHand1 ? ["180 shieldPose:2"] : ["180 shieldPose:1", "180 shieldPose:2"]);
  });

  // Thumb halfway: openPalm and shieldPose both score 0.5, so with enter 0.45 both start in the same step.
  const both = handPoints(OPEN_PALM).map((p, i) => (i === 4 ? { x: 0.5 - 0.32 * 0.2, y: 0.7 - 0.85 * 0.2, z: 0 } : p));
  const per = (v: number) => ({ openPalm: v, fist: v, victory: v, shieldPose: v });
  const LOW: HysteresisConfig = { enterThreshold: per(0.45), exitThreshold: per(0.3), minHoldMs: 60, exitHoldMs: 60 };

  it.each(SNAPSHOTS)("Shield_Pose and Open_Palm starting in the same step on hand 1: $name", ({ name, fireballState, fireballLock, locksHand1 }) => {
    let state = createGestureState();
    let first: { events: readonly GestureEvent[]; candidate: number | null } | null = null;
    for (let t = 0; t <= 60; t += 30) {
      const r = stepGestures(state, { ...input(obs(1, both, t)), fireballState, fireballLock }, t, LOW);
      state = r.state;
      if (r.events.length > 0 && first === null) first = { events: r.events, candidate: r.fireballCandidate };
    }
    const poses = first!.events.map((e) => (e.type === "hand-lost" ? e.type : `${e.type}:${e.pose}`));
    if (name === "idle, unlocked") {
      // 10.10: only the Fireball transition, and the hand is the summon candidate.
      expect(poses).toEqual(["gesture-start:openPalm"]);
      expect(first!.candidate).toBe(1);
    } else if (locksHand1) {
      // 10.8: Shield_Pose on the Locked_Hand is deferred; the open palm is the sequence's own input.
      expect(poses).toEqual(["gesture-start:openPalm"]);
      expect(first!.candidate).toBeNull();
    } else {
      expect(poses).toEqual(["gesture-start:openPalm", "gesture-start:shieldPose"]);
      expect(first!.candidate).toBeNull();
    }
  });

  it("drives at most one of Shield and Fireball per frame from one hand, end to end with the reducers", () => {
    // Hand 1 shows the ambiguous pose throughout; the user cancels the summon with the fallback at 150.
    const frames: Frame[] = [];
    for (let now = 0; now <= 300; now += 30) {
      const frame: Frame = { hands: [obs(1, both, now)], now };
      frames.push(now === 150 ? { ...frame, fallback: "cancel" } : frame);
    }
    const { ticks, applied } = runWorld(frames, LOW);
    expect(compact(applied)).toEqual([
      "60 fireball:idle.summon.gesture:1",
      "150 fireball:summoned.cancel.fallback:-",
      // The deferred Shield_Pose start fires once the hand is no longer locked; the held open palm does not re-summon.
      "180 shield:shield.raised:1",
    ]);
    for (const t of ticks) expect(t.applied.filter((a) => a.handId === 1).length).toBeLessThanOrEqual(1);
  });
});

describe("flushGesturesOnResume (Requirements 6.11, 6.13)", () => {
  const palm = handPoints(OPEN_PALM);

  it("ends active poses, reports every hand lost in ascending id order and returns an empty state", () => {
    // Hand 2 holds the open palm to activation; hand 1 only starts holding (pending).
    const { state } = run([
      [[obs(2, palm, 0)], 0],
      [[obs(2, palm, 200)], 200],
      [[obs(1, palm, 230), obs(2, palm, 230)], 230],
    ]);
    expect(state.perHand[2]!.poseHold.openPalm.active).toBe(true);
    expect(state.perHand[1]!.poseHold.openPalm).toEqual({ active: false, pendingSince: 230 });

    const r = flushGesturesOnResume(state, "spell", 240);
    expect(r.events).toEqual([
      { type: "hand-lost", handId: 1, now: 240 },
      { type: "gesture-end", pose: "openPalm", handId: 2, now: 240 },
      { type: "hand-lost", handId: 2, now: 240 },
    ]);
    expect(r.events.some((e) => e.type === "gesture-start")).toBe(false);
    expect(r.fireballCandidate).toBeNull();
    expect(r.state).toEqual(createGestureState());
  });

  it("does not let a pending hold complete after resume: the pose needs a fresh full hold", () => {
    const { state } = run([[[obs(1, palm, 0)], 0]]);
    const flushed = flushGesturesOnResume(state, "spell", 100).state;
    // Without the flush, t - pendingSince >= MIN_HOLD_MS would start the pose on this sample.
    const after = run([[[obs(1, palm, GESTURE.MIN_HOLD_MS + 50)], GESTURE.MIN_HOLD_MS + 50]], flushed);
    expect(after.events).toEqual([]);
    const without = run([[[obs(1, palm, GESTURE.MIN_HOLD_MS + 50)], GESTURE.MIN_HOLD_MS + 50]], state);
    expect(without.events.map((e) => e.type)).toEqual(["gesture-start"]);
  });

  it("ends only poses of the Active_Effect and returns the same state when nothing is tracked", () => {
    const { state } = run([
      [[obs(1, palm, 0)], 0],
      [[obs(1, palm, 200)], 200],
    ]);
    expect(flushGesturesOnResume(state, "ghost", 300).events).toEqual([{ type: "hand-lost", handId: 1, now: 300 }]);
    const empty = createGestureState();
    const r = flushGesturesOnResume(empty, "spell", 300);
    expect(r.state).toBe(empty);
    expect(r.events).toEqual([]);
  });
});
