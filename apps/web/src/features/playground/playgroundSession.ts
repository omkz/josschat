/**
 * Playground session: wires one set of engines to the view and owns the
 * single teardown path for them (Requirements 2.8, 15.1, 15.3, 15.5, 15.7,
 * 15.8; design "Lifecycle interfaces", "Visibility and lifecycle").
 *
 * Framework-independent: no Svelte. `Playground.svelte` creates the real
 * engines, hands them to `createPlaygroundSession`, mirrors the view
 * callbacks into runes and calls `dispose()` on unmount and on `pagehide`.
 *
 * Resources a connected session holds, and where each one is released:
 * - camera, render and orchestrator subscriptions: unsubscribed first in
 *   `dispose`, so teardown side effects never reach the view or restart the loop;
 * - the single `visibilitychange` listener: removed in `dispose`;
 * - the single `prefers-reduced-motion` `change` listener of the
 *   Reduced_Motion source: added in `connect`, removed in `dispose`;
 * - the animation frame: `orchestrator.stop()` (camera stop) and
 *   `orchestrator.dispose()`;
 * - MediaStream tracks, their `ended` listeners, the `<video>` `srcObject`
 *   and a late `getUserMedia` result: `camera.stop()` and `camera.dispose()`
 *   (both invalidate the Request_Token, so a stream that arrives afterwards
 *   has its tracks stopped and is never attached);
 * - MediaPipe task instances and in-flight model loads: `tracking.dispose()`;
 * - Effect visual GPU objects: `visuals.dispose()`;
 * - renderer, scene GPU objects, canvas context listeners and the
 *   context-restore timer: `render.dispose()`.
 *
 * Stop versus dispose. `stopCamera()` is the user-visible stop: the camera
 * releases its tracks, the orchestrator cancels the frame, pauses tracking,
 * closes every MediaPipe task instance and returns every effect to neutral,
 * so a stopped camera leaves no track, animation frame or task instance
 * (Requirement 15.3). GPU objects and the cached WASM fileset stay, so
 * `startCamera()` reaches `active` again without a page reload or a GPU
 * rebuild; the Active_Effect's task instances are created again on restart.
 * `dispose()` releases everything and is terminal; a later view needs a new
 * session.
 *
 * Page lifecycle. `bindPageLifecycle` uses `pagehide`, not `beforeunload`:
 * `pagehide` fires for every unload and for entry into the back/forward
 * cache, while a `beforeunload` listener makes Firefox skip the cache and is
 * not reliably dispatched on mobile. The session is disposed on every
 * `pagehide`, whether or not the page may be cached, so a cached page holds
 * no camera, task instance or GPU object. When the page comes back from the
 * cache (`pageshow` with `persisted`), the owner builds a fresh session,
 * which starts idle.
 */
import type { CameraController, CameraError, CameraState } from "../../engines/camera/cameraController";
import {
  readCameraSettings,
  type DiagnosticsSnapshot,
  type QualityTierHistoryEntry,
} from "../../engines/diagnostics/diagnosticsCollector";
import type { RenderEngine } from "../../engines/render/renderEngine";
import { RenderEngineError, type RenderErrorReason } from "../../engines/render/webgl";
import type { TrackingEngine } from "../../engines/tracking/trackingEngine";
import type { EffectVisualSwitcher } from "./effectVisuals";
import type { ActiveEffectId } from "./effects";
import type { FallbackControlId } from "./fallbackAvailability";
import type { OrchestratorSnapshot, PlaygroundOrchestrator } from "./orchestrator";
import type { ReducedMotionSource } from "./reducedMotion";

export interface PlaygroundSessionEngines {
  readonly camera: Pick<CameraController, "state" | "error" | "subscribe" | "start" | "stop" | "attachVideo" | "dispose"> &
    // Optional: only read for the Diagnostics camera settings.
    Partial<Pick<CameraController, "getStream">>;
  readonly tracking: Pick<TrackingEngine, "dispose">;
  readonly render: Pick<RenderEngine, "error" | "init" | "onStateChange" | "dispose">;
  readonly visuals: Pick<EffectVisualSwitcher, "activate" | "dispose">;
  readonly orchestrator: Pick<
    PlaygroundOrchestrator,
    | "getSnapshot"
    | "subscribe"
    | "start"
    | "stop"
    | "setPageHidden"
    | "setActiveEffect"
    | "dismissPausedNotice"
    | "dispatchFallback"
    | "retryTracking"
    | "dispose"
  > &
    Partial<Pick<PlaygroundOrchestrator, "setCameraSettings" | "diagnostics">>;
}

/** Receives only UI-meaningful state; the Svelte view mirrors it into runes. */
export interface PlaygroundSessionView {
  onCamera(state: CameraState, error: CameraError | null): void;
  onLoop(snapshot: OrchestratorSnapshot): void;
  onRenderError(reason: RenderErrorReason | null): void;
}

/** The part of `document` the session uses for the single `visibilitychange` listener. */
export type VisibilitySource = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/** Teardown steps in the order `dispose` runs them. */
export const TEARDOWN_STEPS = Object.freeze([
  "listeners",
  "orchestrator",
  "camera",
  "tracking",
  "visuals",
  "render",
] as const);

export type TeardownStep = (typeof TEARDOWN_STEPS)[number];

export interface PlaygroundSessionOptions {
  readonly engines: PlaygroundSessionEngines;
  readonly view: PlaygroundSessionView;
  readonly document: VisibilitySource;
  /** Bound elements, read when the loop starts and on `connect`. */
  readonly getVideo: () => HTMLVideoElement | null;
  readonly getCanvas: () => HTMLCanvasElement | null;
  /**
   * Reduced_Motion source the orchestrator reads per tick (Requirement 14.6).
   * The session owns its `change` listener: `connect` adds it, `dispose` removes it.
   */
  readonly reducedMotion?: Pick<ReducedMotionSource, "connect" | "dispose">;
  /**
   * Called when one teardown step throws. The remaining steps still run, so
   * one failing `dispose` cannot leak the other resources. Never receives media.
   */
  readonly onTeardownError?: (step: TeardownStep, cause: unknown) => void;
}

export interface PlaygroundSession {
  /**
   * Subscribes to the engines, adds the `visibilitychange` listener,
   * registers the Active_Effect's visuals, attaches the bound `<video>` and
   * publishes the initial state to the view. Idempotent; no-op after dispose.
   */
  connect(): void;
  startCamera(): void;
  /** User-visible stop: releases tracks, the frame and task instances; GPU objects stay for a restart. */
  stopCamera(): void;
  selectEffect(effect: ActiveEffectId): void;
  /** Fallback_Control activation; returns whether the Action_Reducer accepted it (Requirement 11.7). */
  dispatchFallback(id: FallbackControlId): boolean;
  /** Retry control after a model-load error or a tracking failure (Requirements 4.9, 15.4); returns whether a retry started. */
  retryTracking(): boolean;
  dismissPausedNotice(): void;
  attachVideo(video: HTMLVideoElement | null): void;
  getSnapshot(): OrchestratorSnapshot;
  /** Diagnostics snapshot for the throttled panel reader; `null` when unavailable or disposed. */
  readDiagnostics(): DiagnosticsSnapshot | null;
  /** Quality_Tier history for the diagnostics export, oldest first; empty when unavailable or disposed. */
  readDiagnosticsHistory(): readonly QualityTierHistoryEntry[];
  readonly disposed: boolean;
  /** Releases every resource in `TEARDOWN_STEPS` order. Idempotent and terminal. */
  dispose(): void;
}

export function createPlaygroundSession(options: PlaygroundSessionOptions): PlaygroundSession {
  const { engines, view, document: doc, getVideo, getCanvas } = options;
  const { camera, tracking, render, visuals, orchestrator } = engines;

  let connected = false;
  let disposed = false;
  const unsubscribers: (() => void)[] = [];

  const onVisibilityChange = (): void => orchestrator.setPageHidden(doc.hidden);

  /** Starts the loop when the camera becomes active; any other camera state stops it. */
  function syncLoop(state: CameraState): void {
    if (state !== "active") {
      orchestrator.stop();
      return;
    }
    const video = getVideo();
    const canvas = getCanvas();
    if (!video || !canvas) return;
    try {
      // No-op when the renderer is already initialized (camera restart).
      render.init(canvas, video);
      view.onRenderError(null);
    } catch (caught: unknown) {
      view.onRenderError(caught instanceof RenderEngineError ? caught.reason : "renderer-init-failed");
      return;
    }
    orchestrator.start(video);
    // Once per camera start, never per frame (Requirement 12.1 camera resolution).
    orchestrator.setCameraSettings?.(readCameraSettings(camera.getStream?.()));
  }

  function runStep(step: TeardownStep, action: () => void): void {
    try {
      action();
    } catch (cause: unknown) {
      options.onTeardownError?.(step, cause);
    }
  }

  return {
    connect() {
      if (connected || disposed) return;
      connected = true;
      unsubscribers.push(orchestrator.subscribe(view.onLoop));
      unsubscribers.push(
        render.onStateChange((state, error) => {
          if (state === "error") view.onRenderError(error?.reason ?? "renderer-init-failed");
        }),
      );
      unsubscribers.push(
        camera.subscribe((next) => {
          view.onCamera(next, camera.error);
          syncLoop(next);
        }),
      );
      // The single visibilitychange listener (Requirement 6.6). It pauses and
      // resumes tracking and rendering only; the camera stays live.
      doc.addEventListener("visibilitychange", onVisibilityChange);
      // Live OS setting changes; the orchestrator picks the value up on the next tick.
      options.reducedMotion?.connect();

      view.onCamera(camera.state, camera.error);
      view.onLoop(orchestrator.getSnapshot());
      view.onRenderError(render.error?.reason ?? null);
      camera.attachVideo(getVideo());
      // After the initial publish, since a visual failure reports a render error.
      visuals.activate(orchestrator.getSnapshot().activeEffect);
    },

    startCamera() {
      if (disposed) return;
      void camera.start();
    },

    stopCamera() {
      if (disposed) return;
      camera.stop();
    },

    selectEffect(effect) {
      if (disposed) return;
      orchestrator.setActiveEffect(effect);
    },

    dispatchFallback(id) {
      if (disposed) return false;
      return orchestrator.dispatchFallback(id);
    },

    retryTracking() {
      if (disposed) return false;
      return orchestrator.retryTracking();
    },

    dismissPausedNotice() {
      if (disposed) return;
      orchestrator.dismissPausedNotice();
    },

    attachVideo(video) {
      if (disposed) return;
      camera.attachVideo(video);
    },

    getSnapshot: () => orchestrator.getSnapshot(),
    readDiagnostics: () => (disposed ? null : (orchestrator.diagnostics?.getSnapshot() ?? null)),
    readDiagnosticsHistory: () => (disposed ? [] : (orchestrator.diagnostics?.getQualityTierHistory() ?? [])),

    get disposed() {
      return disposed;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      runStep("listeners", () => {
        doc.removeEventListener("visibilitychange", onVisibilityChange);
        options.reducedMotion?.dispose();
        for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      });
      runStep("orchestrator", () => orchestrator.dispose());
      runStep("camera", () => {
        camera.attachVideo(null);
        camera.dispose();
      });
      runStep("tracking", () => tracking.dispose());
      runStep("visuals", () => visuals.dispose());
      runStep("render", () => render.dispose());
    },
  };
}

export interface PageLifecycleHandlers {
  /** Every `pagehide`: unload or entry into the back/forward cache. */
  onLeave(): void;
  /** `pageshow` with `persisted`: the page came back from the back/forward cache. */
  onRestore(): void;
}

/** Adds the `pagehide` and `pageshow` listeners. Returns a function that removes both. */
export function bindPageLifecycle(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  handlers: PageLifecycleHandlers,
): () => void {
  const onPageHide = (): void => handlers.onLeave();
  const onPageShow = (event: Event): void => {
    if ((event as PageTransitionEvent).persisted === true) handlers.onRestore();
  };
  target.addEventListener("pagehide", onPageHide);
  target.addEventListener("pageshow", onPageShow);
  return () => {
    target.removeEventListener("pagehide", onPageHide);
    target.removeEventListener("pageshow", onPageShow);
  };
}
