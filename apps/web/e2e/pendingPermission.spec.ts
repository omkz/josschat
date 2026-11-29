/**
 * Stop and leave while the camera request is pending (Requirement 17.11).
 *
 * FAKE camera coverage: Chromium's FAKE media device supplies the stream.
 * With a granted permission the FAKE device resolves `getUserMedia` almost
 * at once, so the flags alone cannot hold a request pending. These tests use
 * a SIMULATED delay (`fixtures/simulatedCameraDelay.ts`): the real FAKE
 * stream is held back from the app and handed over late, after the user
 * stopped or left. The tests then check that the app stopped every
 * late-arriving track. They do not verify real cameras or real permission
 * prompts.
 */
import { test, expect } from './fixtures/fakeCamera';
import { installSimulatedCameraDelay, type SimulatedDelaySnapshot } from './fixtures/simulatedCameraDelay';

test.use({ fakeCameraPermission: 'granted' });

test.describe('pending camera request, SIMULATED delay', () => {
  test('cancelling the pending request stops the late-arriving FAKE tracks', async ({ page, fakeCameraProbe }) => {
    const delay = await installSimulatedCameraDelay(page);
    await page.goto('/playground');

    await page.getByRole('button', { name: 'Start camera' }).click();
    await delay.waitUntilHeld();
    await expect(page.getByTestId('camera-state')).toHaveText('Requesting access');

    await page.getByRole('button', { name: 'Cancel camera request' }).click();
    await expect(page.getByTestId('camera-state')).toHaveText('Stopped');

    // Hand the held FAKE stream to the app after the stop.
    await delay.release();
    await expect.poll(async () => (await delay.read()).delivered).toBe(1);

    const snapshot = await delay.read();
    expect(snapshot.arrived).toBe(1);
    expect(snapshot.trackStates.length).toBeGreaterThan(0);
    expect(snapshot.trackStates.every((state) => state === 'ended')).toBe(true);
    expect(await fakeCameraProbe.liveTrackCount()).toBe(0);
    expect((await fakeCameraProbe.read()).requests).toBe(1);
    // The stale result must not revive the camera.
    await expect(page.getByTestId('camera-state')).toHaveText('Stopped');
  });

  test('leaving the playground during the pending request stops the late-arriving FAKE tracks', async ({ page }) => {
    const storageKey = 'e2e-pending-leave-snapshot';
    const delay = await installSimulatedCameraDelay(page);
    await page.goto('/playground');

    await page.getByRole('button', { name: 'Start camera' }).click();
    await delay.waitUntilHeld();
    await expect(page.getByTestId('camera-state')).toHaveText('Requesting access');

    // The held stream is released inside `pagehide`, after the app's own
    // cleanup ran, and the track states are stored before the document goes away.
    await delay.releaseOnPageHide(storageKey);
    await page.getByRole('link', { name: 'Back to start' }).click();
    await page.waitForURL('/');

    const stored = await page.evaluate((key) => sessionStorage.getItem(key), storageKey);
    expect(stored, 'pagehide snapshot from the playground document').not.toBeNull();
    const snapshot = JSON.parse(stored!) as SimulatedDelaySnapshot;
    expect(snapshot.arrived).toBe(1);
    expect(snapshot.delivered).toBe(1);
    expect(snapshot.trackStates.length).toBeGreaterThan(0);
    expect(snapshot.trackStates.every((state) => state === 'ended')).toBe(true);
  });
});
