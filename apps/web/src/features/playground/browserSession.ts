/**
 * Builds the real browser engines for one Playground session and hands them
 * to `createPlaygroundSession`. Shared by the guest Playground and the M2
 * Lobby_Chat_View so both views run the same camera, tracking, render and
 * orchestrator wiring (M2 design "M1 integration points").
 *
 * The Render_Engine is returned next to the session because the Lobby_Chat_View
 * captures its canvas as the Outgoing_Video_Track. The session keeps owning and
 * disposing every engine, including the Render_Engine.
 *
 * Framework-independent: no Svelte.
 */
import { createCameraController } from '../../engines/camera/cameraController';
import { createTrackingEngine } from '../../engines/tracking/trackingEngine';
import { createRenderEngine, type RenderEngine } from '../../engines/render/renderEngine';
import { createGhostVisual } from '../../engines/render/effects/ghostVisual';
import { createFireballVisual } from '../../engines/render/effects/fireballVisual';
import { createShieldVisual } from '../../engines/render/effects/shieldVisual';
import { createSunglassesVisual } from '../../engines/render/effects/sunglassesVisual';
import { createPlaygroundOrchestrator, type ComboHook } from './orchestrator';
import type { ActiveEffectId } from './effects';
import { createEffectVisualSwitcher } from './effectVisuals';
import type { FaceFilterId } from './faceFilters';
import { createPlaygroundSession, type PlaygroundSession, type PlaygroundSessionView } from './playgroundSession';
import { createReducedMotionSource, matchReducedMotion } from './reducedMotion';
import { observeLongTasks, type LongTaskObserverConstructor } from './longTaskObserver';

export interface BrowserSessionOptions {
  readonly activeEffect: ActiveEffectId;
  readonly view: PlaygroundSessionView;
  readonly getVideo: () => HTMLVideoElement | null;
  readonly getCanvas: () => HTMLCanvasElement | null;
  /** An Effect visual could not be built on the GPU. */
  readonly onVisualsError: () => void;
  /** Name used in teardown error logs, for example "Playground". */
  readonly label: string;
  /** Initial Gesture_Tracking_Setting (M3.2 Requirement 7). Defaults to true. */
  readonly trackingEnabled?: boolean;
  /** Gesture_Mode release hook (M3.2 Requirement 3); absent for local-only releases. */
  readonly combo?: ComboHook;
  /** Initial Face_Filter (M5.1). Defaults to Off. */
  readonly faceFilter?: FaceFilterId;
}

export interface BrowserSession {
  readonly session: PlaygroundSession;
  /** The session's Render_Engine; its `canvas` is the Composite_Canvas. Owned by the session. */
  readonly render: RenderEngine;
}

/** Creates a fresh, unconnected set of engines and the session that owns them. */
export function createBrowserPlaygroundSession(options: BrowserSessionOptions): BrowserSession {
  // One media query and one `change` listener per session (M1 Requirement 14.6);
  // the session adds the listener on connect and removes it on dispose.
  const reducedMotion = createReducedMotionSource(matchReducedMotion(window));
  const camera = createCameraController();
  const tracking = createTrackingEngine();
  const render = createRenderEngine();
  // Only the Active_Effect's visuals are registered; a switch disposes the
  // previous Effect's GPU objects (M1 Requirement 15.2).
  const visuals = createEffectVisualSwitcher(
    render,
    {
      none: [],
      ghost: [createGhostVisual],
      spell: [createFireballVisual, createShieldVisual],
      gesture: [createGhostVisual, createFireballVisual],
    },
    options.onVisualsError,
  );
  // Face_Filter visuals (M5.1): isolated, so a failing filter reports through the
  // orchestrator's filter error, never through `onVisualsError` or the render error state.
  const filterVisuals = createEffectVisualSwitcher<FaceFilterId>(
    render,
    { off: [], sunglasses: [() => createSunglassesVisual()] },
    (cause) => orchestrator.reportFaceFilterError(cause),
    { isolate: true },
  );
  const orchestrator = createPlaygroundOrchestrator({
    tracking,
    render,
    frames: {
      request: (callback) => window.requestAnimationFrame(callback),
      cancel: (handle) => window.cancelAnimationFrame(handle),
    },
    now: () => performance.now(),
    isPageHidden: () => document.hidden,
    reducedMotion: () => reducedMotion.current,
    activeEffect: options.activeEffect,
    visuals,
    trackingEnabled: options.trackingEnabled,
    combo: options.combo,
    faceFilter: options.faceFilter,
    filterVisuals,
  });
  // Long Tasks for the Diagnostics_Collector (M4.3 R1.2); disconnected when the orchestrator is disposed.
  const stopLongTasks = observeLongTasks(
    orchestrator,
    globalThis.PerformanceObserver as unknown as LongTaskObserverConstructor | undefined,
  );
  const unsubscribeLongTasks = orchestrator.subscribe((snapshot) => {
    if (snapshot.phase !== 'disposed') return;
    stopLongTasks();
    unsubscribeLongTasks();
  });
  // Dev-only benchmark tools (M4.3 design "Benchmark_Runner"). Guarded on the
  // build mode, not only `DEV`: a `NODE_ENV=development` in the root `.env`
  // makes `DEV` true in `vite build`, while `MODE` stays "production", so
  // Vite drops this branch and its chunk. Unit tests (mode "test") never load it.
  if (import.meta.env.DEV && import.meta.env.MODE === 'development') {
    void import('../../dev/benchmark/install').then(
      (tools) => tools.installBenchmark({ orchestrator, render }),
      (cause: unknown) => console.error('Benchmark tools failed to load', cause),
    );
  }
  const session = createPlaygroundSession({
    engines: { camera, tracking, render, visuals, orchestrator },
    view: options.view,
    document,
    getVideo: options.getVideo,
    getCanvas: options.getCanvas,
    reducedMotion,
    onTeardownError: (step, cause) => console.error(`${options.label} teardown step "${step}" failed`, cause),
  });
  return { session, render };
}
