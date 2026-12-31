import { Euler, Matrix4, Quaternion, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { RenderLandmark } from "../effectVisual";
import { computeHeadPose, createHeadPoseInfo, POSE_LANDMARKS } from "./sunglassesPose";

const SIZE = { width: 640, height: 480 };

/**
 * Canonical head in scene px (x right, y up, z toward the camera), eye
 * corners 120 px apart, rotated by `euler` about the eye midpoint and placed
 * at `center`, then converted back to MediaPipe landmarks.
 */
function headLandmarks(euler: Euler, center = new Vector3(320, 260, 0), unit = 120): RenderLandmark[] {
  const q = new Quaternion().setFromEuler(euler);
  const toLandmark = (local: Vector3): RenderLandmark => {
    const p = local.clone().multiplyScalar(unit).applyQuaternion(q).add(center);
    return { x: p.x / SIZE.width, y: 1 - p.y / SIZE.height, z: -p.z / SIZE.width };
  };
  const points: RenderLandmark[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  points[POSE_LANDMARKS.RIGHT_EYE_OUTER] = toLandmark(new Vector3(-0.5, 0, 0));
  points[POSE_LANDMARKS.LEFT_EYE_OUTER] = toLandmark(new Vector3(0.5, 0, 0));
  points[POSE_LANDMARKS.FOREHEAD] = toLandmark(new Vector3(0, 0.6, 0.1));
  points[POSE_LANDMARKS.CHIN] = toLandmark(new Vector3(0, -1.1, 0.1));
  return points;
}

function axes(m: Matrix4) {
  const x = new Vector3();
  const y = new Vector3();
  const z = new Vector3();
  m.extractBasis(x, y, z);
  return { x, y, z, origin: new Vector3().setFromMatrixPosition(m) };
}

describe("computeHeadPose (M5.1 Requirement 2)", () => {
  it("places a frontal face at the eye midpoint with axes right, up and toward the camera", () => {
    const m = new Matrix4();
    const info = createHeadPoseInfo();
    expect(computeHeadPose(headLandmarks(new Euler()), SIZE, m, info)).toBe(true);
    const { x, y, z, origin } = axes(m);
    expect(origin.x).toBeCloseTo(320, 6);
    expect(origin.y).toBeCloseTo(260, 6);
    expect(info.scale).toBeCloseTo(120, 6);
    expect(x.clone().normalize().toArray()).toEqual([1, 0, 0].map((v) => expect.closeTo(v, 6)));
    expect(y.clone().normalize().toArray()).toEqual([0, 1, 0].map((v) => expect.closeTo(v, 6)));
    expect(z.clone().normalize().toArray()).toEqual([0, 0, 1].map((v) => expect.closeTo(v, 6)));
    expect(m.determinant()).toBeGreaterThan(0);
  });

  it.each([
    ["roll", new Euler(0, 0, 0.4)],
    ["yaw", new Euler(0, 0.7, 0)],
    ["pitch", new Euler(-0.35, 0, 0)],
    ["combined", new Euler(0.25, -0.6, 0.3)],
  ])("recovers %s as the head rotation", (_name, euler) => {
    const m = new Matrix4();
    expect(computeHeadPose(headLandmarks(euler), SIZE, m, createHeadPoseInfo())).toBe(true);
    const expected = new Matrix4().makeRotationFromEuler(euler);
    const got = axes(m);
    const want = axes(expected);
    for (const key of ["x", "y", "z"] as const) {
      expect(got[key].clone().normalize().distanceTo(want[key])).toBeLessThan(1e-6);
    }
  });

  it("scales with the face size", () => {
    const info = createHeadPoseInfo();
    computeHeadPose(headLandmarks(new Euler(), undefined, 60), SIZE, new Matrix4(), info);
    expect(info.scale).toBeCloseTo(60, 6);
  });

  it("never writes a matrix for invalid or degenerate landmarks", () => {
    const valid = headLandmarks(new Euler());
    const cases: [string, RenderLandmark[] | null, typeof SIZE][] = [];
    const withPoint = (index: number, p: RenderLandmark) => {
      const copy = valid.slice();
      copy[index] = p;
      return copy;
    };
    cases.push(["null face", null, SIZE]);
    cases.push(["too few points", valid.slice(0, 100), SIZE]);
    cases.push(["NaN x", withPoint(POSE_LANDMARKS.LEFT_EYE_OUTER, { x: Number.NaN, y: 0.5 }), SIZE]);
    cases.push(["infinite z", withPoint(POSE_LANDMARKS.CHIN, { x: 0.5, y: 0.7, z: Number.POSITIVE_INFINITY }), SIZE]);
    cases.push(["coincident eye corners", withPoint(POSE_LANDMARKS.LEFT_EYE_OUTER, valid[POSE_LANDMARKS.RIGHT_EYE_OUTER]!), SIZE]);
    cases.push(["forehead on chin", withPoint(POSE_LANDMARKS.FOREHEAD, valid[POSE_LANDMARKS.CHIN]!), SIZE]);
    const right = valid[POSE_LANDMARKS.RIGHT_EYE_OUTER]!;
    const left = valid[POSE_LANDMARKS.LEFT_EYE_OUTER]!;
    const collinear = valid.slice();
    collinear[POSE_LANDMARKS.FOREHEAD] = { x: left.x + 0.2, y: left.y, z: 0 };
    collinear[POSE_LANDMARKS.CHIN] = { x: right.x - 0.2, y: right.y, z: 0 };
    cases.push(["face line along the eye line", collinear, SIZE]);
    cases.push(["zero size", valid, { width: 0, height: 480 }]);
    cases.push(["NaN size", valid, { width: Number.NaN, height: 480 }]);
    for (const [name, points, size] of cases) {
      const m = new Matrix4().makeTranslation(1, 2, 3);
      const before = m.toArray();
      const info = createHeadPoseInfo();
      expect(computeHeadPose(points, size, m, info), name).toBe(false);
      expect(m.toArray(), name).toEqual(before);
      expect(info.scale, name).toBe(0);
    }
  });

  it("always writes finite elements for accepted faces", () => {
    for (let i = 0; i < 200; i++) {
      const euler = new Euler(Math.sin(i) * 0.8, Math.cos(i * 1.3) * 1.2, Math.sin(i * 0.7) * 1.5);
      const m = new Matrix4();
      if (computeHeadPose(headLandmarks(euler), SIZE, m, createHeadPoseInfo())) {
        expect(m.elements.every(Number.isFinite)).toBe(true);
        expect(m.determinant()).toBeGreaterThan(0);
      }
    }
  });
});
