/**
 * M5.1 Requirement 8 with MOCK MEDIA: switching face filters during a
 * connected Match keeps the partner's video running.
 *
 * Two Testers connect over the real API_Server, signaling and a loopback
 * Peer_Connection, with Chromium's MOCK camera (a synthetic pattern with no
 * face). Alice switches Sunglasses on and off several times. Bob's remote
 * video must keep decoding new frames throughout, and its video track must
 * stay the same track (no replacement or renegotiation).
 *
 * Model assets are SIMULATED as unavailable for Alice (`page.route` aborts
 * `/models/`): headless Chromium with software WebGL makes real main-thread
 * MediaPipe too slow for a two-browser run, and the MOCK pattern has no face
 * to track. The switch path (filter visuals, model requests, the filter
 * error state) still runs. Filter alignment and occlusion are manual checks.
 */
import type { Browser, Page } from '@playwright/test';
import { M2_WEB_ORIGIN } from './support/environment';
import { expect, test, type TesterCredentials } from './support/testers';

const CONNECTED = 'Connected';
const CONNECT_TIMEOUT = 45_000;

async function openTester(browser: Browser, tester: TesterCredentials, blockModels: boolean): Promise<Page> {
  const context = await browser.newContext({ baseURL: M2_WEB_ORIGIN, permissions: ['camera', 'microphone'] });
  const page = await context.newPage();
  if (blockModels) await page.route('**/models/**', (route) => route.abort('failed'));
  await page.goto('/login');
  await page.getByLabel('Email').fill(tester.email);
  await page.getByLabel('Password').fill(tester.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => url.pathname === '/');
  const attest = page.getByRole('button', { name: 'I am 18 or older' });
  if (await attest.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) await attest.click();
  await expect(page.getByTestId('chat-state')).toHaveText('Ready', { timeout: 15_000 });
  // As in twoBrowserChat.spec.ts: gesture tracking off keeps two headless contexts responsive.
  await control(page, 'Settings').click();
  const tracking = page.getByTestId('gesture-tracking-switch');
  if ((await tracking.getAttribute('aria-checked')) === 'true') await tracking.click();
  await expect(tracking).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('button', { name: 'Close settings' }).click();
  return page;
}

function control(page: Page, name: string) {
  return page.getByTestId('chat-controls').getByRole('button', { name, exact: true });
}

/** Decoded frames and the track id of the partner video, read from the page. */
function remoteVideo(page: Page): Promise<{ frames: number; trackId: string | null }> {
  return page.evaluate(() => {
    const video = document.querySelector<HTMLVideoElement>('[data-testid="remote-video"] video');
    const stream = video?.srcObject instanceof MediaStream ? video.srcObject : null;
    return {
      frames: video?.getVideoPlaybackQuality().totalVideoFrames ?? 0,
      trackId: stream?.getVideoTracks()[0]?.id ?? null,
    };
  });
}

async function selectFilter(page: Page, label: 'Off' | 'Sunglasses'): Promise<void> {
  await control(page, 'Settings').click();
  await page.locator('fieldset', { hasText: 'Choose a face filter' }).getByRole('radio', { name: label, exact: true }).check();
  await page.getByRole('button', { name: 'Close settings' }).click();
}

test.describe('M5.1 face filter during a Match with MOCK MEDIA', () => {
  test.setTimeout(180_000);

  test('switching filters keeps the partner video running on the same track', async ({ browser, testers }) => {
    const alice = await openTester(browser, testers[0], true);
    const bob = await openTester(browser, testers[1], false);
    try {
      await control(alice, 'Start').click();
      await control(bob, 'Start').click();
      await Promise.all([alice, bob].map((p) => expect(p.getByTestId('chat-state')).toHaveText(CONNECTED, { timeout: CONNECT_TIMEOUT })));
      await expect.poll(async () => (await remoteVideo(bob)).frames, { timeout: 20_000 }).toBeGreaterThan(10);
      const before = await remoteVideo(bob);
      expect(before.trackId).not.toBeNull();

      let last = before.frames;
      for (const label of ['Sunglasses', 'Off', 'Sunglasses', 'Off'] as const) {
        await selectFilter(alice, label);
        // New frames keep arriving after every switch.
        await expect.poll(async () => (await remoteVideo(bob)).frames, { timeout: 10_000 }).toBeGreaterThan(last + 5);
        last = (await remoteVideo(bob)).frames;
      }

      const after = await remoteVideo(bob);
      expect(after.trackId).toBe(before.trackId);
      await expect(alice.getByTestId('chat-state')).toHaveText(CONNECTED);
      await expect(bob.getByTestId('chat-state')).toHaveText(CONNECTED);
    } finally {
      await alice.context().close();
      await bob.context().close();
    }
  });
});
