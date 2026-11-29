/**
 * Smoke tests for the FAKE camera e2e harness (Requirements 17.4, 17.8).
 *
 * They prove that the harness boots the app and that Chromium's FAKE media
 * device answers camera requests according to the `fakeCameraPermission`
 * fixture. They do not verify real cameras or tracking quality.
 */
import { test, expect } from './fixtures/fakeCamera';

test.describe('FAKE camera harness, permission granted', () => {
  test.use({ fakeCameraPermission: 'granted' });

  test('boots the playground and starts the FAKE camera', async ({ page, fakeCameraProbe }) => {
    await page.goto('/playground');
    await expect(page.getByTestId('camera-state')).toHaveText('Idle');

    await page.getByRole('button', { name: 'Start camera' }).click();

    await expect(page.getByTestId('camera-state')).toHaveText('Active');
    const snapshot = await fakeCameraProbe.read();
    expect(snapshot.requests).toBe(1);
    expect(snapshot.rejections).toEqual([]);
    expect(snapshot.tracks).toHaveLength(1);
    expect(snapshot.tracks[0]).toMatchObject({ kind: 'video', readyState: 'live' });
  });
});

test.describe('FAKE camera harness, permission denied', () => {
  test.use({ fakeCameraPermission: 'denied' });

  test('FAKE camera request rejects with NotAllowedError', async ({ page, fakeCameraProbe }) => {
    await page.goto('/playground');

    const errorName = await page.evaluate(async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true });
        stream.getTracks().forEach((track) => track.stop());
        return 'resolved';
      } catch (error) {
        return error instanceof DOMException ? error.name : String(error);
      }
    });

    expect(errorName).toBe('NotAllowedError');
    expect(await fakeCameraProbe.liveTrackCount()).toBe(0);
  });
});
