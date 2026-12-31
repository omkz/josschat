/**
 * M4.3 Requirement 7.4, SYNTHETIC: after repeated camera start/stop and
 * effect changes, the JS heap after a forced GC and the WebGL geometry,
 * texture and program counts return to their earlier values. GC is forced
 * through CDP `HeapProfiler.collectGarbage`; `performance.memory` is
 * unquantized by `--enable-precise-memory-info`. Model assets are blocked
 * (SIMULATED load failure), so this covers the camera, render and effect
 * paths, not MediaPipe task instances.
 */
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { blockModelAssets, cameraRegion, saveResult, startPlaygroundCamera } from './support';

/** PROVISIONAL synthetic allowance for heap noise between two forced-GC readings. */
const HEAP_TOLERANCE_BYTES = 2 * 1024 * 1024;
const CYCLES = 5;

async function measure(page: Page, cdp: CDPSession) {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.collectGarbage');
  return page.evaluate(() => ({
    heap: (performance as Performance & { memory: { usedJSHeapSize: number } }).memory.usedJSHeapSize,
    gl: window.__josschatBench!.resources(),
  }));
}

async function cycle(page: Page, effect: 'Ghost' | 'Spell'): Promise<void> {
  await page.getByRole('group', { name: 'Choose one effect' }).getByRole('radio', { name: effect, exact: true }).check();
  await cameraRegion(page).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
  await page.waitForTimeout(1500);
  await cameraRegion(page).getByRole('button', { name: 'Stop camera' }).click();
  await expect(page.getByTestId('camera-state')).not.toHaveText('Active');
}

test('heap and GL resources return to their earlier values after start/stop and effect cycles', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await blockModelAssets(page);
  await startPlaygroundCamera(page);
  await page.waitForTimeout(1500);
  await cameraRegion(page).getByRole('button', { name: 'Stop camera' }).click();
  // One warm-up cycle per effect so lazily created GPU objects exist before the baseline.
  await cycle(page, 'Ghost');
  await cycle(page, 'Spell');
  const cdp = await page.context().newCDPSession(page);
  const before = await measure(page, cdp);
  for (let i = 0; i < CYCLES; i++) await cycle(page, i % 2 === 0 ? 'Ghost' : 'Spell');
  await cycle(page, 'Spell');
  const after = await measure(page, cdp);
  await saveResult(testInfo, 'resources', { runType: 'synthetic', cycles: CYCLES, before, after, heapDeltaBytes: after.heap - before.heap });
  expect(after.gl.geometries).toBe(before.gl.geometries);
  expect(after.gl.textures).toBe(before.gl.textures);
  expect(after.gl.programs).toBe(before.gl.programs);
  expect(after.heap - before.heap).toBeLessThan(HEAP_TOLERANCE_BYTES);
});
