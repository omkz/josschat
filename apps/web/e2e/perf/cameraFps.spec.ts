/**
 * M4.3 Requirement 1.3, SYNTHETIC: with the FAKE camera at a known frame rate
 * (15, 20 or 30 FPS, set per project in playwright.perf.config.ts), the
 * reported Camera_FPS is within ±1 FPS of that rate, and is counted from
 * Video_Frames rather than animation frames.
 */
import { expect, test } from '@playwright/test';
import { blockModelAssets, median, readSnapshot, saveResult, startPlaygroundCamera } from './support';

test('Camera_FPS matches the FAKE camera rate within ±1 FPS', async ({ page }, testInfo) => {
  const fps = testInfo.project.metadata['fps'] as number;
  // No tracking is needed to count camera frames.
  await blockModelAssets(page);
  await startPlaygroundCamera(page);
  // Two full windows after start, then 10 readings over 5 s.
  await page.waitForTimeout(2500);
  const readings: { cameraFps: number | null; tickRate: number | null; unobservedFrames: number | null; videoTextureUploads: number | null }[] = [];
  for (let i = 0; i < 10; i++) {
    const s = await readSnapshot(page);
    readings.push({ cameraFps: s.cameraFps, tickRate: s.tickRate, unobservedFrames: s.unobservedFrames, videoTextureUploads: s.videoTextureUploads });
    await page.waitForTimeout(500);
  }
  await saveResult(testInfo, `camera-fps-${fps}`, { runType: 'synthetic', fakeCameraFps: fps, readings });
  const camera = readings.map((r) => r.cameraFps);
  expect(camera.every((v) => v !== null), 'Camera_FPS measured on every reading').toBe(true);
  expect(Math.abs(median(camera as number[]) - fps)).toBeLessThanOrEqual(1);
  // The camera rate is not the animation-frame rate (the 51-for-20 investigation input).
  const ticks = median(readings.map((r) => r.tickRate ?? 0));
  if (ticks > fps + 5) expect(median(camera as number[])).toBeLessThan(ticks - 4);
  // Three.js uploads the camera texture once per Video_Frame the loop observed, not once per
  // animation frame: uploads follow Camera_FPS minus the frames presented between two ticks.
  for (const r of readings) {
    expect(r.videoTextureUploads, 'uploads measured').not.toBeNull();
    expect(r.videoTextureUploads!).toBeLessThanOrEqual(r.cameraFps! + 1);
    expect(Math.abs(r.videoTextureUploads! - (r.cameraFps! - (r.unobservedFrames ?? 0)))).toBeLessThanOrEqual(1);
  }
});
