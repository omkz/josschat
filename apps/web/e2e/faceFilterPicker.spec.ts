/**
 * M5.1 Playground Filter_Picker with a FAKE camera (Requirements 3, 4.3, 5.2).
 *
 * The camera is Chromium's FAKE device (a synthetic pattern with no face).
 * Model loading is SIMULATED as failed: `page.route` aborts `/models/`, so
 * selecting Sunglasses reaches the explicit face-model error with a retry.
 * This verifies the picker, its states and that the camera keeps running;
 * sunglasses alignment and occlusion on a real face are manual checks.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/fakeCamera';

test.use({ fakeCameraPermission: 'granted' });

function filterPicker(page: Page) {
  return page.getByRole('group', { name: 'Choose a face filter' });
}

test('the Playground picker lists Off and Sunglasses and reports a model failure without stopping the camera', async ({ page }) => {
  await page.route('**/models/**', (route) => route.abort('failed'));
  await page.goto('/playground');
  await expect(filterPicker(page).getByRole('radio')).toHaveCount(2);
  await expect(filterPicker(page).getByRole('radio', { name: 'Off', exact: true })).toBeChecked();

  await page.getByRole('region', { name: 'Camera', exact: true }).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');

  // Keyboard: the group is reachable and the arrow key selects the next filter.
  await filterPicker(page).getByRole('radio', { name: 'Off', exact: true }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(filterPicker(page).getByRole('radio', { name: 'Sunglasses', exact: true })).toBeChecked();

  await expect(page.getByTestId('face-filter-status')).toHaveText('The face tracking model could not be loaded.', { timeout: 30_000 });
  await expect(page.getByTestId('camera-state')).toHaveText('Active');

  // Retry keeps the same filter; it fails again here because the models stay blocked.
  await page.getByRole('button', { name: 'Retry face filter' }).click();
  await expect(filterPicker(page).getByRole('radio', { name: 'Sunglasses', exact: true })).toBeChecked();
  await expect(page.getByTestId('face-filter-status')).toBeVisible();

  await filterPicker(page).getByRole('radio', { name: 'Off', exact: true }).check();
  await expect(page.getByTestId('face-filter-status')).toHaveCount(0);
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
});
