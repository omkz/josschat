/**
 * End-to-end check for WebGL context-loss recovery (task 34.4, Requirement 6.8).
 *
 * The camera is Chromium's FAKE media device (a synthetic test pattern) with
 * a FAKE permission grant. Model loading is SIMULATED as failed (`page.route`
 * aborts every request under `/models/`, see `effectsAndFallbacks.spec.ts`);
 * rendering does not depend on tracking.
 *
 * The context loss is SIMULATED with the standard `WEBGL_lose_context`
 * extension on the Composite_Canvas's own WebGL2 context, which fires the
 * same `webglcontextlost` / `webglcontextrestored` events a GPU reset would.
 * It does not reproduce a real driver reset, and it runs on headless
 * Chromium's software WebGL only. The restore timeout is the real
 * `RENDER_TIMING.CONTEXT_RESTORE_TIMEOUT_MS`.
 */
import type { Page } from '@playwright/test';
import { RENDER_TIMING } from '../src/engines/render/renderTiming';
import { test, expect } from './fixtures/fakeCamera';

test.use({ fakeCameraPermission: 'granted' });

test.beforeEach(async ({ page }) => {
  // SIMULATED model-load failure, see the file comment.
  await page.route('**/models/**', (route) => route.abort('failed'));
});

const LOSE_HANDLE = '__e2eLoseContext';

/** SIMULATED context loss on the current Composite_Canvas; keeps the extension for a later restore. */
async function loseContext(page: Page): Promise<void> {
  await page.evaluate((handle) => {
    const canvas = document.querySelector<HTMLCanvasElement>('.preview canvas');
    const ext = canvas?.getContext('webgl2')?.getExtension('WEBGL_lose_context');
    if (!ext) throw new Error('WEBGL_lose_context is not available');
    (window as unknown as Record<string, WEBGL_lose_context>)[handle] = ext;
    ext.loseContext();
  }, LOSE_HANDLE);
}

async function restoreContext(page: Page): Promise<void> {
  await page.evaluate((handle) => {
    (window as unknown as Record<string, WEBGL_lose_context>)[handle]!.restoreContext();
  }, LOSE_HANDLE);
}

/** Whether the current Composite_Canvas is shown and its context is live. */
function compositeLive(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.preview canvas');
    return !!canvas && canvas.classList.contains('visible') && canvas.getContext('webgl2')?.isContextLost() === false;
  });
}

test('context loss shows the recovering status; a restore clears it; a timeout shows the error and its retry', async ({
  page,
  fakeCameraProbe,
}) => {
  await page.goto('/playground');
  await page.getByRole('region', { name: 'Camera', exact: true }).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
  await expect.poll(() => compositeLive(page)).toBe(true);
  const retry = page.getByRole('button', { name: 'Retry rendering', exact: true });

  // Loss, then restore within the timeout.
  await loseContext(page);
  await expect(page.getByTestId('render-recovering')).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Trying to recover' })).toHaveCount(1);
  await expect(retry).toHaveCount(0);
  await restoreContext(page);
  await expect(page.getByTestId('render-recovering')).toHaveCount(0);
  await expect(page.getByTestId('render-error')).toHaveCount(0);
  await expect.poll(() => compositeLive(page)).toBe(true);

  // Loss without a restore: the error and its retry control after the timeout.
  await loseContext(page);
  await expect(page.getByTestId('render-recovering')).toBeVisible();
  await expect(page.getByTestId('render-error')).toBeVisible({ timeout: RENDER_TIMING.CONTEXT_RESTORE_TIMEOUT_MS + 5000 });
  await expect(page.getByTestId('render-recovering')).toHaveCount(0);
  await expect(retry).toBeVisible();

  await retry.click();
  await expect(page.getByTestId('render-error')).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await expect.poll(() => compositeLive(page)).toBe(true);

  // The camera ran through all of it.
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
  expect((await fakeCameraProbe.read()).requests).toBe(1);
  expect(await fakeCameraProbe.liveTrackCount()).toBe(1);
});
