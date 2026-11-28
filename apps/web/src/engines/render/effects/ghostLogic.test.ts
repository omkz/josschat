import { describe, expect, it } from "vitest";
import { GHOST, INITIAL_GHOST_CONTEXT, type GhostContext } from "../../effects/ghost";
import {
  GHOST_VISUAL,
  advanceGhostTime,
  auraRibbonCount,
  computeGhostLevels,
  computeHeadFrame,
  computeVertexNormals,
  createGhostLevels,
  createHeadFrame,
  ghostTransitionTarget,
  isUsableFace,
  ribbonCompensation,
  shouldRestartFaceFade,
  stepFaceVisibility,
  stepGhostTransition,
  writeFacePositions,
} from "./ghostLogic";

const transformed: GhostContext = { ...INITIAL_GHOST_CONTEXT, state: "transformed" };

function face(count = 478) {
  return Array.from({ length: count }, (_, i) => ({ x: 0.5 + 0.001 * (i % 10), y: 0.5, z: 0 }));
}

describe("ghostTransitionTarget", () => {
  it("is 1 only for a transformed Ghost that is the Active_Effect", () => {
    expect(ghostTransitionTarget("ghost", transformed)).toBe(1);
    expect(ghostTransitionTarget("ghost", INITIAL_GHOST_CONTEXT)).toBe(0);
    expect(ghostTransitionTarget("spell", transformed)).toBe(0);
    expect(ghostTransitionTarget("ghost", null)).toBe(0);
  });
});

describe("stepGhostTransition", () => {
  it("animates in over TRANSITION_IN_MS", () => {
    const half = stepGhostTransition(0, 1, GHOST_VISUAL.TRANSITION_IN_MS / 2, false);
    expect(half).toBeCloseTo(0.5);
    expect(stepGhostTransition(half, 1, GHOST_VISUAL.TRANSITION_IN_MS, false)).toBe(1);
  });

  it("uses the short opacity fade under Reduced_Motion in both directions", () => {
    expect(stepGhostTransition(0, 1, GHOST_VISUAL.REDUCED_MOTION_FADE_MS, true)).toBe(1);
    expect(stepGhostTransition(1, 0, GHOST_VISUAL.REDUCED_MOTION_FADE_MS, true)).toBe(0);
  });

  it("ignores invalid deltas", () => {
    expect(stepGhostTransition(0.3, 1, Number.NaN, false)).toBe(0.3);
    expect(stepGhostTransition(0.3, 1, -50, false)).toBe(0.3);
  });
});

describe("stepFaceVisibility", () => {
  it("fades in over GHOST.FADE_MS while the face is tracked", () => {
    expect(stepFaceVisibility(0, true, 0, 0, GHOST.FADE_MS / 2)).toBeCloseTo(0.5);
    expect(stepFaceVisibility(0.5, true, 0, 0, GHOST.FADE_MS)).toBe(1);
  });

  it("holds during FACE_HOLD_MS after the last face", () => {
    expect(stepFaceVisibility(1, false, 1000 + GHOST_VISUAL.FACE_HOLD_MS - 1, 1000, 16)).toBe(1);
  });

  it("reaches 0 by hold + fade-out even with sparse, clamped ticks", () => {
    const lastFace = 1000;
    // One tick right after the hold, then one at the deadline, each with a clamped 100 ms delta.
    let v = stepFaceVisibility(1, false, lastFace + GHOST_VISUAL.FACE_HOLD_MS + 10, lastFace, 100);
    expect(v).toBeGreaterThan(0);
    v = stepFaceVisibility(v, false, lastFace + GHOST_VISUAL.FACE_HOLD_MS + GHOST_VISUAL.FACE_FADE_OUT_MS, lastFace, 100);
    expect(v).toBe(0);
  });

  it("fades out within GHOST.FADE_MS of the hold ending (Requirement 8.7)", () => {
    expect(GHOST_VISUAL.FACE_FADE_OUT_MS).toBeLessThanOrEqual(GHOST.FADE_MS);
  });

  it("is 0 when no face was ever seen", () => {
    expect(stepFaceVisibility(0.4, false, 1000, Number.NEGATIVE_INFINITY, 16)).toBe(0);
  });
});

describe("shouldRestartFaceFade", () => {
  it("restarts only when the reacquired face moved more than the jump fraction of its width", () => {
    expect(shouldRestartFaceFade(100, 100, 110, 100, 200)).toBe(false);
    expect(shouldRestartFaceFade(100, 100, 100 + 200 * GHOST_VISUAL.REACQUIRE_JUMP_FRACTION + 1, 100, 200)).toBe(true);
    expect(shouldRestartFaceFade(100, 100, 100, 100, 0)).toBe(true);
  });
});

describe("computeGhostLevels", () => {
  it("shows the full face-anchored look and a light frame grade with a tracked face", () => {
    const levels = computeGhostLevels(1, 1, false, createGhostLevels());
    expect(levels.faceAnchored).toBe(1);
    expect(levels.frameGrade).toBeCloseTo(GHOST_VISUAL.TRACKED_FRAME_GRADE);
    expect(levels.fallbackActive).toBe(false);
    expect(levels.dissolve).toBe(1);
  });

  it("switches to the Ghost_Fallback_Grade at reduced intensity without a face (Requirement 8.10)", () => {
    const levels = computeGhostLevels(1, 0, false, createGhostLevels());
    expect(levels.faceAnchored).toBe(0);
    expect(levels.frameGrade).toBeCloseTo(GHOST_VISUAL.FALLBACK_FRAME_GRADE);
    expect(levels.frameMist).toBeCloseTo(GHOST_VISUAL.FALLBACK_FRAME_MIST);
    expect(levels.frameGrade).toBeLessThan(1);
    expect(levels.fallbackActive).toBe(true);
  });

  it("is fully off when neutral, and uses a plain opacity change under Reduced_Motion", () => {
    const off = computeGhostLevels(0, 1, false, createGhostLevels());
    expect(off.faceAnchored + off.frameGrade + off.frameMist).toBe(0);
    const reduced = computeGhostLevels(0.25, 1, true, createGhostLevels());
    expect(reduced.dissolve).toBe(0);
    expect(reduced.transition).toBe(0.25);
  });
});

describe("aura ribbons", () => {
  it("never drops below one ribbon and compensates intensity for fewer ribbons", () => {
    expect(auraRibbonCount(3)).toBe(3);
    expect(auraRibbonCount(0)).toBe(1);
    expect(auraRibbonCount(9)).toBe(GHOST_VISUAL.MAX_AURA_RIBBONS);
    expect(ribbonCompensation(1)).toBeGreaterThan(ribbonCompensation(3));
  });
});

describe("advanceGhostTime", () => {
  it("slows under Reduced_Motion and wraps", () => {
    expect(advanceGhostTime(0, 1000, false)).toBe(1);
    expect(advanceGhostTime(0, 1000, true)).toBeCloseTo(GHOST_VISUAL.REDUCED_MOTION_TIME_SCALE);
    expect(advanceGhostTime(GHOST_VISUAL.TIME_WRAP_S - 0.5, 1000, false)).toBeCloseTo(0.5);
  });
});

describe("isUsableFace", () => {
  it("accepts only a full, finite 478-point face", () => {
    expect(isUsableFace(face())).toBe(true);
    expect(isUsableFace(null)).toBe(false);
    expect(isUsableFace(face(468))).toBe(false);
    const broken = face();
    broken[200] = { x: Number.NaN, y: 0.5, z: 0 };
    expect(isUsableFace(broken)).toBe(false);
  });
});

describe("writeFacePositions", () => {
  it("maps to scene units with y up, unmirrored, and z toward the camera", () => {
    const points = face();
    points[0] = { x: 0.25, y: 0.1, z: -0.05 };
    const positions = new Float32Array(478 * 3);
    writeFacePositions(points, { width: 640, height: 480 }, positions);
    expect(positions[0]).toBeCloseTo(160);
    expect(positions[1]).toBeCloseTo(432);
    expect(positions[2]).toBeCloseTo(32);
  });
});

describe("computeHeadFrame", () => {
  it("derives centre, size and roll from landmark positions", () => {
    const positions = new Float32Array(478 * 3);
    const set = (i: number, x: number, y: number) => {
      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
    };
    set(10, 100, 300);
    set(152, 100, 100);
    set(234, 20, 200);
    set(454, 180, 200);
    set(33, 60, 240);
    set(263, 140, 240);
    const frame = createHeadFrame();
    expect(computeHeadFrame(positions, frame)).toBe(true);
    expect(frame).toEqual({ centerX: 100, centerY: 200, width: 160, height: 200, roll: 0 });
  });

  it("rejects a collapsed face and leaves the frame unchanged", () => {
    const frame = createHeadFrame();
    expect(computeHeadFrame(new Float32Array(478 * 3), frame)).toBe(false);
    expect(frame.width).toBe(0);
  });
});

describe("computeVertexNormals", () => {
  it("writes unit normals in place and defaults unused vertices to +z", () => {
    const positions = Float32Array.from([0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 5, 5]);
    const normals = new Float32Array(12);
    computeVertexNormals(positions, Uint16Array.from([0, 1, 2]), normals);
    expect(Array.from(normals)).toEqual([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  });
});
