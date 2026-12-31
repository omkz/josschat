// @vitest-environment jsdom
import * as audioEngine from '../../engines/audio/fireballAudio';
/**
 * Playground cross-screen Fireball demo (local only): availability without a
 * partner, flights between the two panels, cleanup, combo release, the second
 * panel sharing the local stream, reduced motion and the absence of links to
 * /playground. The real Playground component and engines run. MOCK (test only):
 * jsdom has no camera, WebGL or matchMedia, so those are replaced here, and
 * `createBrowserPlaygroundSession` is wrapped only to capture its options.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIREBALL_FLIGHT_MS } from '../../engines/rtc/interaction';
import { IMPACT_TOTAL_MS } from '../../engines/render/impactFire';
import type { BrowserSessionOptions } from './browserSession';
import { THROW_FIREBALL_LABEL } from '../chat/chatText';
import { RECEIVE_FIREBALL_LABEL, THROW_HINT } from './crossScreenText';
import Playground from './Playground.svelte';
import source from './Playground.svelte?raw';

const captured: { options: BrowserSessionOptions | null } = { options: null };

vi.mock('./browserSession', async (importActual) => {
  const actual = await importActual<typeof import('./browserSession')>();
  return {
    ...actual,
    createBrowserPlaygroundSession: (options: BrowserSessionOptions) => {
      captured.options = options;
      return actual.createBrowserPlaygroundSession(options);
    },
  };
});

let app: ReturnType<typeof mount> | null = null;
let target: HTMLElement;
let getUserMedia: ReturnType<typeof vi.fn>;

function stubMatchMedia(reduced: boolean): void {
  // MOCK: jsdom has no matchMedia.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: reduced && query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

function fakeStream(): MediaStream {
  const track = { addEventListener() {}, removeEventListener() {}, stop() {}, kind: 'video' };
  return { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
}

function mountPlayground(reduced = false): void {
  stubMatchMedia(reduced);
  getUserMedia = vi.fn(async () => fakeStream());
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  Object.defineProperty(globalThis, 'isSecureContext', { configurable: true, value: true });
  target = document.createElement('div');
  document.body.append(target);
  app = mount(Playground, { target });
  flushSync();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  captured.options = null;
});

afterEach(() => {
  if (app) unmount(app);
  app = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const button = (name: string): HTMLButtonElement => {
  const match = [...target.querySelectorAll('button')].find((b) => b.textContent?.replace(/\s+/g, ' ').trim() === name);
  if (!match) throw new Error(`no button "${name}"`);
  return match;
};
const flights = (direction: 'outgoing' | 'incoming'): Element[] => [
  ...target.querySelectorAll(`.stage [data-direction="${direction}"]`),
];

describe('Playground cross-screen demo', () => {
  it('offers Throw Fireball without a partner and describes it by the local-demo hint', () => {
    mountPlayground();
    const throwButton = button(THROW_FIREBALL_LABEL);
    expect(throwButton.getAttribute('aria-disabled')).toBe('false');
    expect(throwButton.getAttribute('aria-describedby')).toBe('throw-hint');
    expect(target.querySelector('#throw-hint')?.textContent).toBe(THROW_HINT);
    expect(target.querySelectorAll('.stage video, .stage canvas').length).toBeGreaterThan(0);
  });

  it('flies a local flight to the second panel and removes it when it ends', () => {
    mountPlayground();
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    expect(flights('outgoing')).toHaveLength(1);
    expect(button(THROW_FIREBALL_LABEL).getAttribute('aria-disabled')).toBe('true');
    // A second click while the flight plays is ignored.
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    expect(flights('outgoing')).toHaveLength(1);
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(flights('outgoing')).toHaveLength(0);
    expect(button(THROW_FIREBALL_LABEL).getAttribute('aria-disabled')).toBe('false');
  });

  it('plays an incoming flight back from the second panel', () => {
    mountPlayground();
    button(RECEIVE_FIREBALL_LABEL).click();
    flushSync();
    expect(flights('incoming')).toHaveLength(1);
    expect(flights('outgoing')).toHaveLength(0);
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(flights('incoming')).toHaveLength(0);
  });

  it('removes a playing flight on unmount without leaving timers behind', () => {
    mountPlayground();
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    const before = vi.getTimerCount();
    unmount(app!);
    app = null;
    expect(document.querySelector('[data-direction]')).toBeNull();
    expect(vi.getTimerCount()).toBeLessThan(before);
    expect(() => vi.advanceTimersByTime(FIREBALL_FLIGHT_MS)).not.toThrow();
  });

  it('starts the cross-screen flight on a Combo_Release and blocks a new summon meanwhile', () => {
    mountPlayground();
    const combo = captured.options?.combo;
    expect(combo).toBeDefined();
    expect(combo?.blocked()).toBe(false);
    expect(combo?.release()).toBe(true);
    flushSync();
    expect(flights('outgoing')).toHaveLength(1);
    expect(combo?.blocked()).toBe(true);
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(flights('outgoing')).toHaveLength(0);
    expect(combo?.blocked()).toBe(false);
  });

  it('switches Gesture_Mode on and back to the previous effect with a labelled switch', () => {
    mountPlayground();
    const gesture = target.querySelector<HTMLButtonElement>('[data-testid="gesture-mode-switch"]')!;
    expect(gesture.getAttribute('role')).toBe('switch');
    expect(gesture.getAttribute('aria-checked')).toBe('false');
    gesture.click();
    flushSync();
    expect(gesture.getAttribute('aria-checked')).toBe('true');
    // Gesture_Mode shows no combo instructions.
    expect(target.querySelector('#gesture-hint-heading')).toBeNull();
    gesture.click();
    flushSync();
    expect(gesture.getAttribute('aria-checked')).toBe('false');
    expect(target.querySelector<HTMLInputElement>('input[type="radio"][value="spell"]')?.checked).toBe(true);
  });

  it('shows the same local stream in the second panel with one getUserMedia call', async () => {
    mountPlayground();
    button('Start camera').click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    flushSync();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    const videos = [...target.querySelectorAll<HTMLVideoElement>('video')];
    const source = videos.find((v) => v.classList.contains('source'))!;
    const panel = target.querySelector<HTMLVideoElement>('[data-testid="remote-video"] video')!;
    expect(source.srcObject).not.toBeNull();
    expect(panel.srcObject).toBe(source.srcObject);
  });

  it('uses the shared reduced-motion path: flights still mount and clear', () => {
    mountPlayground(true);
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    expect(flights('outgoing')).toHaveLength(1);
    // Under reduced motion the flight draws the CSS fallback, never the WebGL flame canvas.
    expect(target.querySelector('.stage canvas.flame-gl')).toBeNull();
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(flights('outgoing')).toHaveLength(0);
  });

  it('adds no link to /playground and makes no network call of its own', () => {
    mountPlayground();
    const hrefs = [...target.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(hrefs).not.toContain('/playground');
    expect(source).not.toMatch(/fetch\(|WebSocket|RTCPeerConnection|RTCDataChannel/);
  });
});
async function startCamera(): Promise<void> {
  button('Start camera').click();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  flushSync();
}

describe('Playground Fireball Impact (M7.1)', () => {
  const impactsIn = (selector: string): Element[] => [
    ...target.querySelectorAll(`${selector} [data-testid="fireball-impact"]`),
  ];
  const partnerImpacts = () => impactsIn('.partner-cell');
  const localImpacts = () => impactsIn('section.preview');
  it('lands an outgoing throw on the second panel only after the flight, for 2.5 s', () => {
    mountPlayground();
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    expect(partnerImpacts()).toHaveLength(0);
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(1);
    expect(localImpacts()).toHaveLength(0);
    vi.advanceTimersByTime(IMPACT_TOTAL_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(0);
  });

  it('shows Impacts on both panels at once, and a gesture release lands like the button', () => {
    mountPlayground();
    expect(captured.options?.combo?.release()).toBe(true);
    button(RECEIVE_FIREBALL_LABEL).click();
    flushSync();
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(1);
    expect(localImpacts()).toHaveLength(1);
  });

  it('replaces the Impact on the same panel and the old timer never removes the new one', () => {
    mountPlayground();
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    const first = partnerImpacts()[0];
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(1);
    expect(partnerImpacts()[0]).not.toBe(first);
    // The first Impact's 2.5 s end passes; the replacement keeps running.
    vi.advanceTimersByTime(IMPACT_TOTAL_MS - FIREBALL_FLIGHT_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(1);
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(0);
  });

  it('a camera stop mid-flight cancels the flight and shows no Impact', async () => {
    mountPlayground();
    await startCamera();
    button(THROW_FIREBALL_LABEL).click();
    button(RECEIVE_FIREBALL_LABEL).click();
    flushSync();
    button('Stop camera').click();
    flushSync();
    expect(flights('outgoing')).toHaveLength(0);
    expect(flights('incoming')).toHaveLength(0);
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS * 2);
    flushSync();
    expect(partnerImpacts()).toHaveLength(0);
    expect(localImpacts()).toHaveLength(0);
  });

  it('a camera stop removes a running Impact', async () => {
    mountPlayground();
    await startCamera();
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(1);
    button('Stop camera').click();
    flushSync();
    expect(partnerImpacts()).toHaveLength(0);
  });

  it('unmount removes Impacts without leaving timers behind', () => {
    mountPlayground();
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect(partnerImpacts()).toHaveLength(1);
    unmount(app!);
    app = null;
    expect(document.querySelector('[data-testid="fireball-impact"]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reduced motion shows the static glow', () => {
    mountPlayground(true);
    button(THROW_FIREBALL_LABEL).click();
    flushSync();
    vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
    flushSync();
    expect((partnerImpacts()[0] as HTMLElement | undefined)?.dataset['mode']).toBe('reduced');
  });
});

it('uses flight events even with reduced motion and never replays on toggle or camera stop', async () => {
  const audio = audioEngine.createFireballAudio();
  vi.spyOn(audioEngine, 'createFireballAudio').mockReturnValueOnce(audio);
  const land = vi.spyOn(audio, 'land');
  const flight = vi.spyOn(audio, 'flight');
  const enable = vi.spyOn(audio, 'setEnabled');
  mountPlayground(true);
  await startCamera();
  button(THROW_FIREBALL_LABEL).click();
  button(RECEIVE_FIREBALL_LABEL).click();
  flushSync();
  expect(flight.mock.calls).toEqual([['outgoing', true], ['incoming', true]]);
  vi.advanceTimersByTime(FIREBALL_FLIGHT_MS);
  flushSync();
  expect(land.mock.calls).toEqual([['outgoing'], ['incoming']]);
  button('Sound effects: on').click();
  flushSync();
  expect(enable).toHaveBeenLastCalledWith(false);
  button('Sound effects: off').click();
  flushSync();
  expect(enable).toHaveBeenLastCalledWith(true);
  button(THROW_FIREBALL_LABEL).click();
  flushSync();
  button('Stop camera').click();
  flushSync();
  vi.advanceTimersByTime(IMPACT_TOTAL_MS);
  flushSync();
  expect(land).toHaveBeenCalledTimes(2);
});
