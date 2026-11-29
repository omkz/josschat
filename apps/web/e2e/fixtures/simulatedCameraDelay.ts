/**
 * SIMULATED permission delay for Playwright end-to-end tests (Requirement 17.11).
 *
 * With Chromium's FAKE media device flags and a granted context permission,
 * `getUserMedia` resolves almost immediately, so a real pending permission
 * request cannot be held open long enough to stop or leave during it. This
 * test-only init script wraps the browser's real `getUserMedia` and holds
 * the resolved FAKE stream back from the app until the test releases it.
 *
 * What is real and what is simulated:
 * - Real: the `getUserMedia` call, the FAKE device stream and its tracks. The
 *   held stream is returned to the app unchanged, so the test can check that
 *   the app stops the late-arriving tracks.
 * - Simulated: only the delay between the real resolution and the moment the
 *   app receives the stream. The app sees this as a pending request.
 *
 * Install with `installSimulatedCameraDelay(page)` before `page.goto`. The
 * script is independent of the order in which it and the `fakeCameraProbe`
 * init script wrap `getUserMedia`: it records its own tracks.
 */
import type { Page } from '@playwright/test';

/** Global name of the test-only delay control installed into the page. */
const DELAY_GLOBAL = '__e2eSimulatedCameraDelay';

/** Snapshot of the SIMULATED delay and the FAKE tracks it held back. */
export interface SimulatedDelaySnapshot {
  /** Real `getUserMedia` calls that resolved and are held or were held. */
  readonly arrived: number;
  /** Held streams handed to the app after release. */
  readonly delivered: number;
  /** `readyState` of every track from every held stream. */
  readonly trackStates: readonly ('live' | 'ended')[];
}

interface DelayControl {
  arrived: number;
  delivered: number;
  tracks: MediaStreamTrack[];
  release(): void;
  releaseOnPageHide(storageKey: string): void;
}

/** Runs in the page before any app script. Serialized by Playwright. */
function installDelay(globalName: string): void {
  const mediaDevices = navigator.mediaDevices as MediaDevices | undefined;
  if (!mediaDevices) return;
  const inner = mediaDevices.getUserMedia.bind(mediaDevices);
  const waiters: (() => void)[] = [];
  let released = false;

  const control: DelayControl = {
    arrived: 0,
    delivered: 0,
    tracks: [],
    release() {
      released = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
    releaseOnPageHide(storageKey: string) {
      // Added after the app mounted, so both listeners run after the app's own
      // `pagehide` cleanup. The microtask checkpoint between the two listeners
      // lets the app's promise chain handle the late stream before the
      // snapshot is written. sessionStorage survives the same-tab navigation.
      window.addEventListener('pagehide', () => control.release());
      window.addEventListener('pagehide', () => {
        const snapshot = {
          arrived: control.arrived,
          delivered: control.delivered,
          trackStates: control.tracks.map((track) => track.readyState),
        };
        sessionStorage.setItem(storageKey, JSON.stringify(snapshot));
      });
    },
  };
  Object.defineProperty(window, globalName, { value: control, configurable: false, enumerable: false });

  mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints): Promise<MediaStream> => {
    const stream = await inner(constraints);
    control.arrived += 1;
    control.tracks.push(...stream.getTracks());
    if (!released) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    control.delivered += 1;
    return stream;
  };
}

export interface SimulatedCameraDelay {
  /** Resolves once the real FAKE stream has arrived and is being held. */
  waitUntilHeld(): Promise<void>;
  /** Hands every held stream to the app now. */
  release(): Promise<void>;
  /** Releases held streams during `pagehide`, after the app's cleanup, and stores a snapshot. */
  releaseOnPageHide(storageKey: string): Promise<void>;
  /** Reads the current delay state from the page. */
  read(): Promise<SimulatedDelaySnapshot>;
}

/** Installs the SIMULATED delay for every document the page loads. */
export async function installSimulatedCameraDelay(page: Page): Promise<SimulatedCameraDelay> {
  await page.addInitScript(installDelay, DELAY_GLOBAL);
  // Page functions are serialized, so each one looks the control up itself.
  return {
    waitUntilHeld: async () => {
      await page.waitForFunction((name) => {
        const c = (window as unknown as Record<string, DelayControl | undefined>)[name];
        return c !== undefined && c.arrived > 0;
      }, DELAY_GLOBAL);
    },
    release: () =>
      page.evaluate((name) => {
        (window as unknown as Record<string, DelayControl>)[name]!.release();
      }, DELAY_GLOBAL),
    releaseOnPageHide: (storageKey) =>
      page.evaluate(
        ([name, key]) => {
          (window as unknown as Record<string, DelayControl>)[name]!.releaseOnPageHide(key);
        },
        [DELAY_GLOBAL, storageKey] as const,
      ),
    read: () =>
      page.evaluate((name) => {
        const c = (window as unknown as Record<string, DelayControl>)[name]!;
        return { arrived: c.arrived, delivered: c.delivered, trackStates: c.tracks.map((t) => t.readyState) };
      }, DELAY_GLOBAL),
  };
}
