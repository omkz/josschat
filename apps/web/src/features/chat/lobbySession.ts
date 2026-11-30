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
import { createChatController, type ChatController } from '../../engines/rtc/chatController';
import { createMediaBoundary } from '../../engines/rtc/mediaBoundary';
import { createBrowserPlaygroundSession } from '../playground/browserSession';
import type { ActiveEffectId } from '../playground/effects';
import type { PlaygroundSession, PlaygroundSessionView } from '../playground/playgroundSession';
import { browserStorage, readPrivacyPreference, writePrivacyPreference } from './privacyPreference';

/** The Playground session operations the Lobby_Chat_View uses. */
export type LobbyPlayground = Pick<
  PlaygroundSession,
  | 'connect'
  | 'startCamera'
  | 'stopCamera'
  | 'selectEffect'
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
}

export type LobbySessionFactory = (options: LobbySessionOptions) => LobbySession;

/** Home_View mode (M2.5): local preview only, or matchmaking and chat for an Eligible_Tester. */
export type HomeMode = 'guest' | 'tester';

export type GuestPlaygroundOptions = Omit<LobbySessionOptions, 'onSignedOut'>;

/** Guest_Mode builds only a Playground session: no chat controller, socket, peer or microphone (M2.5 R2.2). */
export type GuestPlaygroundFactory = (options: GuestPlaygroundOptions) => LobbyPlayground;

export const createGuestPlayground: GuestPlaygroundFactory = (options) =>
  createBrowserPlaygroundSession({
    activeEffect: options.activeEffect,
    view: options.view,
    getVideo: options.getVideo,
    getCanvas: options.getCanvas,
    onVisualsError: options.onVisualsError,
    label: 'Home',
  }).session;

export const createLobbySession: LobbySessionFactory = (options) => {
  const { session, render } = createBrowserPlaygroundSession({
    activeEffect: options.activeEffect,
    view: options.view,
    getVideo: options.getVideo,
    getCanvas: options.getCanvas,
    onVisualsError: options.onVisualsError,
    label: 'Lobby',
  });
  const storage = browserStorage();
  const controller = createChatController({
    media: createMediaBoundary({ render }),
    privacyMode: readPrivacyPreference(storage),
    persistPrivacy: (privacyMode) => writePrivacyPreference(storage, privacyMode),
    navigate: () => options.onSignedOut(),
    // Effect type only; never message content, SDP, ICE or media (R15.2).
    onEffectError: (effect) => console.error(`Chat effect "${effect}" failed`),
  });
  return { playground: session, controller };
};
