import { FaceLandmarker } from "@mediapipe/tasks-vision";
import { describe, expect, it } from "vitest";
import {
  FACE_TOPOLOGY,
  buildFaceTopology,
  eyeFanTriangles,
  hopDistances,
  loadFaceTopologySource,
  reconstructTriangles,
  uniqueEdges,
  type FaceConnection,
} from "./ghostTopology";

// The real connection lists of the pinned @mediapipe/tasks-vision version.
// Importing the module loads no WASM; these are static arrays.
const tesselation: readonly FaceConnection[] = FaceLandmarker.FACE_LANDMARKS_TESSELATION;

function triangleKeys(triangles: Uint16Array): string[] {
  const keys: string[] = [];
  for (let t = 0; t < triangles.length; t += 3) {
    keys.push([triangles[t], triangles[t + 1], triangles[t + 2]].map(Number).sort((a, b) => a - b).join(","));
  }
  return keys;
}

describe("reconstructTriangles", () => {
  it("recovers a closed triplet with its winding and drops open triplets and duplicates", () => {
    const connections: FaceConnection[] = [
      { start: 1, end: 2 },
      { start: 2, end: 3 },
      { start: 3, end: 1 },
      // Does not close.
      { start: 4, end: 5 },
      { start: 5, end: 6 },
      { start: 6, end: 7 },
      // Same triangle as the first, other rotation.
      { start: 2, end: 3 },
      { start: 3, end: 1 },
      { start: 1, end: 2 },
      // Out of range vertex.
      { start: 1, end: 2 },
      { start: 2, end: 999 },
      { start: 999, end: 1 },
    ];
    expect(Array.from(reconstructTriangles(connections))).toEqual([1, 2, 3]);
  });

  it("rebuilds the MediaPipe face mesh as a manifold of 852 triangles over the 468 mesh points", () => {
    const triangles = reconstructTriangles(tesselation);
    expect(triangles.length / 3).toBe(852);
    // Every reconstructed triangle uses only tesselation edges, and no edge
    // is shared by more than two triangles.
    const edges = new Set(tesselation.map(({ start, end }) => `${Math.min(start, end)},${Math.max(start, end)}`));
    const use = new Map<string, number>();
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = [triangles[t] ?? 0, triangles[t + 1] ?? 0, triangles[t + 2] ?? 0];
      for (const [x, y] of [
        [a, b],
        [b, c],
        [c, a],
      ] as const) {
        const key = `${Math.min(x, y)},${Math.max(x, y)}`;
        expect(edges.has(key)).toBe(true);
        use.set(key, (use.get(key) ?? 0) + 1);
      }
    }
    expect(Math.max(...use.values())).toBeLessThanOrEqual(2);
    expect(Math.max(...triangles)).toBeLessThan(468);
  });

  it("is deterministic", () => {
    expect(Array.from(reconstructTriangles(tesselation))).toEqual(Array.from(reconstructTriangles(tesselation)));
  });
});

describe("uniqueEdges", () => {
  it("deduplicates undirected edges in sorted order", () => {
    const edges = uniqueEdges([
      { start: 3, end: 1 },
      { start: 1, end: 3 },
      { start: 2, end: 0 },
      { start: 4, end: 4 },
    ]);
    expect(Array.from(edges)).toEqual([0, 2, 1, 3]);
  });

  it("finds the 1322 unique edges of the face mesh", () => {
    expect(uniqueEdges(tesselation).length / 2).toBe(1322);
  });
});

describe("eyeFanTriangles", () => {
  it("traverses each contour edge opposite to the neighbouring mesh triangle", () => {
    // Mesh has directed edge 1->2, so the fan must use 2->1.
    const directed = new Set([1 * 65536 + 2]);
    const fan = eyeFanTriangles(
      [
        { start: 1, end: 2 },
        { start: 2, end: 3 },
      ],
      10,
      directed,
    );
    expect(fan).toEqual([10, 2, 1, 10, 2, 3]);
  });
});

describe("hopDistances", () => {
  it("measures breadth-first hops and leaves unreachable vertices at Infinity", () => {
    const edges = Uint16Array.from([0, 1, 1, 2]);
    const hops = hopDistances(edges, [0], 4);
    expect(Array.from(hops)).toEqual([0, 1, 2, Number.POSITIVE_INFINITY]);
  });
});

describe("buildFaceTopology", () => {
  it("closes both eye holes with fans and builds masks from the real connection lists", async () => {
    const topology = buildFaceTopology(await loadFaceTopologySource());
    const eyeEdges = FaceLandmarker.FACE_LANDMARKS_LEFT_EYE.length + FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE.length;
    expect(topology.meshTriangleCount).toBe(852);
    expect(topology.triangles.length / 3).toBe(852 + eyeEdges);
    expect(new Set(triangleKeys(topology.triangles)).size).toBe(852 + eyeEdges);

    const stride = FACE_TOPOLOGY.MASK_STRIDE;
    const mask = topology.mask;
    expect(mask.length).toBe(FACE_TOPOLOGY.VERTEX_COUNT * stride);
    for (const center of [FACE_TOPOLOGY.RIGHT_IRIS_CENTER, FACE_TOPOLOGY.LEFT_IRIS_CENTER]) {
      expect(mask[center * stride]).toBe(1);
      expect(mask[center * stride + 1]).toBe(1);
    }
    // Eye contour vertices are full socket, face oval vertices have no edge fade.
    expect(mask[33 * stride]).toBe(1);
    for (const { start } of FaceLandmarker.FACE_LANDMARKS_FACE_OVAL) {
      expect(mask[start * stride + 2]).toBe(0);
    }
    // The nose tip (landmark 1) is well inside the face: full edge fade, no socket.
    expect(mask[1 * stride + 2]).toBe(1);
    expect(mask[1 * stride]).toBe(0);
  });

  it("produces no triangles from an unusable source", () => {
    const topology = buildFaceTopology({ tesselation: [], faceOval: [], leftEye: [], rightEye: [] });
    expect(topology.meshTriangleCount).toBe(0);
  });
});
