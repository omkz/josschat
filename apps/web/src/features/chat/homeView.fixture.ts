/**
 * Test double for the Home_View render tests: a labelled mock controller
 * and a no-op Playground session. Used only by `*.render.test.ts`; never
 * imported by app code.
 */
import { vi } from 'vitest';
import { IDLE_INTERACTION, NO_IMPACT_KEYS, type ChatController, type ChatUiState } from '../../engines/rtc/chatController';
import { IDLE_TEXT_CHAT } from '../../engines/rtc/textChat';
import type { ChatControls } from '../../engines/rtc/chatMachine';
import type { RtcDiagnostics } from '../../engines/rtc/diagnostics';
import type { OrchestratorSnapshot } from '../playground/orchestrator';
import type { LobbyPlayground, LobbySession, LobbySessionFactory, LobbySessionOptions } from './lobbySession';

export const NO_CONTROLS: ChatControls = Object.freeze({
  start: false,
  next: false,
  stop: false,
  mute: false,
  camera: false,
  report: false,
  block: false,
  privacy: false,
  reconnect: false,
});

export function uiState(overrides: Partial<ChatUiState> = {}): ChatUiState {
  return {
    kind: 'idle',
    label: 'Ready',
    controls: NO_CONTROLS,
    notice: null,
    privacyMode: false,
    relayAvailable: null,
    searchElapsedMs: 0,
    inMatch: false,
    moderationPending: null,
    media: { active: false, mic: 'off', micError: null, muted: false, cameraOff: false, videoSource: 'none', matchId: null },
    announcement: null,
    interaction: IDLE_INTERACTION,
    textChat: IDLE_TEXT_CHAT,
    impactKeys: NO_IMPACT_KEYS,
    ...overrides,
  };
}

/** Mock chat controller (MOCK: no socket, peer or media). `publish` pushes a UI state. */
export interface MockLobby {
  readonly factory: LobbySessionFactory;
  readonly controller: ChatController & { publish(state: ChatUiState): void };
  readonly playground: LobbyPlayground;
  /** The view callbacks passed to the factory (camera and loop state), once the view mounted. */
  view(): LobbySessionOptions['view'];
}

/** `loop` overrides the Playground snapshot the view reads on mount (default: None, idle). */
export function mockLobby(
  initial: ChatUiState = uiState(),
  loopOverrides: Partial<OrchestratorSnapshot> = {},
  /** A real recorder, as `createLobbySession` exposes it for `?rtcDebug=1`. */
  diagnostics?: RtcDiagnostics,
): MockLobby {
  let snapshot = initial;
  const listeners = new Set<(state: ChatUiState) => void>();
  const controller = {
    get snapshot() {
      return snapshot;
    },
    remoteStream: null,
    subscribe: vi.fn((listener: (state: ChatUiState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    onRemoteStream: vi.fn(() => () => {}),
    connect: vi.fn(),
    start: vi.fn(),
    next: vi.fn(),
    stop: vi.fn(),
    setPrivacy: vi.fn(),
    reconnect: vi.fn(),
    report: vi.fn(async () => {}),
    block: vi.fn(async () => {}),
    setMuted: vi.fn(() => ({ applied: true, elapsedMs: 0 })),
    setCameraOff: vi.fn(async () => ({ applied: true, elapsedMs: 0 })),
    retryMic: vi.fn(async () => {}),
    throwFireball: vi.fn(() => false),
    sendChatMessage: vi.fn(() => 'sent' as const),
    throwFireballLocal: vi.fn(() => false),
    cancelFlights: vi.fn(),
    dispose: vi.fn(),
    publish(state: ChatUiState) {
      snapshot = state;
      for (const listener of listeners) listener(state);
    },
  };
  const loop = {
    phase: 'idle',
    activeEffect: 'none',
    compositeMayBeFrozen: false,
    pausedNotice: false,
    error: null,
    fallback: [],
    ...loopOverrides,
  };
  const playground: LobbyPlayground = {
    connect: vi.fn(),
    startCamera: vi.fn(),
    stopCamera: vi.fn(),
    selectEffect: vi.fn(),
    setTrackingEnabled: vi.fn(),
    selectFaceFilter: vi.fn(),
    retryFaceFilter: vi.fn(() => true),
    resetCombo: vi.fn(),
    dispatchFallback: vi.fn(),
    retryTracking: vi.fn(),
    retryRender: vi.fn(),
    dismissPausedNotice: vi.fn(),
    dismissStrugglingNotice: vi.fn(),
    selectQuality: vi.fn(),
    attachVideo: vi.fn(),
    getSnapshot: () => loop as unknown as OrchestratorSnapshot,
    dispose: vi.fn(),
  } as unknown as LobbyPlayground;
  const session: LobbySession = diagnostics !== undefined ? { playground, controller, diagnostics } : { playground, controller };
  let options: LobbySessionOptions | null = null;
  return {
    factory: (next) => {
      options = next;
      return session;
    },
    controller,
    playground,
    view: () => {
      if (options === null) throw new Error('view not mounted');
      return options.view;
    },
  };
}
