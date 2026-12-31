// @vitest-environment jsdom
/**
 * Home_View Control_Bar and Secondary_Panel states (M2.5 R5, R7; M2 R13.3, R9.8, R12.3) with a mock controller,
 * Guest_Mode isolation (M2.5 R1.8, R2), the Gesture_Mode default and Gesture_Tracking_Setting
 * (M3.2 R1.1, R1.6, R6.2, R7.1, R7.5, R8.1).
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthClient, Me } from '../auth/authClient';
import type { OrchestratorSnapshot } from '../playground/orchestrator';
import Home from './Home.svelte';
import { mockLobby, NO_CONTROLS, uiState } from './homeView.fixture';
import { createRtcDiagnostics } from '../../engines/rtc/diagnostics';
import { CLIPBOARD_UNAVAILABLE_STATUS, COPIED_STATUS } from './RtcDiagnosticsPanel.svelte';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const me: Me = { user: { id: 'u1', email: 'tester@example.com', role: 'user' }, attestation: { current: true, termsVersion: 1 } };

function findButton(name: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
}

function buttonNamed(name: string): HTMLButtonElement {
  const found = findButton(name);
  if (!found) throw new Error(`missing button "${name}"`);
  return found;
}

function openSettings(): void {
  buttonNamed('Settings').click();
  flushSync();
}

function setup(loop: Partial<OrchestratorSnapshot> = {}) {
  const lobby = mockLobby(uiState({ controls: { ...NO_CONTROLS, start: true, privacy: true } }), loop);
  const auth = { getMe: vi.fn(), confirmAttestation: vi.fn(), signOut: vi.fn(async () => ({ kind: 'ok' as const })) };
  const navigate = vi.fn();
  const createLobby = vi.fn(lobby.factory);
  mounted = mount(Home, { target: document.body, props: { mode: 'tester', me, auth, createLobby, navigate } });
  flushSync();
  return { lobby, auth, navigate, createLobby };
}

/** Guest_Mode with a spy lobby factory and a no-op Playground session (MOCK: no camera or GPU). */
function setupGuest(
  props: { notice?: 'session-unavailable'; getMe?: () => Promise<unknown>; loop?: Partial<OrchestratorSnapshot> } = {},
) {
  const lobby = mockLobby(uiState(), props.loop);
  const getUserMedia = vi.fn();
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  const createLobby = vi.fn(lobby.factory);
  const createPlayground = vi.fn(() => lobby.playground);
  const auth = {
    getMe: vi.fn(props.getMe ?? (async () => ({ kind: 'unauthenticated' }))),
    confirmAttestation: vi.fn(),
    signOut: vi.fn(),
  } as unknown as Pick<AuthClient, 'getMe' | 'confirmAttestation' | 'signOut'>;
  const navigate = vi.fn();
  mounted = mount(Home, {
    target: document.body,
    props: { mode: 'guest', notice: props.notice, auth, createLobby, createPlayground, navigate },
  });
  flushSync();
  return { lobby, createLobby, createPlayground, getUserMedia, navigate, auth };
}

describe('Home_View controls', () => {
  it('connects on mount and disables controls per the controller snapshot', () => {
    const { lobby } = setup();
    expect(lobby.controller.connect).toHaveBeenCalledOnce();
    expect(lobby.playground.connect).toHaveBeenCalledOnce();
    expect(document.querySelector('[data-testid="chat-state"]')?.textContent).toBe('Ready');
    // One Primary_Action: "Start" outside a Match.
    expect(buttonNamed('Start').getAttribute('aria-disabled')).toBe('false');
    expect(findButton('Next')).toBeUndefined();
    expect(buttonNamed('Stop').getAttribute('aria-disabled')).toBe('true');
    expect(buttonNamed('Mute microphone').getAttribute('aria-pressed')).toBe('false');
    expect(document.body.textContent).not.toContain('Reconnect here');

    // Privacy_Mode lives in the Secondary_Panel, closed by default.
    expect(findButton('Privacy mode: off')).toBeUndefined();
    expect(buttonNamed('Settings').getAttribute('aria-expanded')).toBe('false');
    openSettings();
    expect(buttonNamed('Settings').getAttribute('aria-expanded')).toBe('true');
    expect(buttonNamed('Privacy mode: off').getAttribute('aria-disabled')).toBe('false');

    // Disabled controls ignore activation.
    buttonNamed('Stop').click();
    expect(lobby.controller.stop).not.toHaveBeenCalled();
    buttonNamed('Start').click();
    expect(lobby.playground.startCamera).toHaveBeenCalledOnce();
    expect(lobby.controller.start).toHaveBeenCalledOnce();
  });

  it('follows a connected state, offers report reasons with labels and shows reconnect when replaced', () => {
    const { lobby } = setup();
    lobby.controller.publish(
      uiState({
        kind: 'connected',
        label: 'Connected',
        inMatch: true,
        controls: { ...NO_CONTROLS, next: true, stop: true, mute: true, camera: true, report: true, block: true },
      }),
    );
    flushSync();
    // The Primary_Action reads "Next" during a Match.
    expect(findButton('Start')).toBeUndefined();
    expect(buttonNamed('Next').getAttribute('aria-disabled')).toBe('false');
    buttonNamed('Next').click();
    expect(lobby.controller.next).toHaveBeenCalledOnce();
    openSettings();
    expect(buttonNamed('Privacy mode: off').getAttribute('aria-disabled')).toBe('true');

    buttonNamed('Report partner').click();
    flushSync();
    expect(document.body.textContent).toContain('Harassment or bullying');
    const harassment = document.querySelector<HTMLInputElement>('input[value="harassment"]');
    harassment?.click();
    flushSync();
    buttonNamed('Send report').click();
    expect(lobby.controller.report).toHaveBeenCalledWith('harassment');

    lobby.controller.publish(uiState({ kind: 'replaced', label: 'Open in another tab', controls: { ...NO_CONTROLS, reconnect: true } }));
    flushSync();
    buttonNamed('Reconnect here').click();
    expect(lobby.controller.reconnect).toHaveBeenCalledOnce();
  });

  it('disposes the controller before the session on sign-out and opens the Login_View', async () => {
    const { lobby, auth, navigate } = setup();
    openSettings();
    buttonNamed('Sign out').click();
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('/login'));
    expect(auth.signOut).toHaveBeenCalledOnce();
    expect(lobby.controller.dispose).toHaveBeenCalledOnce();
    expect(lobby.playground.dispose).toHaveBeenCalledOnce();
    const controllerOrder = vi.mocked(lobby.controller.dispose).mock.invocationCallOrder[0]!;
    const sessionOrder = vi.mocked(lobby.playground.dispose).mock.invocationCallOrder[0]!;
    expect(controllerOrder).toBeLessThan(sessionOrder);
  });
});

describe('Home_View Guest_Mode', () => {
  it('builds only the Playground session, never the chat controller or a microphone request', () => {
    const { lobby, createLobby, createPlayground, getUserMedia, navigate } = setupGuest();
    expect(createLobby).not.toHaveBeenCalled();
    expect(createPlayground).toHaveBeenCalledOnce();
    expect(lobby.playground.connect).toHaveBeenCalledOnce();
    expect(document.querySelector('.home')?.getAttribute('data-mode')).toBe('guest');
    expect(document.querySelector('[data-testid="remote-video"]')?.textContent).toContain('Sign in to meet people');

    // Stop, Report and Block are unavailable; the camera control starts the local preview.
    for (const name of ['Stop', 'Report', 'Block']) {
      const control = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(name));
      expect(control?.getAttribute('aria-disabled')).toBe('true');
    }
    buttonNamed('Turn camera on').click();
    expect(lobby.playground.startCamera).toHaveBeenCalledOnce();

    // Tester-only sections are absent from the Secondary_Panel.
    openSettings();
    expect(findButton('Privacy mode: off')).toBeUndefined();
    expect(findButton('Sign out')).toBeUndefined();

    // Start stops the camera and opens the Login_View.
    buttonNamed('Start').click();
    expect(lobby.playground.stopCamera).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith('/login');
    expect(createLobby).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalledWith(expect.objectContaining({ audio: expect.anything() }));
  });

  it('shows the sign-in status notice and re-reads the session on Retry', async () => {
    const { createLobby, auth } = setupGuest({
      notice: 'session-unavailable',
      getMe: async () => ({ kind: 'ok', me }),
    });
    expect(document.querySelector('[data-testid="session-notice"]')?.textContent).toContain('Sign-in status unavailable');
    buttonNamed('Retry').click();
    await vi.waitFor(() => expect(createLobby).toHaveBeenCalledOnce());
    expect(auth.getMe).toHaveBeenCalledOnce();
    expect(document.querySelector('.home')?.getAttribute('data-mode')).toBe('tester');
    expect(document.querySelector('[data-testid="session-notice"]')).toBeNull();
  });
});

describe('Home_Effect Gesture_Mode default', () => {
  // The mock snapshot mirrors what the real session reports for the requested effect.
  const GESTURE_LOOP = { activeEffect: 'gesture' } as const;
  function expectGestureSelected(): void {
    openSettings();
    // The Effects picker is gone from Home: no radios, and no gesture or combo instructions (M3.2 R1.6).
    // No effect picker; the Face_Filter picker (M5.1) is a separate radio group.
    expect(document.querySelector('input[type="radio"][name="active-effect"]')).toBeNull();
    expect(document.querySelector('#gesture-hint-heading')).toBeNull();
  }

  it('starts in Gesture_Mode in Tester_Mode without selecting another effect', () => {
    const { lobby, createLobby } = setup(GESTURE_LOOP);
    expect(createLobby).toHaveBeenCalledWith(expect.objectContaining({ activeEffect: 'gesture' }));
    expectGestureSelected();
    expect(lobby.playground.selectEffect).not.toHaveBeenCalled();
    expect(lobby.playground.retryTracking).not.toHaveBeenCalled();
  });
  it('starts in Gesture_Mode in Guest_Mode without selecting another effect', () => {
    const { lobby, createPlayground } = setupGuest({ loop: GESTURE_LOOP });
    expect(createPlayground).toHaveBeenCalledWith(expect.objectContaining({ activeEffect: 'gesture' }));
    expectGestureSelected();
    expect(lobby.playground.selectEffect).not.toHaveBeenCalled();
    expect(lobby.playground.retryTracking).not.toHaveBeenCalled();
  });
});
describe('Settings panel sections', () => {
  function expectNoTestingSections(): void {
    const panel = document.querySelector('#home-settings');
    expect(panel).not.toBeNull();
    const headings = [...(panel?.querySelectorAll('h2, h3') ?? [])].map((h) => h.textContent?.trim() ?? '');
    expect(headings.some((h) => /effects/i.test(h))).toBe(false);
    expect(headings.some((h) => /cross-screen/i.test(h))).toBe(false);
    expect(findButton('Throw Fireball')).toBeUndefined();
    expect(document.querySelector('[data-testid="throw-hint"]')).toBeNull();
    expect(panel?.querySelector('[data-testid="gesture-tracking-switch"]')).not.toBeNull();
  }

  it('has no Effects or Cross-screen section in Tester_Mode and keeps Gesture tracking', () => {
    setup();
    openSettings();
    expectNoTestingSections();
  });

  it('has no Effects or Cross-screen section in Guest_Mode and keeps Gesture tracking', () => {
    setupGuest();
    openSettings();
    expectNoTestingSections();
  });
});

describe('Gesture_Tracking_Setting', () => {
  function trackingSwitch(): HTMLButtonElement {
    const el = document.querySelector<HTMLButtonElement>('[data-testid="gesture-tracking-switch"]');
    if (!el) throw new Error('missing tracking switch');
    return el;
  }
  it('defaults on for a fine pointer and toggles through setTrackingEnabled', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query !== '(pointer: coarse)' }));
    const { lobby, createLobby } = setup();
    expect(createLobby).toHaveBeenCalledWith(expect.objectContaining({ trackingEnabled: true }));
    openSettings();
    const toggle = trackingSwitch();
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.textContent).toContain('Gesture tracking');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    toggle.click();
    flushSync();
    expect(lobby.playground.setTrackingEnabled).toHaveBeenLastCalledWith(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    toggle.click();
    flushSync();
    expect(lobby.playground.setTrackingEnabled).toHaveBeenLastCalledWith(true);
  });
  it('defaults off for a coarse pointer', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
    setup();
    openSettings();
    expect(trackingSwitch().getAttribute('aria-checked')).toBe('false');
  });
  it('shows "Gesture tracking unavailable" after a model load failure', () => {
    setup({ models: 'error', failedModels: ['hand'] });
    openSettings();
    expect(document.querySelector('[data-testid="tracking-unavailable"]')?.textContent?.trim()).toBe(
      'Gesture tracking unavailable',
    );
    expect(trackingSwitch().getAttribute('aria-describedby')).toBe('tracking-unavailable');
  });
  it('hides the unavailable text while tracking works', () => {
    setup({ models: 'ready' });
    openSettings();
    expect(document.querySelector('[data-testid="tracking-unavailable"]')).toBeNull();
  });
  it('resets the combo when the Match changes', () => {
    const { lobby } = setup();
    const before = vi.mocked(lobby.playground.resetCombo).mock.calls.length;
    lobby.controller.publish(
      uiState({ kind: 'connected', inMatch: true, media: { ...uiState().media, matchId: 'm-1' } }),
    );
    flushSync();
    expect(vi.mocked(lobby.playground.resetCombo).mock.calls.length).toBeGreaterThan(before);
  });
  it('does not reset the combo on a publish that keeps the Match and kind', () => {
    const { lobby } = setup();
    const connected = uiState({ kind: 'connected', inMatch: true, media: { ...uiState().media, matchId: 'm-1' } });
    lobby.controller.publish(connected);
    flushSync();
    const before = vi.mocked(lobby.playground.resetCombo).mock.calls.length;
    lobby.controller.publish({ ...connected, label: 'Connected again', searchElapsedMs: 5_000 });
    flushSync();
    expect(vi.mocked(lobby.playground.resetCombo).mock.calls.length).toBe(before);
  });
});

describe('RTC diagnostics panel', () => {
  const header = { commit: 'abc1234', browser: 'Chrome Desktop 13x', privacyMode: false, disableDataChannel: true };

  /** Tester_Mode with a real recorder, as `createLobbySession` builds it for `?rtcDebug=1`. */
  function setupWithDiagnostics() {
    let clock = 0;
    const diagnostics = createRtcDiagnostics({ now: () => clock, header });
    const lobby = mockLobby(uiState(), {}, diagnostics);
    const auth = { getMe: vi.fn(), confirmAttestation: vi.fn(), signOut: vi.fn(async () => ({ kind: 'ok' as const })) };
    mounted = mount(Home, {
      target: document.body,
      props: { mode: 'tester', me, auth, createLobby: lobby.factory, navigate: vi.fn() },
    });
    flushSync();
    clock = 42;
    diagnostics.record({ kind: 'peer-created', role: 'offerer', gen: 1, matchRef: 'a1b2c3' });
    diagnostics.record({ kind: 'failure', reason: 'connect-timeout' });
    flushSync();
    return { diagnostics };
  }

  function panel(): HTMLDetailsElement | null {
    return document.querySelector<HTMLDetailsElement>('details[data-testid="rtc-diagnostics"]');
  }

  function openPanel(): HTMLDetailsElement {
    const details = panel();
    if (!details) throw new Error('missing diagnostics panel');
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    flushSync();
    return details;
  }

  function stubClipboard(clipboard: unknown): void {
    Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  }

  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('is absent without diagnostics', () => {
    setup();
    expect(panel()).toBeNull();
    expect(document.body.textContent).not.toContain('RTC diagnostics');
  });

  it('is collapsed by default, has an accessible name and counts events at event rate', () => {
    const { diagnostics } = setupWithDiagnostics();
    const details = panel();
    expect(details?.open).toBe(false);
    expect(details?.getAttribute('aria-label')).toBe('RTC diagnostics');
    expect(details?.querySelector('summary')?.textContent).toContain('(2)');
    expect(findButton('Copy Diagnostics')).toBeUndefined();

    diagnostics.record({ kind: 'chat-state', value: 'connecting' });
    flushSync();
    expect(details?.querySelector('summary')?.textContent).toContain('(3)');

    openPanel();
    expect(document.querySelector('[data-testid="rtc-last-failure"]')?.textContent).toBe('connect-timeout');
    expect(document.querySelector('[data-testid="rtc-selected-pair"]')?.textContent).toBe('not read');
    expect(details?.querySelectorAll('.events li')).toHaveLength(3);
  });

  it('copies the diagnostics text to the clipboard', async () => {
    const { diagnostics } = setupWithDiagnostics();
    const writeText = vi.fn(async () => {});
    stubClipboard({ writeText });
    openPanel();
    buttonNamed('Copy Diagnostics').click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="rtc-copy-status"]')?.textContent).toBe(COPIED_STATUS),
    );
    expect(writeText).toHaveBeenCalledExactlyOnceWith(diagnostics.toText());
    expect(document.querySelector('[data-testid="rtc-diagnostics-text"]')).toBeNull();
  });

  it.each([
    ['missing', undefined],
    ['rejecting', { writeText: vi.fn(async () => Promise.reject(new Error('NotAllowedError'))) }],
  ])('shows a focused, selected readonly textarea when the clipboard is %s', async (_label, clipboard) => {
    const { diagnostics } = setupWithDiagnostics();
    stubClipboard(clipboard);
    openPanel();
    buttonNamed('Copy Diagnostics').click();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="rtc-copy-status"]')?.textContent).toBe(CLIPBOARD_UNAVAILABLE_STATUS),
    );
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="rtc-diagnostics-text"]');
    expect(textarea?.readOnly).toBe(true);
    expect(textarea?.value).toBe(diagnostics.toText());
    expect(document.activeElement).toBe(textarea);
    expect(textarea?.selectionStart).toBe(0);
    expect(textarea?.selectionEnd).toBe(textarea?.value.length);
  });
});


describe("Home Face_Filter picker (M5.1 Decision 4)", () => {
  it("offers Off and Sunglasses in Settings and sends the selection to the session", () => {
    const { lobby } = setup({ faceFilter: "off", faceFilterError: false });
    openSettings();
    const radios = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"][name="face-filter"]')];
    expect(radios.map((r) => r.value)).toEqual(["off", "sunglasses"]);
    expect(radios[0]!.checked).toBe(true);
    radios[1]!.click();
    flushSync();
    expect(lobby.playground.selectFaceFilter).toHaveBeenCalledWith("sunglasses");
  });

  it("is offered to guests too, and passes the page-session selection to a new session", () => {
    const { createLobby } = setup({ faceFilter: "off", faceFilterError: false });
    expect(createLobby.mock.calls[0]?.[0]).toMatchObject({ faceFilter: "off" });
    unmount(mounted!);
    mounted = null;
    setupGuest({ loop: { faceFilter: "sunglasses", faceFilterError: false } });
    openSettings();
    const checked = document.querySelector<HTMLInputElement>('input[name="face-filter"]:checked');
    expect(checked?.value).toBe("sunglasses");
  });

  it("shows the filter error with a retry that keeps the same filter", () => {
    const { lobby } = setup({ phase: "running", faceFilter: "sunglasses", faceFilterError: true, models: "ready", failedModels: [] });
    openSettings();
    expect(document.querySelector('[data-testid="face-filter-status"]')?.textContent).toContain("could not be shown");
    buttonNamed("Retry face filter").click();
    expect(lobby.playground.retryFaceFilter).toHaveBeenCalledTimes(1);
    expect(lobby.playground.selectFaceFilter).not.toHaveBeenCalled();
  });
});

describe("Home text chat panel (M6.1)", () => {
  it("is shown beside the video in Tester_Mode and sends through the controller", () => {
    const { lobby } = setup();
    expect(document.querySelector('[data-testid="text-chat"]')).not.toBeNull();
    lobby.controller.publish(uiState({ kind: "connected", inMatch: true, textChat: { status: "open", matchId: "match-aaaaaaaaaaaaaaaa", messages: [] } }));
    flushSync();
    const input = document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
    expect(input.disabled).toBe(false);
    input.value = "hi";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(lobby.controller.sendChatMessage).toHaveBeenCalledWith("hi");
  });

  it("is not shown to guests", () => {
    setupGuest();
    expect(document.querySelector('[data-testid="text-chat"]')).toBeNull();
  });
});
