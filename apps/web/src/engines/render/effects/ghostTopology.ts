/**
 * Ghost face-mesh topology (design: Ghost rendering, GPU resource ownership).
 *
 * The topology comes from MediaPipe's published face mesh, not a hand-made
 * mesh: `FaceLandmarker.FACE_LANDMARKS_TESSELATION` (edge pairs) plus the
 * eye and face-oval connection lists. Everything here is pure CPU work that
 * runs once per visual instance. The resulting typed arrays are uploaded as
 * the face geometry's index and mask attribute and never change afterwards;
 * only vertex positions change per tick.
 *
 * Loading choice: `loadFaceTopologySource` dynamically imports
 * `@mediapipe/tasks-vision`, the same specifier the Tracking_Engine already
 * imports lazily (`engines/tracking/mediapipeVision.ts`). Vite emits one
 * shared chunk for both dynamic imports, so the render path's main bundle
 * does not grow, and Ghost needs the face model (and therefore that chunk)
 * anyway, so no extra download happens in practice. Importing the module
 * does not fetch any WASM: WASM is only loaded by `FilesetResolver`. Copying
 * the 2556-entry table into the repository was rejected because it would
 * duplicate library data and could drift from the pinned library version.
 */
export interface FaceConnection {
  readonly start: number;
  readonly end: number;
}

/** The library connection lists the Ghost topology is built from. */
export interface FaceTopologySource {
  readonly tesselation: readonly FaceConnection[];
  readonly faceOval: readonly FaceConnection[];
  readonly leftEye: readonly FaceConnection[];
  readonly rightEye: readonly FaceConnection[];
}

export const FACE_TOPOLOGY = Object.freeze({
  /** FaceLandmarker output with iris refinement: 468 mesh points + 2 x 5 iris points. */
  VERTEX_COUNT: 478,
  /**
   * Iris centre landmarks. In the 478-point model each iris block is a
   * centre point followed by its 4-point ring (`FACE_LANDMARKS_RIGHT_IRIS`
   * is 469-472, `FACE_LANDMARKS_LEFT_IRIS` is 474-477).
   */
  RIGHT_IRIS_CENTER: 468,
  LEFT_IRIS_CENTER: 473,
  /** Edge-hop distance from the face oval over which the outer border fades in. */
  EDGE_FADE_HOPS: 3,
  /** Socket mask on the one-ring around each eye contour. */
  SOCKET_NEIGHBOR_WEIGHT: 0.4,
  /** Floats per vertex in `mask`: socket, iris core, edge fade. */
  MASK_STRIDE: 3,
});

export interface FaceTopology {
  /** Triangle index (3 per triangle): the reconstructed tesselation followed by the eye-hole fans. */
  readonly triangles: Uint16Array;
  /** Number of triangles that came from the tesselation itself (before the eye fans). */
  readonly meshTriangleCount: number;
  /** Unique undirected tesselation edges (2 per edge), for the wireframe. */
  readonly edges: Uint16Array;
  /** Per-vertex `[socket, core, edgeFade]`, `VERTEX_COUNT * MASK_STRIDE` floats. */
  readonly mask: Float32Array;
}

function isVertex(index: number, vertexCount: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < vertexCount;
}

function edgeKey(a: number, b: number): number {
  return a < b ? a * 65536 + b : b * 65536 + a;
}

/**
 * Reconstructs the tesselation's triangles from its edge list.
 *
 * MediaPipe generated the edge list from the mesh triangles, three edges per
 * triangle in order (a->b, b->c, c->a). Walking the list in consecutive
 * triplets and keeping each triplet that closes a loop over three distinct
 * vertices recovers exactly those triangles, with their original winding.
 * Enumerating every 3-cycle of the edge graph instead would also find
 * cycles that are not mesh faces (two for the pinned library version), so it
 * is not used. Duplicate triangles are dropped; output order follows the
 * input, so the result is deterministic.
 */
export function reconstructTriangles(
  connections: readonly FaceConnection[],
  vertexCount: number = FACE_TOPOLOGY.VERTEX_COUNT,
): Uint16Array {
  const out: number[] = [];
  const seen = new Set<string>();
  for (let i = 0; i + 2 < connections.length; i += 3) {
    const ab = connections[i];
    const bc = connections[i + 1];
    const ca = connections[i + 2];
    if (!ab || !bc || !ca) continue;
    const a = ab.start;
    const b = bc.start;
    const c = ca.start;
    const closes = ab.end === b && bc.end === c && ca.end === a;
    if (!closes || a === b || b === c || a === c) continue;
    if (!isVertex(a, vertexCount) || !isVertex(b, vertexCount) || !isVertex(c, vertexCount)) continue;
    const key = [a, b, c].sort((x, y) => x - y).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a, b, c);
  }
  return Uint16Array.from(out);
}

/** Unique undirected edges, sorted by (min, max), as index pairs. Invalid and self edges are dropped. */
export function uniqueEdges(
  connections: readonly FaceConnection[],
  vertexCount: number = FACE_TOPOLOGY.VERTEX_COUNT,
): Uint16Array {
  const keys = new Set<number>();
  for (const { start, end } of connections) {
    if (start === end || !isVertex(start, vertexCount) || !isVertex(end, vertexCount)) continue;
    keys.add(edgeKey(start, end));
  }
  const sorted = [...keys].sort((x, y) => x - y);
  const out = new Uint16Array(sorted.length * 2);
  sorted.forEach((key, i) => {
    out[i * 2] = Math.floor(key / 65536);
    out[i * 2 + 1] = key % 65536;
  });
  return out;
}

function directedEdges(triangles: Uint16Array): Set<number> {
  const set = new Set<number>();
  for (let t = 0; t + 2 < triangles.length; t += 3) {
    const a = triangles[t] ?? 0;
    const b = triangles[t + 1] ?? 0;
    const c = triangles[t + 2] ?? 0;
    set.add(a * 65536 + b).add(b * 65536 + c).add(c * 65536 + a);
  }
  return set;
}

/**
 * Closes an eye hole with a fan from the iris centre to every eye-contour
 * edge. Each fan triangle traverses its contour edge opposite to the
 * neighbouring mesh triangle, so the winding stays consistent with the mesh
 * and vertex normals do not cancel along the contour.
 */
export function eyeFanTriangles(
  eye: readonly FaceConnection[],
  center: number,
  meshDirectedEdges: ReadonlySet<number>,
  vertexCount: number = FACE_TOPOLOGY.VERTEX_COUNT,
): number[] {
  const out: number[] = [];
  if (!isVertex(center, vertexCount)) return out;
  for (const { start, end } of eye) {
    if (start === end || start === center || end === center) continue;
    if (!isVertex(start, vertexCount) || !isVertex(end, vertexCount)) continue;
    if (meshDirectedEdges.has(start * 65536 + end)) out.push(center, end, start);
    else out.push(center, start, end);
  }
  return out;
}

/** Breadth-first edge-hop distance from `sources`; unreachable vertices get `Infinity`. */
export function hopDistances(
  edges: Uint16Array,
  sources: Iterable<number>,
  vertexCount: number = FACE_TOPOLOGY.VERTEX_COUNT,
): Float64Array {
  const adjacency: number[][] = Array.from({ length: vertexCount }, () => []);
  for (let e = 0; e + 1 < edges.length; e += 2) {
    const a = edges[e] ?? 0;
    const b = edges[e + 1] ?? 0;
    adjacency[a]?.push(b);
    adjacency[b]?.push(a);
  }
  const distance = new Float64Array(vertexCount).fill(Number.POSITIVE_INFINITY);
  const queue: number[] = [];
  for (const source of sources) {
    if (!isVertex(source, vertexCount) || distance[source] === 0) continue;
    distance[source] = 0;
    queue.push(source);
  }
  for (let head = 0; head < queue.length; head++) {
    const vertex = queue[head] ?? 0;
    const next = (distance[vertex] ?? 0) + 1;
    for (const neighbor of adjacency[vertex] ?? []) {
      if ((distance[neighbor] ?? 0) > next) {
        distance[neighbor] = next;
        queue.push(neighbor);
      }
    }
  }
  return distance;
}

function connectionVertices(connections: readonly FaceConnection[], vertexCount: number): Set<number> {
  const set = new Set<number>();
  for (const { start, end } of connections) {
    if (isVertex(start, vertexCount)) set.add(start);
    if (isVertex(end, vertexCount)) set.add(end);
  }
  return set;
}

/**
 * Builds the full Ghost topology: reconstructed triangles plus eye fans,
 * wireframe edges and the per-vertex mask.
 *
 * Mask channels:
 * - socket: 1 on the eye contours and iris centres, `SOCKET_NEIGHBOR_WEIGHT`
 *   on their one-ring, 0 elsewhere. Darkens the eye sockets.
 * - core: 1 on the iris centres. Interpolated over the eye fan it gives a
 *   radial falloff used for the eye glow.
 * - edgeFade: 0 on the face oval rising to 1 at `EDGE_FADE_HOPS` hops, so the
 *   effect has no hard border where the mesh ends.
 */
export function buildFaceTopology(source: FaceTopologySource): FaceTopology {
  const vertexCount = FACE_TOPOLOGY.VERTEX_COUNT;
  const meshTriangles = reconstructTriangles(source.tesselation, vertexCount);
  const meshDirected = directedEdges(meshTriangles);
  const fans = [
    ...eyeFanTriangles(source.rightEye, FACE_TOPOLOGY.RIGHT_IRIS_CENTER, meshDirected, vertexCount),
    ...eyeFanTriangles(source.leftEye, FACE_TOPOLOGY.LEFT_IRIS_CENTER, meshDirected, vertexCount),
  ];
  const triangles = new Uint16Array(meshTriangles.length + fans.length);
  triangles.set(meshTriangles, 0);
  triangles.set(fans, meshTriangles.length);

  const edges = uniqueEdges(source.tesselation, vertexCount);
  const stride = FACE_TOPOLOGY.MASK_STRIDE;
  const mask = new Float32Array(vertexCount * stride);

  const ovalHops = hopDistances(edges, connectionVertices(source.faceOval, vertexCount), vertexCount);
  for (let v = 0; v < vertexCount; v++) {
    const hops = ovalHops[v] ?? Number.POSITIVE_INFINITY;
    mask[v * stride + 2] = Math.min(1, hops / FACE_TOPOLOGY.EDGE_FADE_HOPS);
  }

  const socket = connectionVertices([...source.rightEye, ...source.leftEye], vertexCount);
  const eyeHops = hopDistances(edges, socket, vertexCount);
  for (let v = 0; v < vertexCount; v++) {
    const hops = eyeHops[v] ?? Number.POSITIVE_INFINITY;
    const weight = hops === 0 ? 1 : hops === 1 ? FACE_TOPOLOGY.SOCKET_NEIGHBOR_WEIGHT : 0;
    mask[v * stride] = weight;
  }
  if (fans.length > 0) {
    for (const center of [FACE_TOPOLOGY.RIGHT_IRIS_CENTER, FACE_TOPOLOGY.LEFT_IRIS_CENTER]) {
      mask[center * stride] = 1;
      mask[center * stride + 1] = 1;
    }
  }

  return { triangles, meshTriangleCount: meshTriangles.length / 3, edges, mask };
}

/** Loads the connection lists from `@mediapipe/tasks-vision` (see the module comment for why). */
export async function loadFaceTopologySource(): Promise<FaceTopologySource> {
  const { FaceLandmarker } = await import("@mediapipe/tasks-vision");
  return {
    tesselation: FaceLandmarker.FACE_LANDMARKS_TESSELATION,
    faceOval: FaceLandmarker.FACE_LANDMARKS_FACE_OVAL,
    leftEye: FaceLandmarker.FACE_LANDMARKS_LEFT_EYE,
    rightEye: FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE,
  };
}
