/**
 * M4.3 Requirement 2, SYNTHETIC_RUNs of the Benchmark_Runner end to end:
 * camera-only (guest Home, Gesture tracking off) and hand tracking (guest
 * Playground, Spell, real self-hosted models) with the default 10 s warm-up
 * and 30 s measurement. Headless Chromium uses software WebGL and the FAKE
 * camera shows no hand, so MediaPipe runs palm detection on every run: these
 * numbers check the tooling and are never Device_Run results.
 *
 * Results are written to `test-results/perf/<project>/results/`.
 */
import { expect, test } from '@playwright/test';
import { cameraRegion, runBench, saveResult, startHomeCameraOnly, waitForBench } from './support';

test.describe.configure({ mode: 'serial' });

test('camera-only SYNTHETIC_RUN', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await startHomeCameraOnly(page);
  const result = await runBench(page, { scenario: 'camera-only', runType: 'synthetic', label: 'headless chromium, fake camera 30 fps' });
  await saveResult(testInfo, 'bench-camera-only-synthetic', result);
  expect(result.invalidReasons).toEqual([]);
  expect(result.frameIdentity).toBe(true);
  expect(result.rates.cameraFps?.p50).not.toBeNull();
  expect(result.counts.redundantInference.hand).toBe(0);
});

test('hand SYNTHETIC_RUN with real models', async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  await page.goto('/playground');
  await waitForBench(page);
  await cameraRegion(page).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
  // Wait until the hand model is loaded and has run at least once.
  await expect
    .poll(() => page.evaluate(() => window.__josschatBench!.snapshot().hand.delegate), { timeout: 120_000, intervals: [1000] })
    .not.toBeNull();
  const result = await runBench(page, { scenario: 'hand', runType: 'synthetic', label: 'headless chromium, fake camera 30 fps, Spell' });
  await saveResult(testInfo, 'bench-hand-synthetic', result);
  expect(result.scenario).toBe('hand');
  expect(result.durations.inferenceMs.hand.count).toBeGreaterThan(0);
});
