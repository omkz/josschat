/**
 * End-to-end tests for camera permission and stop (Requirements 17.4, 2.2, 2.3, 2.7).
 *
 * Every camera here is Chromium's FAKE media device (a synthetic test
 * pattern), and grant or denial comes from FAKE context permissions set by
 * the `fakeCameraPermission` fixture. These tests verify the app's permission
 * flow, UI states and track release. They do not verify real cameras or real
 * tracking quality (Requirement 17.8).
 *
 * Model loading is SIMULATED as failed in this file: `page.route` aborts every
 * request under `/models/`. The camera lifecycle does not depend on tracking,
 * and in headless Chromium with software WebGL the real hand-model start and
 * first inferences block the page's main thread for tens of seconds (one
 * `page.evaluate` took about 58 s after Active in a local run), which stalls
 * clicks on Stop. Fallback behaviour with tracking unavailable is covered in
 * `effectsAndFallbacks.spec.ts`.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/fakeCamera';

/** The Camera panel, found by its heading. "Camera preview" is a separate region. */
function cameraPanel(page: Page) {
  return page.getByRole('region', { name: 'Camera', exact: true });
}

/**
 * The always-visible state line: the paragraph holding the visually hidden
 * "Camera state:" label and the state value, read as one accessible text.
 */
function cameraStateLine(page: Page) {
  return cameraPanel(page).locator('p', { has: page.getByTestId('camera-state') });
}

/** A visible paragraph in the Camera panel. Excludes the live regions, whose role is status or alert. */
function cameraMessage(page: Page, text: string | RegExp) {
  return cameraPanel(page).getByRole('paragraph').filter({ hasText: text });
}

test.beforeEach(async ({ page }) => {
  // SIMULATED model-load failure, see the file comment.
  await page.route('**/models/**', (route) => route.abort('failed'));
});

test.describe('camera permission granted (FAKE camera, FAKE permission grant)', () => {
  test.use({ fakeCameraPermission: 'granted' });

  test('Start camera reaches Active with one live FAKE video track and no microphone', async ({
    page,
    fakeCameraProbe,
  }) => {
    await page.goto('/playground');
    const panel = cameraPanel(page);
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Idle/);

    await panel.getByRole('button', { name: 'Start camera' }).click();

    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Active/);
    await expect(cameraMessage(page, 'The camera is on. Video stays on this device.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Stop camera' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Start camera' })).toHaveCount(0);

    const snapshot = await fakeCameraProbe.read();
    expect(snapshot.requests).toBe(1);
    expect(snapshot.rejections).toEqual([]);
    // Video only, no microphone (Requirement 2.1).
    expect(snapshot.tracks.map((track) => track.kind)).toEqual(['video']);
    expect(await fakeCameraProbe.liveTrackCount()).toBe(1);
  });

  test('Stop camera reaches Stopped with every FAKE camera track ended', async ({ page, fakeCameraProbe }) => {
    await page.goto('/playground');
    const panel = cameraPanel(page);
    await panel.getByRole('button', { name: 'Start camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Active/);
    expect(await fakeCameraProbe.liveTrackCount()).toBe(1);

    await panel.getByRole('button', { name: 'Stop camera' }).click();

    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Stopped/);
    await expect(cameraMessage(page, 'The camera is stopped and released.')).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Stop camera' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Start camera' })).toBeVisible();

    const snapshot = await fakeCameraProbe.read();
    expect(snapshot.tracks.length).toBeGreaterThan(0);
    for (const track of snapshot.tracks) {
      expect(track.readyState).toBe('ended');
    }
    expect(await fakeCameraProbe.liveTrackCount()).toBe(0);
  });

  test('Start, Stop, Start again leaves exactly one live FAKE track and ends the first', async ({
    page,
    fakeCameraProbe,
  }) => {
    await page.goto('/playground');
    const panel = cameraPanel(page);
    await panel.getByRole('button', { name: 'Start camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Active/);
    await panel.getByRole('button', { name: 'Stop camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Stopped/);

    await panel.getByRole('button', { name: 'Start camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Active/);

    const snapshot = await fakeCameraProbe.read();
    expect(snapshot.requests).toBe(2);
    expect(snapshot.tracks.map((track) => track.readyState)).toEqual(['ended', 'live']);

    await panel.getByRole('button', { name: 'Stop camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Stopped/);
    expect(await fakeCameraProbe.liveTrackCount()).toBe(0);
  });
});

test.describe('camera permission denied (FAKE camera, FAKE permission denial)', () => {
  test.use({ fakeCameraPermission: 'denied' });

  test('denial shows Denied, names the denial, explains re-enabling and offers Retry', async ({
    page,
    fakeCameraProbe,
  }) => {
    await page.goto('/playground');
    const panel = cameraPanel(page);

    await panel.getByRole('button', { name: 'Start camera' }).click();

    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Denied/);
    await expect(cameraMessage(page, /^Camera access was denied\./)).toBeVisible();
    await expect(cameraMessage(page, /set Camera to Allow for this site, then select Retry\.$/)).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Retry camera' })).toBeVisible();
    await expect(panel.getByRole('button', { name: 'Start camera' })).toHaveCount(0);
    await expect(panel.getByRole('button', { name: 'Stop camera' })).toHaveCount(0);

    const snapshot = await fakeCameraProbe.read();
    expect(snapshot.requests).toBe(1);
    expect(snapshot.rejections).toEqual(['NotAllowedError']);
    expect(snapshot.tracks).toEqual([]);
  });

  test('Retry while still denied requests again and stays Denied with no FAKE track', async ({
    page,
    fakeCameraProbe,
  }) => {
    await page.goto('/playground');
    const panel = cameraPanel(page);
    await panel.getByRole('button', { name: 'Start camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Denied/);

    await panel.getByRole('button', { name: 'Retry camera' }).click();

    await expect.poll(async () => (await fakeCameraProbe.read()).requests).toBe(2);
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Denied/);
    await expect(panel.getByRole('button', { name: 'Retry camera' })).toBeVisible();
    const snapshot = await fakeCameraProbe.read();
    expect(snapshot.rejections).toEqual(['NotAllowedError', 'NotAllowedError']);
    expect(await fakeCameraProbe.liveTrackCount()).toBe(0);
  });

  test('Retry after the FAKE permission is granted reaches Active, and Stop ends every track', async ({
    page,
    context,
    fakeCameraProbe,
  }) => {
    await page.goto('/playground');
    const panel = cameraPanel(page);
    await panel.getByRole('button', { name: 'Start camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Denied/);

    // FAKE: stands in for the user allowing the camera in site settings.
    await context.grantPermissions(['camera']);
    await panel.getByRole('button', { name: 'Retry camera' }).click();

    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Active/);
    await expect(panel.getByRole('button', { name: 'Retry camera' })).toHaveCount(0);
    expect(await fakeCameraProbe.liveTrackCount()).toBe(1);

    await panel.getByRole('button', { name: 'Stop camera' }).click();
    await expect(cameraStateLine(page)).toHaveText(/Camera state:\s*Stopped/);
    const snapshot = await fakeCameraProbe.read();
    expect(snapshot.rejections).toEqual(['NotAllowedError']);
    expect(snapshot.tracks.map((track) => track.readyState)).toEqual(['ended']);
  });
});
