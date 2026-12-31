/**
 * Sunglasses Face_Filter visual (M5.1 Requirements 2, 5.1, 6.2, 7; design
 * "Sunglasses visual").
 *
 * Geometry. Procedural, built once in `init` in local head units (1 = the
 * outer eye-corner distance, about 9.5–10 cm on an adult): two wayfarer-style
 * frames (extruded rim with a heavier brow line), tinted lenses, a bridge,
 * hinge blocks and temple arms that run back to the ears. The lenses wrap
 * slightly around the face. Proportions are PROVISIONAL until the manual
 * check; they are not measurements.
 *
 * Materials. Black frames with a soft sheen and dark glossy lenses
 * (`MeshPhongMaterial`), lit by this visual's own ambient and directional
 * light. The other visuals use unlit shader or basic materials, so the
 * lights affect only the glasses.
 *
 * Pose. `computeHeadPose` gives the head matrix in the Ghost scene
 * convention `(x·W, (1 − y)·H, −z·W)`. It is applied directly every tick, so
 * a reacquired face shows the glasses at the new position without sliding.
 *
 * Occlusion (Requirement 7). A depth-only mesh is drawn first: the face
 * surface from the Ghost topology plus a skirt from the face-oval ring to a
 * copy pushed back along the head's −Z by `HEAD_DEPTH` and drawn in toward
 * the ring centre, standing in for the sides of the head. The glasses test
 * depth against it, so the far temple arm disappears behind the head while
 * the near one stays in front. The whole occluder is biased back by
 * `OCCLUDER_BIAS` so the frame never clips into the cheeks. Every other
 * visual draws with `depthTest: false`, so the occluder cannot hide them.
 *
 * Draw order: occluder, frames, lenses (render orders 5–7), all in the
 * transparent pass, before Ghost (10+), Fireball (20+) and Shield (30), so a
 * Fireball held in front of the face still draws over the glasses.
 *
 * Visibility: only with `faceFilter === "sunglasses"`, a usable face, a
 * valid pose, Ghost not transformed (M5.1 Decision 2) and the occluder
 * topology loaded, so the glasses are never drawn without occlusion.
 *
 * Topology loads once per page through a shared promise. A load that
 * resolves after `dispose` (a filter switch, camera stop or teardown) is
 * ignored. A failed load is not cached; the next `update` throws, so the
 * filter guard reports it and a retry starts a fresh load.
 *
 * No per-tick allocation: matrices and buffers are written in place.
 */
import {
  AmbientLight,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CatmullRomCurve3,
  Color,
  DirectionalLight,
  DoubleSide,
  ExtrudeGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshPhongMaterial,
  QuadraticBezierCurve3,
  Shape,
  ShapeGeometry,
  TubeGeometry,
  Vector2,
  Vector3,
  type Material,
  type Object3D,
} from "three";
import type { EffectVisual, EffectVisualContext, RenderInput } from "../effectVisual";
import { isUsableFace, writeFacePositions } from "./ghostLogic";
import { FACE_TOPOLOGY, buildFaceTopology, loadFaceTopologySource, type FaceConnection, type FaceTopologySource } from "./ghostTopology";
import { computeHeadPose, createHeadPoseInfo } from "./sunglassesPose";

export const SUNGLASSES_RENDER = Object.freeze({
  ID: "face-filter-sunglasses",
  RENDER_ORDER: Object.freeze({ OCCLUDER: 5, FRAME: 6, LENS: 7 }),
  /** PROVISIONAL proportions in head units (1 = outer eye-corner distance). */
  LENS_CENTER_X: 0.37,
  LENS_CENTER_Y: -0.04,
  LENS_WIDTH: 0.5,
  LENS_HEIGHT: 0.4,
  /** Bottom edge width as a share of the top edge (wayfarer taper). */
  LENS_TAPER: 0.9,
  RIM: 0.06,
  BROW_EXTRA: 0.05,
  FRAME_DEPTH: 0.045,
  /** In front of the eye-corner plane. */
  FRONT_Z: 0.2,
  /** Rotation of each lens about its vertical axis, outer edge back. */
  WRAP_RAD: 0.12,
  HINGE_X: 0.7,
  TEMPLE_RADIUS: 0.018,
  /** PROVISIONAL. Head depth behind the face oval, in head units (about 0.6 × face width). */
  HEAD_DEPTH: 0.9,
  /** Share of the face-oval size kept at the back of the skirt. */
  SKIRT_SHRINK: 0.9,
  /** Occluder pushed back along −Z, in head units. */
  OCCLUDER_BIAS: 0.04,
  FRAME_COLOR: 0x0b0b0c,
  FRAME_SPECULAR: 0x4a4a4a,
  FRAME_SHININESS: 60,
  LENS_COLOR: 0x060708,
  LENS_SPECULAR: 0xc4ccd4,
  LENS_SHININESS: 140,
  LENS_OPACITY: 0.9,
});

/** Ordered face-oval ring plus the occluder triangle index. */
export interface OccluderTopology {
  readonly ring: Uint16Array;
  /** Face triangles, then two skirt triangles per ring segment (back ring after the 478 face points). */
  readonly index: Uint16Array;
}

/**
 * Orders the face-oval connections into one closed loop of vertex indices.
 * Returns null unless they form exactly one cycle.
 */
export function orderRing(connections: readonly FaceConnection[]): Uint16Array | null {
  const next = new Map<number, number[]>();
  for (const { start, end } of connections) {
    if (start === end) continue;
    if (!next.has(start)) next.set(start, []);
    if (!next.has(end)) next.set(end, []);
    next.get(start)!.push(end);
    next.get(end)!.push(start);
  }
  if (next.size < 3) return null;
  for (const neighbors of next.values()) if (neighbors.length !== 2) return null;
  const first = next.keys().next().value as number;
  const ring: number[] = [first];
  let previous = -1;
  let current = first;
  for (;;) {
    const [a, b] = next.get(current)!;
    const following = a !== previous ? a! : b!;
    if (following === first) break;
    if (ring.length >= next.size) return null;
    ring.push(following);
    previous = current;
    current = following;
  }
  return ring.length === next.size ? Uint16Array.from(ring) : null;
}

export function buildOccluderTopology(source: FaceTopologySource): OccluderTopology {
  const face = buildFaceTopology(source);
  if (face.meshTriangleCount === 0) throw new Error("Face tesselation produced no triangles");
  const ring = orderRing(source.faceOval);
  if (!ring) throw new Error("Face oval is not a single loop");
  const base = FACE_TOPOLOGY.VERTEX_COUNT;
  const index = new Uint16Array(face.triangles.length + ring.length * 6);
  index.set(face.triangles);
  let o = face.triangles.length;
  for (let i = 0; i < ring.length; i++) {
    const j = (i + 1) % ring.length;
    const a = ring[i]!;
    const b = ring[j]!;
    const backA = base + i;
    const backB = base + j;
    index[o++] = a;
    index[o++] = b;
    index[o++] = backA;
    index[o++] = b;
    index[o++] = backB;
    index[o++] = backA;
  }
  return { ring, index };
}

let sharedTopology: Promise<OccluderTopology> | null = null;

/** One load per page; a failure is not cached, so a retry loads again. */
function loadSharedTopology(): Promise<OccluderTopology> {
  if (!sharedTopology) {
    sharedTopology = loadFaceTopologySource()
      .then(buildOccluderTopology)
      .catch((error: unknown) => {
        sharedTopology = null;
        throw error;
      });
  }
  return sharedTopology;
}

export type SunglassesTopologyStatus = "loading" | "ready" | "failed";

export interface SunglassesVisualOptions {
  /** Defaults to the shared loader. Tests inject their own. */
  readonly loadTopology?: () => Promise<OccluderTopology>;
}

export interface SunglassesSnapshot {
  readonly visible: boolean;
  readonly topologyStatus: SunglassesTopologyStatus;
}

export interface SunglassesVisual extends EffectVisual {
  snapshot(): SunglassesSnapshot;
  /** Scene objects while initialized, for tests. */
  objects(): { readonly glasses: Group; readonly occluder: Mesh; readonly lights: readonly Object3D[] } | null;
}

type Side = 1 | -1;

/** Lens outline in the lens plane, `side` +1 for the lens on +X. `grow` widens it for the outer rim. */
function lensShape(side: Side, grow: number, brow: number): Shape {
  const R = SUNGLASSES_RENDER;
  const halfTop = R.LENS_WIDTH / 2 + grow;
  const halfBottom = (R.LENS_WIDTH / 2) * R.LENS_TAPER + grow;
  const top = R.LENS_HEIGHT / 2 + grow + brow;
  const bottom = -R.LENS_HEIGHT / 2 - grow;
  // Outer (temple) side is x = +side; the nasal side dips lower near the nose.
  const outer = side;
  const inner = -side;
  const corner = 0.08 + grow;
  // Wayfarer outline: a straight brow line, a slightly narrower rounded bottom.
  const points: [number, number][] = [
    [inner * halfTop, top],
    [outer * halfTop, top],
    [outer * halfBottom, bottom + corner],
    [0.15 * outer * halfBottom, bottom],
    [inner * halfBottom * 0.95, bottom + corner * 1.1],
  ];
  const shape = new Shape();
  const n = points.length;
  // Rounded corners: start at the midpoint of the last edge, curve through each point.
  const mid = (a: [number, number], b: [number, number]) => new Vector2((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  const start = mid(points[n - 1]!, points[0]!);
  shape.moveTo(start.x, start.y);
  for (let i = 0; i < n; i++) {
    const p = points[i]!;
    const m = mid(p, points[(i + 1) % n]!);
    shape.quadraticCurveTo(p[0], p[1], m.x, m.y);
  }
  return shape;
}

interface Resources {
  readonly glasses: Group;
  readonly occluder: Mesh;
  readonly occluderPositions: BufferAttribute;
  readonly lights: readonly Object3D[];
  readonly geometries: readonly BufferGeometry[];
  readonly materials: readonly Material[];
}

function createResources(): Resources {
  const R = SUNGLASSES_RENDER;
  const frameMaterial = new MeshPhongMaterial({
    name: "SunglassesFrame",
    color: new Color(R.FRAME_COLOR),
    specular: new Color(R.FRAME_SPECULAR),
    shininess: R.FRAME_SHININESS,
    transparent: true,
    opacity: 1,
    depthTest: true,
    depthWrite: true,
  });
  const lensMaterial = new MeshPhongMaterial({
    name: "SunglassesLens",
    color: new Color(R.LENS_COLOR),
    specular: new Color(R.LENS_SPECULAR),
    shininess: R.LENS_SHININESS,
    transparent: true,
    opacity: R.LENS_OPACITY,
    side: DoubleSide,
    depthTest: true,
    depthWrite: true,
  });
  const occluderMaterial = new MeshBasicMaterial({
    name: "SunglassesOccluder",
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
    transparent: true,
    side: DoubleSide,
  });
  const geometries: BufferGeometry[] = [];
  const add = <T extends BufferGeometry>(g: T): T => {
    geometries.push(g);
    return g;
  };
  const mesh = (geometry: BufferGeometry, material: Material, order: number, name: string): Mesh => {
    const m = new Mesh(geometry, material);
    m.name = name;
    m.renderOrder = order;
    m.frustumCulled = false;
    return m;
  };

  const glasses = new Group();
  glasses.name = "Sunglasses";
  glasses.matrixAutoUpdate = false;
  glasses.visible = false;

  const extrude = { depth: R.FRAME_DEPTH, bevelEnabled: true, bevelThickness: 0.008, bevelSize: 0.006, bevelSegments: 2, curveSegments: 12 };
  for (const side of [1, -1] as const) {
    const pivot = new Group();
    pivot.position.set(side * R.LENS_CENTER_X, R.LENS_CENTER_Y, R.FRONT_Z);
    pivot.rotation.y = side * R.WRAP_RAD;
    const rimShape = lensShape(side, R.RIM, R.BROW_EXTRA);
    rimShape.holes.push(lensShape(side, 0, 0));
    const rim = mesh(add(new ExtrudeGeometry(rimShape, extrude)), frameMaterial, R.RENDER_ORDER.FRAME, "SunglassesRim");
    rim.position.z = -R.FRAME_DEPTH / 2;
    const lens = mesh(add(new ShapeGeometry(lensShape(side, 0.004, 0), 12)), lensMaterial, R.RENDER_ORDER.LENS, "SunglassesLens");
    pivot.add(rim, lens);
    glasses.add(pivot);

    // Hinge block at the outer top corner, then the temple arm back to the ear.
    const hingeX = side * R.HINGE_X;
    const hingeY = R.LENS_CENTER_Y + R.LENS_HEIGHT / 2 - 0.02;
    const hingeZ = R.FRONT_Z - 0.06;
    const hinge = mesh(add(new BoxGeometry(0.07, 0.075, 0.07)), frameMaterial, R.RENDER_ORDER.FRAME, "SunglassesHinge");
    hinge.position.set(hingeX, hingeY, hingeZ);
    const templeCurve = new CatmullRomCurve3([
      new Vector3(hingeX, hingeY, hingeZ),
      new Vector3(side * (R.HINGE_X + 0.05), hingeY - 0.01, hingeZ - 0.45),
      new Vector3(side * (R.HINGE_X + 0.06), hingeY - 0.03, hingeZ - 0.85),
      new Vector3(side * (R.HINGE_X + 0.04), hingeY - 0.16, hingeZ - 1.02),
    ]);
    const temple = mesh(add(new TubeGeometry(templeCurve, 32, R.TEMPLE_RADIUS, 8, false)), frameMaterial, R.RENDER_ORDER.FRAME, "SunglassesTemple");
    glasses.add(hinge, temple);
  }
  const bridgeY = R.LENS_CENTER_Y + R.LENS_HEIGHT / 2 - 0.06;
  const bridgeX = R.LENS_CENTER_X - R.LENS_WIDTH / 2 + 0.01;
  const bridgeCurve = new QuadraticBezierCurve3(
    new Vector3(-bridgeX, bridgeY, R.FRONT_Z),
    new Vector3(0, bridgeY + 0.05, R.FRONT_Z + 0.025),
    new Vector3(bridgeX, bridgeY, R.FRONT_Z),
  );
  glasses.add(mesh(add(new TubeGeometry(bridgeCurve, 16, 0.024, 8, false)), frameMaterial, R.RENDER_ORDER.FRAME, "SunglassesBridge"));

  const occluderGeometry = add(new BufferGeometry());
  const occluderPositions = new BufferAttribute(new Float32Array((FACE_TOPOLOGY.VERTEX_COUNT + 64) * 3), 3);
  occluderGeometry.setAttribute("position", occluderPositions);
  const occluder = mesh(occluderGeometry, occluderMaterial, R.RENDER_ORDER.OCCLUDER, "SunglassesOccluder");
  occluder.visible = false;

  const ambient = new AmbientLight(0xffffff, 0.55);
  ambient.name = "SunglassesAmbient";
  const key = new DirectionalLight(0xffffff, 1.6);
  key.name = "SunglassesKey";
  // Direction only: above, slightly left and toward the camera.
  key.position.set(-0.3, 0.8, 1);
  return {
    glasses,
    occluder,
    occluderPositions,
    lights: [ambient, key],
    geometries,
    materials: [frameMaterial, lensMaterial, occluderMaterial],
  };
}

export function createSunglassesVisual(options: SunglassesVisualOptions = {}): SunglassesVisual {
  const load = options.loadTopology ?? loadSharedTopology;
  let resources: Resources | null = null;
  let topology: OccluderTopology | null = null;
  let status: SunglassesTopologyStatus = "loading";
  let failure: unknown = null;
  // Bumped on dispose: a load resolving for an older generation is ignored.
  let generation = 0;
  const pose = new Matrix4();
  const info = createHeadPoseInfo();
  const snapshot: { visible: boolean; topologyStatus: SunglassesTopologyStatus } = { visible: false, topologyStatus: status };

  function requestTopology(): void {
    if (topology) return;
    const mine = generation;
    status = "loading";
    load().then(
      (loaded) => {
        if (mine !== generation || !resources) return;
        topology = loaded;
        status = "ready";
        applyTopology(resources, loaded);
      },
      (cause: unknown) => {
        if (mine !== generation || !resources) return;
        status = "failed";
        failure = cause;
      },
    );
  }

  function applyTopology(res: Resources, loaded: OccluderTopology): void {
    const geometry = res.occluder.geometry;
    const needed = (FACE_TOPOLOGY.VERTEX_COUNT + loaded.ring.length) * 3;
    if (res.occluderPositions.array.length < needed) throw new Error("Face oval ring larger than the occluder buffer");
    geometry.setIndex(new BufferAttribute(loaded.index, 1));
    geometry.setDrawRange(0, loaded.index.length);
  }

  function hide(res: Resources): void {
    res.glasses.visible = false;
    res.occluder.visible = false;
    snapshot.visible = false;
  }

  /** Face points plus the pushed-back ring, biased back along −Z. */
  function writeOccluder(res: Resources, input: RenderInput, context: EffectVisualContext, loaded: OccluderTopology): void {
    const R = SUNGLASSES_RENDER;
    const positions = res.occluderPositions.array as Float32Array;
    writeFacePositions(input.face!, context.compositeSize, positions);
    const bias = R.OCCLUDER_BIAS * info.scale;
    const bx = -info.zx * bias;
    const by = -info.zy * bias;
    const bz = -info.zz * bias;
    const count = FACE_TOPOLOGY.VERTEX_COUNT;
    for (let i = 0; i < count; i++) {
      positions[i * 3] = positions[i * 3]! + bx;
      positions[i * 3 + 1] = positions[i * 3 + 1]! + by;
      positions[i * 3 + 2] = positions[i * 3 + 2]! + bz;
    }
    const ring = loaded.ring;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let i = 0; i < ring.length; i++) {
      const v = ring[i]! * 3;
      cx += positions[v]!;
      cy += positions[v + 1]!;
      cz += positions[v + 2]!;
    }
    cx /= ring.length;
    cy /= ring.length;
    cz /= ring.length;
    const depth = R.HEAD_DEPTH * info.scale;
    const shrink = R.SKIRT_SHRINK;
    for (let i = 0; i < ring.length; i++) {
      const v = ring[i]! * 3;
      const o = (count + i) * 3;
      positions[o] = cx + (positions[v]! - cx) * shrink - info.zx * depth;
      positions[o + 1] = cy + (positions[v + 1]! - cy) * shrink - info.zy * depth;
      positions[o + 2] = cz + (positions[v + 2]! - cz) * shrink - info.zz * depth;
    }
    res.occluderPositions.needsUpdate = true;
  }

  return {
    id: SUNGLASSES_RENDER.ID,
    init(context) {
      if (resources) return;
      resources = createResources();
      context.scene.add(resources.occluder, resources.glasses, ...resources.lights);
      if (topology) applyTopology(resources, topology);
      else requestTopology();
    },
    update(input, _deltaMs, context) {
      const res = resources;
      if (!res) return;
      if (status === "failed") {
        hide(res);
        throw failure instanceof Error ? failure : new Error("Face topology unavailable");
      }
      const loaded = topology;
      const active = input.faceFilter === "sunglasses" && input.ghost?.state !== "transformed";
      if (!active || !loaded || !isUsableFace(input.face) || !computeHeadPose(input.face, context.compositeSize, pose, info)) {
        hide(res);
        snapshot.topologyStatus = status;
        return;
      }
      res.glasses.matrix.copy(pose);
      res.glasses.matrixWorldNeedsUpdate = true;
      writeOccluder(res, input, context, loaded);
      res.glasses.visible = true;
      res.occluder.visible = true;
      snapshot.visible = true;
      snapshot.topologyStatus = status;
    },
    recreate() {
      if (!resources) return;
      for (const material of resources.materials) material.needsUpdate = true;
      resources.occluderPositions.needsUpdate = true;
    },
    dispose() {
      generation += 1;
      const res = resources;
      resources = null;
      if (!res) return;
      res.occluder.removeFromParent();
      res.glasses.removeFromParent();
      for (const light of res.lights) light.removeFromParent();
      for (const geometry of res.geometries) geometry.dispose();
      for (const material of res.materials) material.dispose();
      snapshot.visible = false;
    },
    snapshot: () => snapshot,
    objects: () => (resources ? { glasses: resources.glasses, occluder: resources.occluder, lights: resources.lights } : null),
  };
}
