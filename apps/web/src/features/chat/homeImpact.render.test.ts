// @vitest-environment jsdom
import * as audioEngine from '../../engines/audio/fireballAudio';
/**
 * Home_View Fireball Impact wiring (M7.1 Requirements 1.1, 1.4, 1.5, 4.1) with a mock
 * controller: landed keys mount one Impact per panel, once per key.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImpactKeys } from '../../engines/rtc/chatController';
import { IMPACT_TOTAL_MS } from '../../engines/render/impactFire';
import type { Me } from '../auth/authClient';
import type { OrchestratorSnapshot } from '../playground/orchestrator';
import Home from './Home.svelte';
import { mockLobby, uiState } from './homeView.fixture';

let mounted: ReturnType<typeof mount> | null = null;
const me: Me = { user: { id: 'u1', email: 'tester@example.com', role: 'user' }, attestation: { current: true, termsVersion: 1 } };

beforeEach(() => {
  vi.useFakeTimers();
  // jsdom has no 2D context; the Impact then uses its CSS look.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => null);
});

afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(initialKeys: ImpactKeys = { outgoing: null, incoming: null }) {
  const lobby = mockLobby(uiState({ kind: 'connected', inMatch: true, impactKeys: initialKeys }));
  const auth = { getMe: vi.fn(), confirmAttestation: vi.fn(), signOut: vi.fn(async () => ({ kind: 'ok' as const })) };
  mounted = mount(Home, { target: document.body, props: { mode: 'tester', me, auth, createLobby: lobby.factory, navigate: vi.fn() } });
  flushSync();
  // A live camera, so the Impacts are not cancelled by the camera-stop safeguard.
  lobby.view().onCamera('active', null);
  flushSync();
  const publishKeys = (keys: ImpactKeys, extra: Parameters<typeof uiState>[0] = {}) => {
    lobby.controller.publish(uiState({ kind: 'connected', inMatch: true, impactKeys: keys, ...extra }));
    flushSync();
  };
  return { lobby, publishKeys };
}

const localCell = () => document.querySelector('section[aria-label="Your camera preview"]');
const impacts = () => [...document.querySelectorAll('[data-testid="fireball-impact"]')];
const remoteImpacts = () => impacts().filter((el) => !localCell()?.contains(el));
const localImpacts = () => impacts().filter((el) => localCell()?.contains(el));

describe('Home_View Fireball Impact', () => {
  it('shows outgoing landings on the remote panel and incoming ones on the local panel, both at once', () => {
    const { publishKeys } = setup();
    expect(impacts()).toHaveLength(0);
    publishKeys({ outgoing: 'm_a:1', incoming: null });
    expect(remoteImpacts()).toHaveLength(1);
    expect(localImpacts()).toHaveLength(0);
    publishKeys({ outgoing: 'm_a:1', incoming: 'm_a:2' });
    expect(remoteImpacts()).toHaveLength(1);
    expect(localImpacts()).toHaveLength(1);
  });

  it('ends after 2.5 s on its own timer', () => {
    const { publishKeys } = setup();
    publishKeys({ outgoing: 'm_a:1', incoming: null });
    vi.advanceTimersByTime(IMPACT_TOTAL_MS - 1);
    flushSync();
    expect(remoteImpacts()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    flushSync();
    expect(remoteImpacts()).toHaveLength(0);
  });

  it('replaces the Impact on the same panel; the old timer never removes the new one', () => {
    const { publishKeys } = setup();
    publishKeys({ outgoing: 'm_a:1', incoming: null });
    const first = remoteImpacts()[0];
    vi.advanceTimersByTime(2000);
    publishKeys({ outgoing: 'm_a:3', incoming: null });
    expect(remoteImpacts()).toHaveLength(1);
    expect(remoteImpacts()[0]).not.toBe(first);
    // Past the first Impact's end: the replacement stays.
    vi.advanceTimersByTime(600);
    flushSync();
    expect(remoteImpacts()).toHaveLength(1);
    vi.advanceTimersByTime(IMPACT_TOTAL_MS - 600);
    flushSync();
    expect(remoteImpacts()).toHaveLength(0);
  });

  it('never replays on a snapshot republish or for the key present at mount', () => {
    const { publishKeys } = setup({ outgoing: 'm_a:1', incoming: 'm_a:2' });
    expect(impacts()).toHaveLength(0);
    publishKeys({ outgoing: 'm_a:1', incoming: 'm_a:2' }, { label: 'Connected again' });
    expect(impacts()).toHaveLength(0);
    publishKeys({ outgoing: 'm_a:4', incoming: 'm_a:2' });
    vi.advanceTimersByTime(IMPACT_TOTAL_MS);
    flushSync();
    expect(impacts()).toHaveLength(0);
    publishKeys({ outgoing: 'm_a:4', incoming: 'm_a:2' }, { searchElapsedMs: 5 });
    expect(impacts()).toHaveLength(0);
  });

  it('removes Impacts when the keys clear (Match end, Next) and fires the first landing of a new Match', () => {
    const { publishKeys } = setup();
    publishKeys({ outgoing: 'm_a:1', incoming: 'm_a:2' });
    expect(impacts()).toHaveLength(2);
    publishKeys({ outgoing: null, incoming: null }, { kind: 'idle', inMatch: false });
    expect(impacts()).toHaveLength(0);
    // The next Match restarts its flight ids; its key differs, so it fires.
    publishKeys({ outgoing: 'm_b:1', incoming: null });
    expect(remoteImpacts()).toHaveLength(1);
  });

  it('camera stop cancels pending flights and removes running Impacts', () => {
    const { lobby, publishKeys } = setup();
    publishKeys({ outgoing: 'm_a:1', incoming: 'm_a:2' });
    expect(impacts()).toHaveLength(2);
    const calls = vi.mocked(lobby.controller.cancelFlights).mock.calls.length;
    lobby.view().onCamera('idle', null);
    flushSync();
    expect(lobby.controller.cancelFlights).toHaveBeenCalledTimes(calls + 1);
    expect(impacts()).toHaveLength(0);
    // The same keys republished after the camera restarts do not replay.
    lobby.view().onCamera('active', null);
    publishKeys({ outgoing: 'm_a:1', incoming: 'm_a:2' });
    expect(impacts()).toHaveLength(0);
  });

  it('the Paused_State cancels pending flights and removes running Impacts', () => {
    const { lobby, publishKeys } = setup();
    publishKeys({ outgoing: 'm_a:1', incoming: null });
    const calls = vi.mocked(lobby.controller.cancelFlights).mock.calls.length;
    lobby.view().onLoop({ ...lobby.playground.getSnapshot(), phase: 'paused' } as OrchestratorSnapshot);
    flushSync();
    expect(lobby.controller.cancelFlights).toHaveBeenCalledTimes(calls + 1);
    expect(impacts()).toHaveLength(0);
  });

  it('a cancelled flight (no landed key) shows no Impact', () => {
    const { lobby, publishKeys } = setup();
    lobby.controller.publish(
      uiState({
        kind: 'connected',
        inMatch: true,
        interaction: { ...lobby.controller.snapshot.interaction, outgoing: 5 },
      }),
    );
    flushSync();
    publishKeys({ outgoing: null, incoming: null });
    vi.advanceTimersByTime(5000);
    flushSync();
    expect(impacts()).toHaveLength(0);
  });
});

it('plays both directions once across mute, CSS fallback and reconnect, scoping reused ids by Match', () => {
  const audio = audioEngine.createFireballAudio();
  vi.spyOn(audioEngine, 'createFireballAudio').mockReturnValue(audio);
  const flight = vi.spyOn(audio, 'flight');
  const land = vi.spyOn(audio, 'land');
  const stop = vi.spyOn(audio, 'stopAll');
  const { publishKeys } = setup();
  const empty = { outgoing: null, incoming: null };
  const media = { ...uiState().media, matchId: 'm_a', muted: true };
  const interaction = { ...uiState().interaction, outgoing: 1, incoming: 1 };
  publishKeys(empty, { media, interaction });
  publishKeys(empty, { media: { ...media, muted: false }, interaction });
  expect(flight.mock.calls).toEqual([['outgoing', true], ['incoming', true]]);
  const landed = { outgoing: 'm_a:1', incoming: 'm_a:1' };
  publishKeys(landed, { media });
  expect(impacts()[0]?.getAttribute('data-mode')).toBe('css');
  publishKeys(landed, { media, label: 'Updated' });
  expect(land.mock.calls).toEqual([['outgoing'], ['incoming']]);
  publishKeys(landed, { media, interaction: { ...interaction, outgoing: 2, incoming: null } });
  stop.mockClear();
  publishKeys(empty, { kind: 'reconnecting', media });
  expect(stop).toHaveBeenCalled();
  publishKeys(landed, { media, interaction: { ...interaction, outgoing: 2, incoming: null } });
  publishKeys({ ...landed, outgoing: 'm_a:2' }, { media });
  expect(land).toHaveBeenCalledTimes(2);
  expect(flight.mock.calls.filter(([, active]) => active)).toHaveLength(3);
  const next = { ...media, matchId: 'm_b' };
  publishKeys(empty, { media: next, interaction });
  publishKeys({ outgoing: 'm_b:1', incoming: 'm_b:1' }, { media: next });
  expect(land).toHaveBeenCalledTimes(4);
});
