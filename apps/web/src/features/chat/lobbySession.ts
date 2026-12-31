/**
 * Builds everything one Lobby_Chat_View instance runs on: the M1 Playground
 * session (camera, tracking, Render_Engine, orchestrator) and the chat
 * controller with the real signaling client, signal router, peer sessions and
 * an Outgoing_Media_Boundary on the session's Render_Engine (R10.2, R13.1,
 * R14.3; design "M1 integration points").
 *
 * Ownership and disposal order: the view disposes the controller first (peer,
 * socket, outgoing tracks, Render_Engine subscription), then the Playground
 * session (camera, tracking, GPU objects). The controller never disposes the
 * Render_Engine.
 *
 * Framework-independent: no Svelte. The view injects a different factory in
 * tests.
 */
import type { FaceFilterId } from '../playground/faceFilters';
import { createChatController, type ChatController } from '../../engines/rtc/chatController';
import {
  browserFamily,
  createRtcDiagnostics,
  parseRtcDebugFlags,
  type RtcDiagnostics,
} from '../../engines/rtc/diagnostics';
import { createMediaBoundary } from '../../engines/rtc/mediaBoundary';
import { createBrowserPlaygroundSession } from '../playground/browserSession';
import type { ActiveEffectId } from '../playground/effects';
import type { ComboHook } from '../playground/orchestrator';
import type { PlaygroundSession, PlaygroundSessionView } from '../playground/playgroundSession';
import { browserStorage, readPrivacyPreference, writePrivacyPreference } from './privacyPreference';

/** The Playground session operations the Lobby_Chat_View uses. */
export type LobbyPlayground = Pick<
  PlaygroundSession,
  | 'connect'
  | 'startCamera'
  | 'stopCamera'
  | 'selectEffect'
  | 'setTrackingEnabled'
  | 'selectFaceFilter'
  | 'retryFaceFilter'
  | 'resetCombo'
  | 'dispatchFallback'
  | 'retryTracking'
  | 'retryRender'
  | 'dismissPausedNotice'
  | 'dismissStrugglingNotice'
  | 'selectQuality'
  | 'attachVideo'
  | 'getSnapshot'
  | 'dispose'
>;

export interface LobbySessionOptions {
  readonly activeEffect: ActiveEffectId;
  /** Initial Gesture_Tracking_Setting (M3.2 Requirement 7); defaults to on. */
  readonly trackingEnabled?: boolean;
  /** Initial Face_Filter (M5.1); the Home_View keeps the selection for the page session. */
  readonly faceFilter?: FaceFilterId;
  readonly view: PlaygroundSessionView;
  readonly getVideo: () => HTMLVideoElement | null;
  readonly getCanvas: () => HTMLCanvasElement | null;
  readonly onVisualsError: () => void;
  /** The chat machine asks for the Login_View (session revoked or expired, R3.11). */
  readonly onSignedOut: () => void;
}

/** The controller operations the chat controls call. */
export type ChatControlTarget = Pick<
  ChatController,
  'start' | 'next' | 'stop' | 'reconnect' | 'setMuted' | 'setCameraOff' | 'retryMic' | 'report' | 'block' | 'setPrivacy'
>;

export interface LobbySession {
  readonly playground: LobbyPlayground;
  readonly controller: ChatController;
  /** Present only when the page was loaded with `?rtcDebug=1`. */
  readonly diagnostics?: RtcDiagnostics;
}

export type LobbySessionFactory = (options: LobbySessionOptions) => LobbySession;

/** Home_View mode (M2.5): local preview only, or matchmaking and chat for an Eligible_Tester. */
export type HomeMode = 'guest' | 'tester';

export type GuestPlaygroundOptions = Omit<LobbySessionOptions, 'onSignedOut'>;

/** Guest_Mode builds only a Playground session: no chat controller, socket, peer or microphone (M2.5 R2.2). */
export type GuestPlaygroundFactory = (options: GuestPlaygroundOptions) => LobbyPlayground;

/** Guest_Mode passes no combo hook: every Combo_Release is local-only, with no network traffic (M3.2 R3.5). */
export const createGuestPlayground: GuestPlaygroundFactory = (options) =>
  createBrowserPlaygroundSession({
    activeEffect: options.activeEffect,
    trackingEnabled: options.trackingEnabled,
    faceFilter: options.faceFilter,
    view: options.view,
    getVideo: options.getVideo,
    getCanvas: options.getCanvas,
    onVisualsError: options.onVisualsError,
    label: 'Home',
  }).session;

export const createLobbySession: LobbySessionFactory = (options) => {
  // The controller needs the session's Render_Engine, so it is built second.
  // It is assigned before the camera can start, so no frame runs without it;
  // until then the hook reports a local-only release.
  let controller: ChatController | null = null;
  const combo: ComboHook = {
    // Sends through the M3.1 path; false means nothing was sent (M3.2 R3.1, R3.4).
    release: () => controller?.throwFireball() ?? false,
    // A playing Outgoing_Throw blocks a new summon (M3.2 R5.5).
    blocked: () => controller !== null && controller.snapshot.interaction.outgoing !== null,
  };
  const { session, render } = createBrowserPlaygroundSession({
    activeEffect: options.activeEffect,
    trackingEnabled: options.trackingEnabled,
    faceFilter: options.faceFilter,
    combo,
    view: options.view,
    getVideo: options.getVideo,
    getCanvas: options.getCanvas,
    onVisualsError: options.onVisualsError,
    label: 'Lobby',
  });
  const storage = browserStorage();
  const privacyMode = readPrivacyPreference(storage);
  // Only the exact `?rtcDebug=1` of this page load enables diagnostics (R2.1, R3.1).
  const flags = parseRtcDebugFlags(globalThis.location?.search ?? '');
  const diagnostics = flags.enabled
    ? createRtcDiagnostics({
        header: {
          commit: buildCommit(),
          browser: browserFamily(globalThis.navigator?.userAgent ?? ''),
          privacyMode,
          disableDataChannel: flags.disableDataChannel,
        },
      })
    : undefined;
  controller = createChatController({
    media: createMediaBoundary({ render }),
    privacyMode,
    persistPrivacy: (privacyMode) => writePrivacyPreference(storage, privacyMode),
    navigate: () => options.onSignedOut(),
    // Effect type only; never message content, SDP, ICE or media (R15.2).
    onEffectError: (effect) => console.error(`Chat effect "${effect}" failed`),
    ...(diagnostics !== undefined ? { diagnostics, disableDataChannel: flags.disableDataChannel } : {}),
  });
  return diagnostics !== undefined ? { playground: session, controller, diagnostics } : { playground: session, controller };
};

/** Short build commit injected by Vite, or `'unknown'`. */
function buildCommit(): string {
  return typeof __JOSSCHAT_COMMIT__ === 'string' ? __JOSSCHAT_COMMIT__ : 'unknown';
}
