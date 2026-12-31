/**
 * Render_Engine: draws the camera frame and Effect visuals into the
 * Composite_Canvas with Three.js (Requirement 6.1).
 *
 * Contracts (design: Runtime loop ownership, Coordinate spaces, GPU resource
 * ownership):
 * - Never calls `requestAnimationFrame`. The Playground orchestrator owns the
 *   single loop and calls `render(input, deltaMs)` once per tick
 *   (Requirement 6.2). Loop state lives here and in Effect visual modules,
 *   never in Svelte state.
 * - `render` clamps `deltaMs` to `RENDER_TIMING.MAX_DELTA_MS` (Requirement 6.12).
 * - Geometries, materials, textures and particle buffers are created once
 *   (engine `init` and Effect visual `init`) and reused every tick
 *   (Requirement 6.4).
 * - Context loss (Requirement 6.8): on `webglcontextlost` the engine calls
 *   `preventDefault` (so the browser may restore), enters `context-lost` and
 *   makes no GL calls. On `webglcontextrestored` Three.js resets its GPU
 *   caches and re-uploads every geometry, material and texture from the
 *   CPU-side data still held on those objects; the engine reapplies the
 *   drawing-buffer size, marks its own material and texture for re-upload and
 *   calls each Effect visual's `recreate`. If no restore arrives within
 *   `RENDER_TIMING.CONTEXT_RESTORE_TIMEOUT_MS`, or recreating throws, the
 *   engine enters `error` with reason `context-lost`. A late restore still
 *   recovers to `ready`.
 * - `dispose` (Requirement 6.9) removes listeners, clears the restore timer,
 *   disposes every Effect visual, every geometry/material/texture left in the
 *   scene, the background resources and the renderer. Idempotent. Render
 *   targets are owned by Effect visuals and disposed by them; the engine
 *   itself draws straight to the canvas. Cancelling the animation frame is
 *   the orchestrator's job, since it owns the loop.
 * - Never calls `captureStream` in M1. The Composite_Canvas is exposed through
 *   `canvas` so a later milestone can (Requirement 3.4).
 * - Draws unmirrored. No transform here flips x; mirroring is CSS-only on the
 *   Preview element (Requirements 3.1, 3.2, 3.3).
 * - Framework-independent: no Svelte imports, no reactive state.
 * - Internal resolution is `computeCompositeSize(cameraFrameSize, renderScale)`
 *   and nothing else. Container size and `devicePixelRatio` never feed into it
 *   (Requirements 3.6, 6.5, 13.11).
 */
import {
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PlaneGeometry,
  SRGBColorSpace,
  Scene,
  Texture,
  VideoTexture,
  WebGLRenderer,
  type Material,
  type Object3D,
} from "three";
import { QUALITY_TIERS, type QualityTier, type QualityTierName } from "../quality/qualityController";
import type { Lifecycle } from "../shared/lifecycle";
import type { CompositeSize } from "./coordinates";
import type { EffectVisual, RenderInput } from "./effectVisual";
import { canIssueGLCalls, nextRenderEngineState, type RenderEngineEvent, type RenderEngineState } from "./renderState";
import { RENDER_TIMING, clampDeltaMs } from "./renderTiming";
import { RenderEngineError, acquireWebGL2Context } from "./webgl";

export type { RenderEngineState } from "./renderState";

export const RENDER_SCENE = Object.freeze({
  /**
   * Composite size used until the `<video>` element reports its frame size.
   * Matches the 480p ideal camera request; replaced as soon as real
   * dimensions are known (`syncFrameSize`).
   */
  FALLBACK_FRAME_WIDTH: 640,
  FALLBACK_FRAME_HEIGHT: 480,
  /** Orthographic depth range. Effect layers use z inside this range. */
  CAMERA_NEAR: -1000,
  CAMERA_FAR: 1000,
  /** Drawn before every Effect layer. */
  BACKGROUND_RENDER_ORDER: -1000,
  CLEAR_COLOR: 0x000000,
  /**
   * Smallest composite width or height. Guards against degenerate drawing
   * buffers from tiny frames; reached by raising the effective scale, so the
   * camera aspect ratio is kept.
   */
  MIN_COMPOSITE_DIMENSION: 16,
  /** Render_Scale never upsamples beyond the camera frame. */
  MAX_RENDER_SCALE: 1,
});

/** Effect-quality fields of a Quality tier, read by Effect visuals (task 18.x). */
export type EffectQuality = Pick<QualityTier, "emberCount" | "auraRibbons" | "noiseOctaves">;

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Internal resolution of the Composite_Canvas for a camera frame size and a
 * Render_Scale (Requirements 3.6, 13.10, 13.12). Pure: no container size, no
 * `devicePixelRatio`, no DOM.
 *
 * - `renderScale` is clamped to at most `MAX_RENDER_SCALE`.
 * - Both axes use the same effective scale and are rounded to the nearest
 *   integer, so the result keeps the frame aspect ratio within half a pixel
 *   per axis.
 * - If the shorter side would fall below `MIN_COMPOSITE_DIMENSION`, the
 *   effective scale is raised uniformly until it reaches it (capped at the
 *   frame size itself, so a frame smaller than the minimum stays unscaled).
 *
 * Throws `RangeError` for a non-positive or non-finite frame size or scale.
 */
export function computeCompositeSize(frameSize: CompositeSize, renderScale: number): CompositeSize {
  const { width, height } = frameSize;
  if (!isPositiveFinite(width) || !isPositiveFinite(height)) {
    throw new RangeError(`Invalid camera frame size ${width}x${height}`);
  }
  if (!isPositiveFinite(renderScale)) {
    throw new RangeError(`Invalid Render_Scale ${renderScale}`);
  }
  const shorterSide = Math.min(width, height);
  const minScale = Math.min(RENDER_SCENE.MAX_RENDER_SCALE, RENDER_SCENE.MIN_COMPOSITE_DIMENSION / shorterSide);
  const scale = Math.max(minScale, Math.min(RENDER_SCENE.MAX_RENDER_SCALE, renderScale));
  return toPixelSize(width * scale, height * scale);
}

function sameSize(a: CompositeSize, b: CompositeSize): boolean {
  return a.width === b.width && a.height === b.height;
}

function effectQualityOf(tier: QualityTier): EffectQuality {
  return { emberCount: tier.emberCount, auraRibbons: tier.auraRibbons, noiseOctaves: tier.noiseOctaves };
}

export type RenderEngineStateListener = (state: RenderEngineState, error: RenderEngineError | null) => void;

/** Timer hooks, injectable so tests can drive the restore timeout. */
export interface RenderEngineTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * The part of `WebGLRenderer` the engine uses. Lets tests substitute a
 * recording renderer, since Node has no WebGL.
 */
export type CompositeRenderer = Pick<
  WebGLRenderer,
  "outputColorSpace" | "setClearColor" | "setPixelRatio" | "setSize" | "render" | "dispose"
>;

export type CompositeRendererFactory = (canvas: HTMLCanvasElement, context: WebGL2RenderingContext) => CompositeRenderer;

const defaultRendererFactory: CompositeRendererFactory = (canvas, context) => new WebGLRenderer({ canvas, context });

export interface RenderEngineOptions {
  /** Defaults to `RENDER_TIMING.CONTEXT_RESTORE_TIMEOUT_MS`. */
  readonly contextRestoreTimeoutMs?: number;
  /** Defaults to the global timer functions. */
  readonly timers?: RenderEngineTimers;
  /** Defaults to `new WebGLRenderer({ canvas, context })`. Overridden only in tests. */
  readonly createRenderer?: CompositeRendererFactory;
}

export interface RenderEngine extends Lifecycle<[HTMLCanvasElement, HTMLVideoElement]> {
  readonly state: RenderEngineState;
  /**
   * Set when `state === "error"`; `reason` is "webgl-unsupported",
   * "renderer-init-failed" or "context-lost" (restore failed: show retry).
   */
  readonly error: RenderEngineError | null;
  /** The Composite_Canvas, for later `captureStream`. `null` before init and after dispose. */
  readonly canvas: HTMLCanvasElement | null;
  /**
   * Called synchronously on every state change, including `context-lost`,
   * the restore back to `ready` and the restore failure to `error`. Returns
   * an unsubscribe function. Listener errors are reported and do not affect
   * the engine.
   */
  onStateChange(listener: RenderEngineStateListener): () => void;
  /**
   * Draws one frame: clamps `deltaMs` to `RENDER_TIMING.MAX_DELTA_MS`, syncs
   * the frame size, updates every registered Effect visual and renders the
   * video background plus visuals. No-op unless `ready` (no GL calls while
   * the context is lost). Returns true when a frame was drawn, false when
   * nothing was drawn (M4.3: Render_FPS counts drawn frames only).
   */
  render(input: RenderInput, deltaMs: number): boolean;
  /**
   * Resource counters for diagnostics and leak checks (M4.3 Requirements 1.2,
   * 7.4). Reused object, valid until the next call. GPU counts are `null`
   * when the renderer exposes no `info` (test renderers).
   */
  getStats(): RenderEngineStats;
  /**
   * Registers an Effect visual module (task 18.x). When the engine holds a
   * scene, `visual.init` runs now; otherwise it runs at engine `init`.
   * Throws on a duplicate id or if `visual.init` throws (the visual is then
   * not registered). No-op after dispose.
   */
  addEffectVisual(visual: EffectVisual): void;
  /** Disposes and unregisters the visual with this id. Returns false when unknown. */
  removeEffectVisual(id: string): boolean;
  /** Current internal resolution of the Composite_Canvas, in composite pixels. */
  getCompositeSize(): CompositeSize;
  /** Current Render_Scale (before minimum-size and maximum clamping). */
  getRenderScale(): number;
  /** Active tier name and its effect-quality fields, for Effect visuals. */
  getQualityTier(): QualityTierName;
  getEffectQuality(): EffectQuality;
  /**
   * Sets the Render_Scale from the Quality_Controller and resizes the drawing
   * buffer and camera when the computed size changes (Requirement 13.12).
   * Allowed before `init`; the value is applied at init. While the context is
   * lost the size is stored and applied on restore.
   * Throws `RangeError` for a non-positive or non-finite scale.
   */
  setRenderScale(scale: number): void;
  /**
   * Stores the tier's effect-quality fields (embers, aura ribbons, noise
   * octaves). Does not change Render_Scale; the caller applies that through
   * `setRenderScale` so the two axes stay independent stages.
   */
  setQualityTier(tier: QualityTierName): void;
  /**
   * Re-reads the bound `<video>` frame size and resizes when it changed (for
   * example on `loadedmetadata` or a `resize` event after a camera switch).
   * Keeps the current size while the video reports no dimensions. Returns
   * true when the composite size changed. No-op unless `ready`.
   */
  syncFrameSize(): boolean;
  /**
   * Initializes WebGL on `canvas` and binds a `VideoTexture` to `video` once.
   * No-op when `ready`, `context-lost` (a restore is pending) or `disposed`.
   * Retryable after `error`: held resources are released first. After a
   * `context-lost` error, pass a new canvas element, because a canvas whose
   * context stayed lost cannot produce a working context again.
   * Throws `RenderEngineError` on failure and also records it in `error`.
   */
  init(canvas: HTMLCanvasElement, video: HTMLVideoElement): void;
}

export interface RenderEngineStats {
  /** VideoTexture uploads since the engine was created (Three.js `onUpdate`). */
  readonly videoTextureUploads: number;
  readonly geometries: number | null;
  readonly textures: number | null;
  readonly programs: number | null;
}

/** `WebGLRenderer.info`, read only for diagnostics. */
type RendererInfo = Partial<Pick<WebGLRenderer, "info">>;

/** GPU objects created in `init`. Held together so dispose and restore can walk them. */
interface SceneResources {
  readonly renderer: CompositeRenderer;
  readonly scene: Scene;
  readonly camera: OrthographicCamera;
  readonly backgroundGeometry: PlaneGeometry;
  readonly backgroundMaterial: MeshBasicMaterial;
  readonly videoTexture: VideoTexture;
  readonly background: Mesh;
}

function toPixelSize(width: number, height: number): CompositeSize {
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

/** Frame size of the `<video>` element, or the 480p fallback before metadata loads. */
export function initialFrameSize(video: Pick<HTMLVideoElement, "videoWidth" | "videoHeight">): CompositeSize {
  if (video.videoWidth > 0 && video.videoHeight > 0) {
    return toPixelSize(video.videoWidth, video.videoHeight);
  }
  return { width: RENDER_SCENE.FALLBACK_FRAME_WIDTH, height: RENDER_SCENE.FALLBACK_FRAME_HEIGHT };
}

function disposeQuietly(resource: { dispose(): void } | null | undefined): void {
  try {
    resource?.dispose();
  } catch {
    // A failing dispose must not block releasing other resources.
  }
}

function reportListenerError(error: unknown): void {
  if (typeof globalThis.reportError === "function") globalThis.reportError(error);
}

function disposeMaterial(material: Material): void {
  // Textures referenced by the material (map, uniforms are owned by modules).
  for (const value of Object.values(material)) {
    if (value instanceof Texture) disposeQuietly(value);
  }
  disposeQuietly(material);
}

/**
 * Safety net for `dispose`: releases any geometry, material or material
 * texture still attached to the scene graph, then empties the scene.
 * Disposing an already-disposed Three.js object is harmless.
 */
export function disposeSceneGraph(root: Object3D): void {
  root.traverse((object) => {
    const candidate = object as Object3D & { geometry?: { dispose(): void }; material?: Material | Material[] };
    disposeQuietly(candidate.geometry);
    const material = candidate.material;
    if (Array.isArray(material)) material.forEach(disposeMaterial);
    else if (material) disposeMaterial(material);
  });
  root.clear();
}

function createSceneResources(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  size: CompositeSize,
  createRenderer: CompositeRendererFactory,
): SceneResources {
  const context = acquireWebGL2Context<WebGL2RenderingContext>(canvas);
  if (typeof context.isContextLost === "function" && context.isContextLost()) {
    throw new RenderEngineError("context-lost");
  }

  let renderer: CompositeRenderer | null = null;
  let backgroundGeometry: PlaneGeometry | null = null;
  let backgroundMaterial: MeshBasicMaterial | null = null;
  let videoTexture: VideoTexture | null = null;
  try {
    renderer = createRenderer(canvas, context);
    renderer.outputColorSpace = SRGBColorSpace;
    renderer.setClearColor(RENDER_SCENE.CLEAR_COLOR, 1);

    const scene = new Scene();
    // Bounds are set by applyCompositeSize.
    const camera = new OrthographicCamera(0, 1, 1, 0, RENDER_SCENE.CAMERA_NEAR, RENDER_SCENE.CAMERA_FAR);

    // Bound once to the <video> element; Three.js re-uploads each decoded frame.
    videoTexture = new VideoTexture(video);
    videoTexture.colorSpace = SRGBColorSpace;
    videoTexture.minFilter = LinearFilter;
    videoTexture.magFilter = LinearFilter;
    videoTexture.generateMipmaps = false;

    // Unit quad scaled to the composite size. Default UVs and flipY keep the
    // frame upright and unmirrored in the y-up scene space.
    backgroundGeometry = new PlaneGeometry(1, 1);
    backgroundMaterial = new MeshBasicMaterial({
      map: videoTexture,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const background = new Mesh(backgroundGeometry, backgroundMaterial);
    background.renderOrder = RENDER_SCENE.BACKGROUND_RENDER_ORDER;
    background.frustumCulled = false;
    scene.add(background);

    const resources: SceneResources = {
      renderer,
      scene,
      camera,
      backgroundGeometry,
      backgroundMaterial,
      videoTexture,
      background,
    };
    applyCompositeSize(resources, size);
    return resources;
  } catch (error: unknown) {
    disposeQuietly(backgroundGeometry);
    disposeQuietly(backgroundMaterial);
    disposeQuietly(videoTexture);
    disposeQuietly(renderer);
    throw error instanceof RenderEngineError ? error : new RenderEngineError("renderer-init-failed", error);
  }
}

/**
 * Sets the drawing-buffer size, camera bounds and background quad for `size`.
 * Pixel ratio is fixed at 1 and CSS size is left untouched: internal
 * resolution never depends on the container or `devicePixelRatio`
 * (Requirements 3.6, 6.5). The camera maps one scene unit to one composite
 * pixel (x right, y up, origin bottom-left).
 */
function applyCompositeSize(resources: SceneResources, size: CompositeSize): void {
  const { renderer, camera, background } = resources;
  renderer.setPixelRatio(1);
  renderer.setSize(size.width, size.height, false);
  camera.left = 0;
  camera.right = size.width;
  camera.top = size.height;
  camera.bottom = 0;
  camera.updateProjectionMatrix();
  background.scale.set(size.width, size.height, 1);
  background.position.set(size.width / 2, size.height / 2, 0);
}

/** Mutable form of the context handed to Effect visuals; updated in place. */
interface MutableVisualContext {
  scene: Scene;
  camera: OrthographicCamera;
  compositeSize: CompositeSize;
  qualityTier: QualityTierName;
  effectQuality: EffectQuality;
}

const defaultTimers: RenderEngineTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

export function createRenderEngine(options: RenderEngineOptions = {}): RenderEngine {
  const restoreTimeoutMs = options.contextRestoreTimeoutMs ?? RENDER_TIMING.CONTEXT_RESTORE_TIMEOUT_MS;
  const timers = options.timers ?? defaultTimers;
  const createRenderer = options.createRenderer ?? defaultRendererFactory;

  let state: RenderEngineState = "uninitialized";
  let error: RenderEngineError | null = null;
  let canvasRef: HTMLCanvasElement | null = null;
  let resources: SceneResources | null = null;
  let videoRef: HTMLVideoElement | null = null;
  let visualContext: MutableVisualContext | null = null;
  let restoreTimer: unknown = null;
  let hasRestoreTimer = false;
  /** Registration order is update order. */
  const visuals = new Map<string, EffectVisual>();
  /** Visuals whose `init` ran against the current scene. */
  const initializedVisuals = new Set<string>();
  const listeners = new Set<RenderEngineStateListener>();

  const initialTier: QualityTier = QUALITY_TIERS[0];
  let renderScale: number = initialTier.renderScale;
  let qualityTier: QualityTierName = initialTier.name;
  let effectQuality: EffectQuality = effectQualityOf(initialTier);
  let frameSize: CompositeSize = {
    width: RENDER_SCENE.FALLBACK_FRAME_WIDTH,
    height: RENDER_SCENE.FALLBACK_FRAME_HEIGHT,
  };
  let compositeSize: CompositeSize = computeCompositeSize(frameSize, renderScale);
  const stats = { videoTextureUploads: 0, geometries: null as number | null, textures: null as number | null, programs: null as number | null };
  const countVideoTextureUpload = (): void => {
    stats.videoTextureUploads += 1;
  };

  function transition(event: RenderEngineEvent, nextError: RenderEngineError | null): void {
    const next = nextRenderEngineState(state, event);
    const errorChanged = nextError !== error;
    if (next === state && !errorChanged) return;
    state = next;
    error = nextError;
    for (const listener of [...listeners]) {
      try {
        listener(state, error);
      } catch (caught: unknown) {
        reportListenerError(caught);
      }
    }
  }

  function clearRestoreTimer(): void {
    if (!hasRestoreTimer) return;
    timers.clearTimeout(restoreTimer);
    restoreTimer = null;
    hasRestoreTimer = false;
  }

  /** Recomputes the composite size and touches GPU state only when it changed. */
  function resizeIfNeeded(): boolean {
    const next = computeCompositeSize(frameSize, renderScale);
    if (sameSize(next, compositeSize)) return false;
    compositeSize = next;
    if (visualContext) visualContext.compositeSize = next;
    // While the context is lost the size is applied on restore instead.
    if (resources && canIssueGLCalls(state)) applyCompositeSize(resources, next);
    return true;
  }

  function syncFrameSizeInternal(): boolean {
    if (!canIssueGLCalls(state) || !videoRef) return false;
    const { videoWidth, videoHeight } = videoRef;
    if (!(videoWidth > 0 && videoHeight > 0)) return false;
    const next = toPixelSize(videoWidth, videoHeight);
    if (sameSize(next, frameSize)) return false;
    frameSize = next;
    return resizeIfNeeded();
  }

  function onContextLost(event: Event): void {
    // Required for the browser to fire `webglcontextrestored` later.
    event.preventDefault();
    if (state !== "ready") return;
    transition("contextLost", null);
    clearRestoreTimer();
    hasRestoreTimer = true;
    restoreTimer = timers.setTimeout(() => {
      restoreTimer = null;
      hasRestoreTimer = false;
      if (state === "context-lost") transition("restoreFailed", new RenderEngineError("context-lost"));
    }, restoreTimeoutMs);
  }

  function onContextRestored(): void {
    const awaitingRestore = state === "context-lost" || (state === "error" && error?.reason === "context-lost");
    if (!awaitingRestore || !resources || !visualContext) return;
    clearRestoreTimer();
    try {
      // Three.js has already rebuilt its GPU caches (its listener was added
      // first); everything below re-uploads lazily on the next draw.
      applyCompositeSize(resources, compositeSize);
      resources.videoTexture.needsUpdate = true;
      resources.backgroundMaterial.needsUpdate = true;
      for (const visual of visuals.values()) {
        if (initializedVisuals.has(visual.id)) visual.recreate(visualContext);
      }
    } catch (caught: unknown) {
      // From `context-lost` this enters `error`; a late restore already in
      // `error` stays there with the new cause.
      transition("restoreFailed", new RenderEngineError("context-lost", caught));
      return;
    }
    transition("contextRestored", null);
  }

  function initVisual(visual: EffectVisual): void {
    if (!visualContext || initializedVisuals.has(visual.id)) return;
    visual.init(visualContext);
    initializedVisuals.add(visual.id);
  }

  function releaseResources(): void {
    clearRestoreTimer();
    if (canvasRef) {
      canvasRef.removeEventListener("webglcontextlost", onContextLost);
      canvasRef.removeEventListener("webglcontextrestored", onContextRestored);
    }
    for (const visual of visuals.values()) {
      if (initializedVisuals.has(visual.id)) disposeQuietly(visual);
    }
    initializedVisuals.clear();
    visualContext = null;
    const held = resources;
    resources = null;
    if (!held) return;
    held.scene.remove(held.background);
    disposeQuietly(held.backgroundGeometry);
    disposeQuietly(held.backgroundMaterial);
    disposeQuietly(held.videoTexture);
    disposeSceneGraph(held.scene);
    disposeQuietly(held.renderer);
  }

  return {
    get state() {
      return state;
    },
    get error() {
      return error;
    },
    get canvas() {
      return canvasRef;
    },
    onStateChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    render(input, deltaMs) {
      if (!canIssueGLCalls(state) || !resources || !visualContext) return false;
      const clampedDeltaMs = clampDeltaMs(deltaMs);
      syncFrameSizeInternal();
      for (const visual of visuals.values()) {
        if (initializedVisuals.has(visual.id)) visual.update(input, clampedDeltaMs, visualContext);
      }
      resources.renderer.render(resources.scene, resources.camera);
      return true;
    },
    getStats() {
      const info = (resources?.renderer as RendererInfo | undefined)?.info;
      stats.geometries = info?.memory?.geometries ?? null;
      stats.textures = info?.memory?.textures ?? null;
      stats.programs = info?.programs?.length ?? null;
      return stats;
    },
    addEffectVisual(visual) {
      if (state === "disposed") return;
      if (visuals.has(visual.id)) throw new Error(`Effect visual "${visual.id}" is already registered`);
      if (visualContext) {
        visual.init(visualContext);
        initializedVisuals.add(visual.id);
      }
      visuals.set(visual.id, visual);
    },
    removeEffectVisual(id) {
      const visual = visuals.get(id);
      if (!visual) return false;
      visuals.delete(id);
      if (initializedVisuals.delete(id)) disposeQuietly(visual);
      return true;
    },
    getCompositeSize() {
      return compositeSize;
    },
    getRenderScale() {
      return renderScale;
    },
    getQualityTier() {
      return qualityTier;
    },
    getEffectQuality() {
      return effectQuality;
    },
    setRenderScale(scale) {
      if (!isPositiveFinite(scale)) throw new RangeError(`Invalid Render_Scale ${scale}`);
      if (state === "disposed") return;
      renderScale = scale;
      resizeIfNeeded();
    },
    setQualityTier(name) {
      if (state === "disposed") return;
      const tier = QUALITY_TIERS.find((candidate) => candidate.name === name);
      if (!tier) throw new RangeError(`Unknown quality tier ${String(name)}`);
      qualityTier = tier.name;
      effectQuality = effectQualityOf(tier);
      if (visualContext) {
        visualContext.qualityTier = qualityTier;
        visualContext.effectQuality = effectQuality;
      }
    },
    syncFrameSize() {
      return syncFrameSizeInternal();
    },
    init(canvas, video) {
      if (state === "ready" || state === "context-lost" || state === "disposed") return;
      // Retry after an error: drop whatever the failed attempt or the lost
      // context left behind before building again.
      releaseResources();
      canvasRef = null;
      videoRef = null;
      const frame = initialFrameSize(video);
      const size = computeCompositeSize(frame, renderScale);
      try {
        resources = createSceneResources(canvas, video, size, createRenderer);
        resources.videoTexture.onUpdate = countVideoTextureUpload;
        visualContext = {
          scene: resources.scene,
          camera: resources.camera,
          compositeSize: size,
          qualityTier,
          effectQuality,
        };
        for (const visual of visuals.values()) initVisual(visual);
      } catch (caught: unknown) {
        releaseResources();
        const failure =
          caught instanceof RenderEngineError ? caught : new RenderEngineError("renderer-init-failed", caught);
        transition("initFailed", failure);
        throw failure;
      }
      frameSize = frame;
      compositeSize = size;
      videoRef = video;
      canvasRef = canvas;
      canvas.addEventListener("webglcontextlost", onContextLost);
      canvas.addEventListener("webglcontextrestored", onContextRestored);
      transition("initSucceeded", null);
    },
    // The orchestrator drives ticks; there is no internal loop to start or pause.
    start() {},
    pause() {},
    resume() {},
    // Stop keeps GPU objects warm so a camera restart does not rebuild them.
    stop() {},
    dispose() {
      if (state === "disposed") return;
      // Disposes every initialized visual; uninitialized ones own nothing yet.
      releaseResources();
      visuals.clear();
      canvasRef = null;
      videoRef = null;
      transition("dispose", null);
      listeners.clear();
    },
  };
}
