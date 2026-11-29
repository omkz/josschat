/**
 * FAKE camera fixtures for Playwright end-to-end tests (Requirements 17.4, 17.5, 17.8).
 *
 * The browser runs with Chromium's fake media device flags (see
 * `playwright.config.ts`), so every camera stream in these tests is a
 * synthetic FAKE test pattern. Tests built on these fixtures verify the app's
 * permission flow, track lifecycle and controls. They do NOT verify real
 * cameras or real tracking quality, and must not be described as doing so.
 *
 * Fixtures:
 * - `fakeCameraPermission` (option): `'granted'` or `'denied'`. Applied to the
 *   browser context before the page loads. Override per file or describe with
 *   `test.use({ fakeCameraPermission: 'denied' })`.
 * - `fakeCameraProbe`: reads the FAKE camera tracks the page obtained from
 *   `getUserMedia`, so tests can assert that every track was released.
 */
import { test as base, expect, type Page } from '@playwright/test';

/** Whether the FAKE camera permission is granted or denied for the test's context. */
export type FakeCameraPermission = 'granted' | 'denied';

/** Snapshot of one FAKE camera track obtained by the page. */
export interface FakeCameraTrackSnapshot {
  readonly kind: string;
  readonly label: string;
  readonly readyState: 'live' | 'ended';
}

/** Snapshot of every `getUserMedia` call the page made, in call order. */
export interface FakeCameraProbeSnapshot {
  /** Number of `getUserMedia` calls started. */
  readonly requests: number;
  /** Number of calls that rejected, with the DOMException names. */
  readonly rejections: readonly string[];
  /** Every track from every resolved call, including ones the app stopped. */
  readonly tracks: readonly FakeCameraTrackSnapshot[];
}

export interface FakeCameraProbe {
  /** Reads the current FAKE camera request and track state from the page. */
  read(): Promise<FakeCameraProbeSnapshot>;
  /** Number of FAKE camera tracks that are still live. */
  liveTrackCount(): Promise<number>;
}

/** Global name of the test-only probe installed into the page. */
const PROBE_GLOBAL = '__e2eFakeCameraProbe';

/**
 * Test-only instrumentation, injected before any app script runs. It wraps
 * the browser's real `getUserMedia` (which returns the FAKE device stream
 * because of the launch flags) and records the returned tracks. It does not
 * replace or alter the stream, and it never ships in the app bundle.
 */
function installFakeCameraProbe(globalName: string): void {
  const mediaDevices = navigator.mediaDevices as MediaDevices | undefined;
  if (!mediaDevices) return;
  const state = { requests: 0, rejections: [] as string[], tracks: [] as MediaStreamTrack[] };
  Object.defineProperty(window, globalName, { value: state, configurable: false, enumerable: false });
  const original = mediaDevices.getUserMedia.bind(mediaDevices);
  mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints): Promise<MediaStream> => {
    state.requests += 1;
    try {
      const stream = await original(constraints);
      state.tracks.push(...stream.getTracks());
      return stream;
    } catch (error) {
      state.rejections.push(error instanceof DOMException ? error.name : String(error));
      throw error;
    }
  };
}

async function readProbe(page: Page): Promise<FakeCameraProbeSnapshot> {
  return page.evaluate((globalName) => {
    const state = (window as unknown as Record<string, unknown>)[globalName] as
      | { requests: number; rejections: string[]; tracks: MediaStreamTrack[] }
      | undefined;
    if (!state) throw new Error(`FAKE camera probe ${globalName} is not installed`);
    return {
      requests: state.requests,
      rejections: [...state.rejections],
      tracks: state.tracks.map((track) => ({
        kind: track.kind,
        label: track.label,
        readyState: track.readyState,
      })),
    };
  }, PROBE_GLOBAL);
}

export const test = base.extend<{
  fakeCameraPermission: FakeCameraPermission;
  fakeCameraProbe: FakeCameraProbe;
}>({
  fakeCameraPermission: ['granted', { option: true }],

  context: async ({ context, fakeCameraPermission }, use) => {
    // Applies to every origin in this context. Playwright answers the camera
    // permission from these grants; without a grant the request is denied.
    await context.clearPermissions();
    if (fakeCameraPermission === 'granted') {
      await context.grantPermissions(['camera']);
    }
    await context.addInitScript(installFakeCameraProbe, PROBE_GLOBAL);
    await use(context);
  },

  fakeCameraProbe: async ({ page }, use) => {
    await use({
      read: () => readProbe(page),
      liveTrackCount: async () => (await readProbe(page)).tracks.filter((t) => t.readyState === 'live').length,
    });
  },
});

export { expect };
