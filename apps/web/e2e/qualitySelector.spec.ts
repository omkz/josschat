/**
 * End-to-end check for the manual quality selector (task 34.4, Requirements
 * 13.5, 13.7).
 *
 * The camera is Chromium's FAKE media device (a synthetic test pattern) with
 * a FAKE permission grant from the `fakeCameraPermission` fixture. Model
 * loading is SIMULATED as failed: `page.route` aborts every request under
 * `/models/`, for the same main-thread reason given in
 * `effectsAndFallbacks.spec.ts`. The render loop and the Quality_Controller
 * still run, so the selector drives the real orchestrator.
 *
 * This verifies app wiring only: the selection reaches the Quality_Controller,
 * is shown in the Diagnostics_Panel, survives measurements for longer than a
 * degrade window, and leaves the camera running. It says nothing about real
 * device performance (Requirement 17.8). The measured frame rate of headless
 * Chromium with software WebGL decides which tier Automatic picks, so the
 * Automatic assertions only check the mode, not the tier.
 *
 * WebGL context loss is covered in `renderRecovery.spec.ts`.
 */
import type { Page } from '@playwright/test';
import { QUALITY } from '../src/engines/quality/qualityController';
import { test, expect } from './fixtures/fakeCamera';

test.use({ fakeCameraPermission: 'granted' });

test.beforeEach(async ({ page }) => {
  // SIMULATED model-load failure, see the file comment.
  await page.route('**/models/**', (route) => route.abort('failed'));
});

function qualitySelect(page: Page) {
  return page.getByRole('combobox', { name: 'Quality', exact: true });
}

function qualityRow(page: Page) {
  return page.getByTestId('diagnostics-values').locator('[data-key="qualityTier"] dd');
}

test('a manual tier holds, Automatic resumes, and the camera stays Active without a new request', async ({
  page,
  fakeCameraProbe,
}) => {
  await page.goto('/playground');
  await page.getByRole('region', { name: 'Camera', exact: true }).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
  expect((await fakeCameraProbe.read()).requests).toBe(1);

  await page.getByRole('button', { name: 'Diagnostics', exact: true }).click();
  await expect(qualitySelect(page)).toHaveValue('auto');
  await expect(qualitySelect(page)).toHaveAccessibleDescription(/stays until you choose Automatic/);

  await qualitySelect(page).selectOption('reducedResolution');
  await expect(qualitySelect(page)).toHaveValue('reducedResolution');
  await expect(qualityRow(page)).toHaveText('Reduced render resolution (manual override)');

  // Longer than one degrade window (every selection restarts the windows): an
  // automatic controller could have stepped down by now, a manual hold must not.
  await page.waitForTimeout(QUALITY.DEGRADE_WINDOW_MS + 1500);
  await expect(qualitySelect(page)).toHaveValue('reducedResolution');
  await expect(qualityRow(page)).toHaveText('Reduced render resolution (manual override)');

  await qualitySelect(page).selectOption('auto');
  await expect(qualitySelect(page)).toHaveValue('auto');
  await expect(qualityRow(page)).toHaveText(/\(automatic\)$/);

  await expect(page.getByTestId('camera-state')).toHaveText('Active');
  const probe = await fakeCameraProbe.read();
  expect(probe.requests).toBe(1);
  expect(await fakeCameraProbe.liveTrackCount()).toBe(1);
});
