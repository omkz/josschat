/**
 * Ghost Effect visual (design: Ghost rendering; Requirements 8.2, 8.3, 8.7,
 * 8.8, 8.10-8.12, 19.1, 19.4, 19.6, 19.7, 19.8).
 *
 * Layers, bottom to top (all above the video background):
 * 1. Frame grade (multiply): cold tint and breathing vignette.
 * 2. Frame mist (additive): drifting cold mist from the edges.
 *    Layers 1 and 2 use no landmarks. Without a face they rise to the
 *    Ghost_Fallback_Grade levels and keep animating.
 * 3. Face pallor (multiply) and 4. face glow (additive): the MediaPipe face
 *    mesh (reconstructed tesselation triangles plus eye fans) with the
 *    spectral shaders.
 * 5. Wireframe (additive): the tesselation edges, faint.
 * 6. Aura ribbons (additive): 1-3 quads around the head frame; the count
 *    follows the quality tier.
 *
 * `uTransition` drives the neutral/transformed change as a noise dissolve,
 * or as a plain opacity change under Reduced_Motion. Face-anchored layers
 * additionally follow `faceVisibility`, which holds briefly on a missed face
 * result and then fades within `GHOST_VISUAL.FACE_FADE_OUT_MS`. Positions are
 * only ever written from a full, current face result, so face-anchored
 * layers are never placed from extrapolated or rescaled data.
 *
 * Every geometry, material and buffer is created in `init` and reused. The
 * topology index buffers are built once per visual instance, after the
 * topology data loads (first Ghost transformation), and kept across
 * dispose/init. `update` writes typed arrays, uniforms and transforms only.
 */
import {
  AddEquation,
  BufferAttribute,
  BufferGeometry,
  CustomBlending,
  DoubleSide,
  DynamicDrawUsage,
  LineSegments,
  Mesh,
  OneFactor,
  PlaneGeometry,
  ShaderMaterial,
  SrcColorFactor,
  Vector2,
  Vector3,
  ZeroFactor,
  type IUniform,
  type Object3D,
} from "three";
import type { EffectVisual, EffectVisualContext, RenderInput } from "../effectVisual";
import {
  GHOST_VISUAL,
  advanceGhostTime,
  auraRibbonCount,
  computeGhostLevels,
  computeHeadFrame,
  computeVertexNormals,
  createGhostLevels,
  createGhostVisualState,
  createHeadFrame,
  ghostTransitionTarget,
  isUsableFace,
  resetGhostVisualState,
  ribbonCompensation,
  shouldRestartFaceFade,
  stepFaceVisibility,
  stepGhostTransition,
  writeFacePositions,
  type HeadFrame,
} from "./ghostLogic";
import {
  GHOST_AURA_FRAGMENT_SHADER,
  GHOST_FACE_VERTEX_SHADER,
  GHOST_GLOW_FRAGMENT_SHADER,
  GHOST_GRADE_FRAGMENT_SHADER,
  GHOST_MAX_NOISE_OCTAVES,
  GHOST_MIST_FRAGMENT_SHADER,
  GHOST_PALLOR_FRAGMENT_SHADER,
  GHOST_QUAD_VERTEX_SHADER,
  GHOST_WIRE_FRAGMENT_SHADER,
  GHOST_WIRE_VERTEX_SHADER,
} from "./ghostShader";
import { FACE_TOPOLOGY, buildFaceTopology, loadFaceTopologySource, type FaceTopology, type FaceTopologySource } from "./ghostTopology";

type Rgb = readonly [number, number, number];

interface RibbonStyle {
  /** Quad size as a multiple of twice the head width/height. */
  readonly scale: number;
  readonly intensity: number;
  readonly speed: number;
  readonly seed: number;
  readonly colorA: Rgb;
  readonly colorB: Rgb;
}

/**
 * Scene and look constants. Colours are display-space RGB (the shaders
 * write them unconverted): restrained cold cyan with a faint violet in the
 * outer ribbon. PROVISIONAL values need Requirement 18 visual review.
 */
export const GHOST_RENDER = Object.freeze({
  ID: "ghost",
  /** Ghost and Spell are never active together, so these only order the Ghost layers. */
  RENDER_ORDER: Object.freeze({ GRADE: 10, MIST: 11, PALLOR: 12, GLOW: 13, WIRE: 14, AURA: 15 }),
  Z: 0,
  GRADE_TINT: [0.74, 0.9, 1.0] as Rgb,
  MIST_COLOR: [0.35, 0.65, 0.75] as Rgb,
  PALLOR: [0.7, 0.86, 0.94] as Rgb,
  GLOW_COLOR: [0.55, 0.92, 1.0] as Rgb,
  EYE_COLOR: [0.8, 0.97, 1.0] as Rgb,
  LINE_COLOR: [0.45, 0.85, 0.95] as Rgb,
  /** Ribbon quads sit slightly above the face centre, as a fraction of face height. */
  AURA_CENTER_UP: 0.06,
  /** Extra vertical stretch of the ribbon quads. */
  AURA_ASPECT: 1.1,
  /** Ribbon breathing amplitude (scale), off under Reduced_Motion. */
  AURA_BREATH: 0.025,
  AURA_BREATH_RATE: 0.9,
  RIBBONS: Object.freeze([
    { scale: 1.0, intensity: 0.55, speed: 0.22, seed: 0.0, colorA: [0.2, 0.62, 0.72], colorB: [0.62, 0.92, 1.0] },
    { scale: 1.08, intensity: 0.42, speed: 0.16, seed: 7.3, colorA: [0.16, 0.5, 0.66], colorB: [0.5, 0.84, 0.98] },
    { scale: 1.18, intensity: 0.32, speed: 0.11, seed: 13.9, colorA: [0.22, 0.36, 0.62], colorB: [0.58, 0.68, 1.0] },
  ] satisfies readonly RibbonStyle[]),
});

export type GhostTopologyStatus = "idle" | "loading" | "ready" | "failed";

/** Read-only view of the visual's CPU state, for tests and diagnostics. */
export interface GhostVisualSnapshot {
  readonly transition: number;
  readonly faceVisibility: number;
  readonly faceAnchoredLevel: number;
  readonly frameGradeLevel: number;
  readonly frameMistLevel: number;
  /** True while frame-level layers stand in for missing face-anchored parts. */
  readonly fallbackActive: boolean;
  readonly faceMeshVisible: boolean;
  readonly frameLayersVisible: boolean;
  readonly visibleAuraRibbons: number;
  readonly topologyStatus: GhostTopologyStatus;
  /** `nowMs` of the face result the current positions came from, or null when none are held. */
  readonly poseFromMs: number | null;
}

export interface GhostVisualObjects {
  readonly grade: Mesh;
  readonly mist: Mesh;
  readonly pallor: Mesh;
  readonly glow: Mesh;
  readonly wire: LineSegments;
  readonly ribbons: readonly Mesh[];
  readonly faceGeometry: BufferGeometry;
  readonly wireGeometry: BufferGeometry;
}

export interface GhostVisual extends EffectVisual {
  /** Current CPU-side state. Returns the same object each call; read fields, do not keep it. */
  snapshot(): GhostVisualSnapshot;
  /** Scene objects, or null before `init` / after `dispose`. */
  objects(): GhostVisualObjects | null;
}

export interface GhostVisualOptions {
  /** Source of the face connection lists. Defaults to `@mediapipe/tasks-vision` (lazy). */
  readonly loadTopologySource?: () => Promise<FaceTopologySource>;
}

type Uniforms = { [uniform: string]: IUniform };

interface SharedUniforms {
  uTime: IUniform<number>;
  uOctaves: IUniform<number>;
  uTransition: IUniform<number>;
  uDissolve: IUniform<number>;
}

interface FaceUniforms {
  uVisibility: IUniform<number>;
  uFlicker: IUniform<number>;
  uFaceCenter: IUniform<Vector2>;
  uNoiseScale: IUniform<number>;
}

interface Resources {
  readonly objects: GhostVisualObjects;
  readonly quadGeometry: PlaneGeometry;
  readonly materials: readonly ShaderMaterial[];
  readonly positions: BufferAttribute;
  readonly normals: BufferAttribute;
  readonly mask: BufferAttribute;
  readonly shared: SharedUniforms;
  readonly face: FaceUniforms;
  readonly gradeLevel: IUniform<number>;
  readonly mistLevel: IUniform<number>;
  readonly aspect: IUniform<number>;
  readonly ribbonIntensity: readonly IUniform<number>[];
  /** Every scene object, built once so per-tick loops allocate nothing. */
  readonly sceneObjects: readonly Object3D[];
  readonly frameQuads: readonly Mesh[];
}

function color(rgb: Rgb): Vector3 {
  return new Vector3(rgb[0], rgb[1], rgb[2]);
}

function clampOctaves(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(GHOST_MAX_NOISE_OCTAVES, Math.max(1, Math.round(value)));
}

/** `dst * src` (multiply) or `dst + src` (additive); destination alpha is kept. */
function createMaterial(
  name: string,
  vertexShader: string,
  fragmentShader: string,
  uniforms: Uniforms,
  mode: "multiply" | "add",
  doubleSided = false,
): ShaderMaterial {
  const material = new ShaderMaterial({
    name,
    uniforms,
    vertexShader,
    fragmentShader,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  if (doubleSided) material.side = DoubleSide;
  material.blending = CustomBlending;
  material.blendEquation = AddEquation;
  material.blendSrc = mode === "multiply" ? ZeroFactor : OneFactor;
  material.blendDst = mode === "multiply" ? SrcColorFactor : OneFactor;
  material.blendEquationAlpha = AddEquation;
  material.blendSrcAlpha = ZeroFactor;
  material.blendDstAlpha = OneFactor;
  return material;
}

function prepare<T extends Object3D>(object: T, name: string, renderOrder: number): T {
  object.name = name;
  object.renderOrder = renderOrder;
  // Positions change every tick; bounding volumes are never recomputed.
  object.frustumCulled = false;
  object.visible = false;
  return object;
}

function applyTopology(resources: Resources, topology: FaceTopology): void {
  const { faceGeometry, wireGeometry } = resources.objects;
  if (!faceGeometry.index) faceGeometry.setIndex(new BufferAttribute(topology.triangles, 1));
  if (!wireGeometry.index) wireGeometry.setIndex(new BufferAttribute(topology.edges, 1));
  (resources.mask.array as Float32Array).set(topology.mask);
  resources.mask.needsUpdate = true;
}

function createResources(context: EffectVisualContext): Resources {
  const order = GHOST_RENDER.RENDER_ORDER;
  const shared: SharedUniforms = {
    uTime: { value: 0 },
    uOctaves: { value: clampOctaves(context.effectQuality.noiseOctaves) },
    uTransition: { value: 0 },
    uDissolve: { value: 1 },
  };
  const face: FaceUniforms = {
    uVisibility: { value: 0 },
    uFlicker: { value: 1 },
    uFaceCenter: { value: new Vector2() },
    uNoiseScale: { value: 0 },
  };
  const gradeLevel: IUniform<number> = { value: 0 };
  const mistLevel: IUniform<number> = { value: 0 };
  const aspect: IUniform<number> = { value: context.compositeSize.width / context.compositeSize.height };

  const quadGeometry = new PlaneGeometry(1, 1);
  const vertexCount = FACE_TOPOLOGY.VERTEX_COUNT;
  const positions = new BufferAttribute(new Float32Array(vertexCount * 3), 3).setUsage(DynamicDrawUsage);
  const normals = new BufferAttribute(new Float32Array(vertexCount * 3), 3).setUsage(DynamicDrawUsage);
  const mask = new BufferAttribute(new Float32Array(vertexCount * FACE_TOPOLOGY.MASK_STRIDE), FACE_TOPOLOGY.MASK_STRIDE);
  const faceGeometry = new BufferGeometry();
  faceGeometry.setAttribute("position", positions);
  faceGeometry.setAttribute("normal", normals);
  faceGeometry.setAttribute("aMask", mask);
  // The wireframe shares the face vertex buffers; only its index differs.
  const wireGeometry = new BufferGeometry();
  wireGeometry.setAttribute("position", positions);
  wireGeometry.setAttribute("aMask", mask);

  const gradeMaterial = createMaterial(
    "GhostGrade",
    GHOST_QUAD_VERTEX_SHADER,
    GHOST_GRADE_FRAGMENT_SHADER,
    { ...shared, uLevel: gradeLevel, uAspect: aspect, uTint: { value: color(GHOST_RENDER.GRADE_TINT) } },
    "multiply",
  );
  const mistMaterial = createMaterial(
    "GhostMist",
    GHOST_QUAD_VERTEX_SHADER,
    GHOST_MIST_FRAGMENT_SHADER,
    { ...shared, uLevel: mistLevel, uAspect: aspect, uMistColor: { value: color(GHOST_RENDER.MIST_COLOR) } },
    "add",
  );
  const pallorMaterial = createMaterial(
    "GhostPallor",
    GHOST_FACE_VERTEX_SHADER,
    GHOST_PALLOR_FRAGMENT_SHADER,
    { ...shared, ...face, uPallor: { value: color(GHOST_RENDER.PALLOR) } },
    "multiply",
    true,
  );
  const glowMaterial = createMaterial(
    "GhostGlow",
    GHOST_FACE_VERTEX_SHADER,
    GHOST_GLOW_FRAGMENT_SHADER,
    {
      ...shared,
      ...face,
      uGlowColor: { value: color(GHOST_RENDER.GLOW_COLOR) },
      uEyeColor: { value: color(GHOST_RENDER.EYE_COLOR) },
    },
    "add",
    true,
  );
  const wireMaterial = createMaterial(
    "GhostWire",
    GHOST_WIRE_VERTEX_SHADER,
    GHOST_WIRE_FRAGMENT_SHADER,
    { ...shared, ...face, uLineColor: { value: color(GHOST_RENDER.LINE_COLOR) } },
    "add",
  );

  const ribbonIntensity: IUniform<number>[] = [];
  const ribbonMaterials: ShaderMaterial[] = [];
  const ribbons: Mesh[] = GHOST_RENDER.RIBBONS.map((style, index) => {
    const intensity: IUniform<number> = { value: 0 };
    ribbonIntensity.push(intensity);
    const material = createMaterial(
      `GhostAura${index}`,
      GHOST_QUAD_VERTEX_SHADER,
      GHOST_AURA_FRAGMENT_SHADER,
      {
        ...shared,
        uIntensity: intensity,
        uSpeed: { value: style.speed },
        uSeed: { value: style.seed },
        uColorA: { value: color(style.colorA) },
        uColorB: { value: color(style.colorB) },
      },
      "add",
    );
    ribbonMaterials.push(material);
    return prepare(new Mesh(quadGeometry, material), `GhostAura${index}`, order.AURA + index * 0.01);
  });

  const objects: GhostVisualObjects = {
    grade: prepare(new Mesh(quadGeometry, gradeMaterial), "GhostGrade", order.GRADE),
    mist: prepare(new Mesh(quadGeometry, mistMaterial), "GhostMist", order.MIST),
    pallor: prepare(new Mesh(faceGeometry, pallorMaterial), "GhostPallor", order.PALLOR),
    glow: prepare(new Mesh(faceGeometry, glowMaterial), "GhostGlow", order.GLOW),
    wire: prepare(new LineSegments(wireGeometry, wireMaterial), "GhostWire", order.WIRE),
    ribbons,
    faceGeometry,
    wireGeometry,
  };
  return {
    objects,
    sceneObjects: [objects.grade, objects.mist, objects.pallor, objects.glow, objects.wire, ...objects.ribbons],
    frameQuads: [objects.grade, objects.mist],
    quadGeometry,
    materials: [gradeMaterial, mistMaterial, pallorMaterial, glowMaterial, wireMaterial, ...ribbonMaterials],
    positions,
    normals,
    mask,
    shared,
    face,
    gradeLevel,
    mistLevel,
    aspect,
    ribbonIntensity,
  };
}

export function createGhostVisual(options: GhostVisualOptions = {}): GhostVisual {
  const loadSource = options.loadTopologySource ?? loadFaceTopologySource;

  let resources: Resources | null = null;
  /** CPU-only, kept across dispose/init (depends only on the static tesselation). */
  let topology: FaceTopology | null = null;
  let topologyStatus: GhostTopologyStatus = "idle";
  let topologyFailedAtMs = Number.NEGATIVE_INFINITY;

  const visual = createGhostVisualState();
  const levels = createGhostLevels();
  const head: HeadFrame = createHeadFrame();
  const nextHead: HeadFrame = createHeadFrame();
  /** True while `resources.positions` holds a pose from a real face result in the current composite scale. */
  let hasPose = false;
  let poseFromMs: number | null = null;
  let poseWidth = 0;
  let poseHeight = 0;
  let hadFaceLastTick = false;

  const snapshot = {
    transition: 0,
    faceVisibility: 0,
    faceAnchoredLevel: 0,
    frameGradeLevel: 0,
    frameMistLevel: 0,
    fallbackActive: false,
    faceMeshVisible: false,
    frameLayersVisible: false,
    visibleAuraRibbons: 0,
    topologyStatus: "idle" as GhostTopologyStatus,
    poseFromMs: null as number | null,
  };

  function dropPose(): void {
    hasPose = false;
    poseFromMs = null;
    visual.faceVisibility = 0;
  }

  function requestTopology(nowMs: number): void {
    if (topologyStatus === "loading" || topologyStatus === "ready") return;
    if (topologyStatus === "failed" && !(nowMs - topologyFailedAtMs >= GHOST_VISUAL.TOPOLOGY_RETRY_MS)) return;
    topologyStatus = "loading";
    loadSource()
      .then((source) => {
        const built = buildFaceTopology(source);
        if (built.meshTriangleCount === 0) throw new Error("Face tesselation produced no triangles");
        topology = built;
        topologyStatus = "ready";
        if (resources) applyTopology(resources, built);
      })
      .catch(() => {
        // Face-anchored layers stay off; the Ghost_Fallback_Grade still renders.
        topologyStatus = "failed";
        topologyFailedAtMs = nowMs;
      });
  }

  function hideAll(res: Resources): void {
    for (const object of res.sceneObjects) object.visible = false;
  }

  function writeSnapshot(faceMeshVisible: boolean, frameLayersVisible: boolean, ribbons: number): void {
    snapshot.transition = visual.transition;
    snapshot.faceVisibility = visual.faceVisibility;
    snapshot.faceAnchoredLevel = levels.faceAnchored;
    snapshot.frameGradeLevel = levels.frameGrade;
    snapshot.frameMistLevel = levels.frameMist;
    snapshot.fallbackActive = levels.fallbackActive;
    snapshot.faceMeshVisible = faceMeshVisible;
    snapshot.frameLayersVisible = frameLayersVisible;
    snapshot.visibleAuraRibbons = ribbons;
    snapshot.topologyStatus = topologyStatus;
    snapshot.poseFromMs = hasPose ? poseFromMs : null;
  }

  /** Writes positions, normals and the head frame from a usable face. Returns false for a degenerate face. */
  function acceptFace(res: Resources, input: RenderInput, context: EffectVisualContext, faceTopology: FaceTopology): boolean {
    const face = input.face;
    if (!isUsableFace(face)) return false;
    const positions = res.positions.array as Float32Array;
    writeFacePositions(face, context.compositeSize, positions);
    if (!computeHeadFrame(positions, nextHead)) {
      // Positions were overwritten with unusable data; never draw them.
      dropPose();
      return false;
    }
    const reacquired = !hadFaceLastTick;
    if (
      reacquired &&
      visual.faceVisibility > 0 &&
      shouldRestartFaceFade(head.centerX, head.centerY, nextHead.centerX, nextHead.centerY, nextHead.width)
    ) {
      visual.faceVisibility = 0;
    }
    head.centerX = nextHead.centerX;
    head.centerY = nextHead.centerY;
    head.width = nextHead.width;
    head.height = nextHead.height;
    head.roll = nextHead.roll;
    computeVertexNormals(positions, faceTopology.triangles, res.normals.array as Float32Array);
    res.positions.needsUpdate = true;
    res.normals.needsUpdate = true;
    hasPose = true;
    poseFromMs = input.nowMs;
    poseWidth = context.compositeSize.width;
    poseHeight = context.compositeSize.height;
    visual.lastFaceAtMs = input.nowMs;
    return true;
  }

  return {
    id: GHOST_RENDER.ID,

    init(context: EffectVisualContext) {
      if (resources) return;
      resources = createResources(context);
      if (topology) applyTopology(resources, topology);
      for (const object of resources.sceneObjects) context.scene.add(object);
    },

    update(input: RenderInput, deltaMs: number, context: EffectVisualContext) {
      const res = resources;
      if (!res) return;
      const { objects } = res;
      const size = context.compositeSize;
      const target = ghostTransitionTarget(input.activeEffect, input.ghost);
      if (target === 1) requestTopology(input.nowMs);
      visual.transition = stepGhostTransition(visual.transition, target, deltaMs, input.reducedMotion);

      if (visual.transition <= 0 && target === 0) {
        // Neutral: draw nothing and hold no pose, so a later transformation starts from a fresh face result.
        hideAll(res);
        dropPose();
        hadFaceLastTick = false;
        computeGhostLevels(0, 0, input.reducedMotion, levels);
        writeSnapshot(false, false, 0);
        return;
      }

      const faceTopology = topology;
      const faceAvailable = faceTopology !== null && acceptFace(res, input, context, faceTopology);
      if (!faceAvailable && hasPose && (poseWidth !== size.width || poseHeight !== size.height)) {
        // Held positions are in the previous composite scale and would be misplaced.
        dropPose();
      }
      hadFaceLastTick = faceAvailable;
      visual.faceVisibility = hasPose
        ? stepFaceVisibility(visual.faceVisibility, faceAvailable, input.nowMs, visual.lastFaceAtMs, deltaMs)
        : 0;
      if (visual.faceVisibility <= 0 && !faceAvailable) dropPose();

      visual.motionTimeS = advanceGhostTime(visual.motionTimeS, deltaMs, input.reducedMotion);
      computeGhostLevels(visual.transition, visual.faceVisibility, input.reducedMotion, levels);

      const { shared, face } = res;
      shared.uTime.value = visual.motionTimeS;
      shared.uOctaves.value = clampOctaves(context.effectQuality.noiseOctaves);
      shared.uTransition.value = levels.transition;
      shared.uDissolve.value = levels.dissolve;
      face.uVisibility.value = visual.faceVisibility;
      face.uFlicker.value = input.reducedMotion ? 0 : 1;
      face.uFaceCenter.value.set(head.centerX, head.centerY);
      face.uNoiseScale.value = head.width > 0 ? 1 / head.width : 0;

      // Frame-level layers: no landmarks involved.
      const epsilon = GHOST_VISUAL.VISIBLE_EPSILON;
      res.aspect.value = size.width / size.height;
      res.gradeLevel.value = levels.frameGrade;
      res.mistLevel.value = levels.frameMist;
      for (const quad of res.frameQuads) {
        quad.scale.set(size.width, size.height, 1);
        quad.position.set(size.width / 2, size.height / 2, GHOST_RENDER.Z);
      }
      objects.grade.visible = levels.frameGrade > epsilon;
      objects.mist.visible = levels.frameMist > epsilon;

      // Face-anchored layers: only from a pose of a real face result.
      const showFace = hasPose && levels.faceAnchored > epsilon && faceTopology !== null;
      objects.pallor.visible = showFace;
      objects.glow.visible = showFace;
      objects.wire.visible = showFace;

      const ribbonCount = showFace ? auraRibbonCount(context.effectQuality.auraRibbons) : 0;
      const compensation = ribbonCompensation(ribbonCount);
      const upX = -Math.sin(head.roll);
      const upY = Math.cos(head.roll);
      const offset = GHOST_RENDER.AURA_CENTER_UP * head.height;
      for (let index = 0; index < GHOST_RENDER.RIBBONS.length; index++) {
        const style = GHOST_RENDER.RIBBONS[index];
        const ribbon = objects.ribbons[index];
        const intensity = res.ribbonIntensity[index];
        if (!style || !ribbon || !intensity) continue;
        const visible = index < ribbonCount;
        ribbon.visible = visible;
        if (!visible) continue;
        const breath = input.reducedMotion
          ? 1
          : 1 + GHOST_RENDER.AURA_BREATH * Math.sin(visual.motionTimeS * GHOST_RENDER.AURA_BREATH_RATE + style.seed);
        const scale = 2 * style.scale * breath;
        ribbon.position.set(head.centerX + upX * offset, head.centerY + upY * offset, GHOST_RENDER.Z);
        ribbon.rotation.set(0, 0, head.roll);
        ribbon.scale.set(head.width * scale, head.height * scale * GHOST_RENDER.AURA_ASPECT, 1);
        intensity.value = style.intensity * levels.faceAnchored * compensation;
      }

      writeSnapshot(showFace, objects.grade.visible || objects.mist.visible, ribbonCount);
    },

    recreate() {
      // The renderer re-uploads buffers and recompiles programs from CPU-side
      // data on the next draw; flag everything so nothing is skipped.
      if (!resources) return;
      for (const material of resources.materials) material.needsUpdate = true;
      resources.positions.needsUpdate = true;
      resources.normals.needsUpdate = true;
      resources.mask.needsUpdate = true;
    },

    dispose() {
      const res = resources;
      resources = null;
      if (res) {
        for (const object of res.sceneObjects) object.removeFromParent();
        res.quadGeometry.dispose();
        res.objects.faceGeometry.dispose();
        res.objects.wireGeometry.dispose();
        for (const material of res.materials) material.dispose();
      }
      resetGhostVisualState(visual);
      computeGhostLevels(0, 0, false, levels);
      dropPose();
      hadFaceLastTick = false;
      writeSnapshot(false, false, 0);
    },

    snapshot() {
      return snapshot;
    },

    objects() {
      return resources?.objects ?? null;
    },
  };
}
