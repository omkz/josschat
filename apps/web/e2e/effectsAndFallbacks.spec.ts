/**
 * End-to-end tests for effect switching and the Fallback_Controls
 * (Requirements 17.4, 17.14; behavior from Requirements 7, 11 and 4.9).
 *
 * Every camera here is Chromium's FAKE media device (a synthetic test
 * pattern) with a FAKE permission grant from the `fakeCameraPermission`
 * fixture. The pattern contains no hand or face, so no gesture fires: every
 * state change in these tests comes from a Fallback_Control. These tests
 * verify app wiring (picker, controls, reducer state shown to the user). They
 * do not verify real cameras, real gestures or real tracking quality
 * (Requirement 17.8).
 *
 * "Tracking unavailable" is a SIMULATED failure: Playwright's `page.route`
 * aborts every request under `/models/`, so the real tracking engine fails to
 * load its WASM and model files the same way it would on a network error.
 * No app test hook is involved.
 *
 * Most tests below block the model assets this way. Reason (observed on the
 * development machine, headless Chromium with software WebGL): with the real
 * models loaded, main-thread MediaPipe blocked the page for about 25 s on the
 * first inference and then left single clicks taking 8 to 13 s, so short
 * reducer states could not be observed reliably. The synthetic FAKE pattern
 * holds no hand or face, so loaded models would add no gesture input anyway.
 * One slow test keeps the real models loaded to show a Fallback_Control still
 * works while real tracking runs.
 */
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures/fakeCamera';

test.use({ fakeCameraPermission: 'granted' });

/** SIMULATED model-load failure: aborts every WASM and model request under /models/. */
async function blockModelAssets(page: Page): Promise<void> {
  await page.route('**/models/**', (route) => route.abort('failed'));
}

/**
 * Records every text the Fallback_Controls state line shows, so states that
 * last well under a second (Fireball in flight, recharging) can be asserted
 * in order without racing the poll interval. Observes the rendered text only.
 */
async function recordStateLine(page: Page): Promise<() => Promise<string[]>> {
  const line = effectStateLine(page);
  await line.evaluate((element) => {
    const history: string[] = [element.textContent ?? ''];
    (window as unknown as Record<string, unknown>)['__e2eStateLineHistory'] = history;
    new MutationObserver(() => {
      const text = element.textContent ?? '';
      if (history[history.length - 1] !== text) history.push(text);
    }).observe(element, { childList: true, characterData: true, subtree: true });
  });
  return () =>
    page.evaluate(() => [...((window as unknown as Record<string, string[]>)['__e2eStateLineHistory'] ?? [])]);
}

const GHOST_CONTROLS = ['Toggle Ghost', 'Return to neutral'];
const SPELL_CONTROLS = ['Summon fireball', 'Charge fireball', 'Release fireball', 'Cancel fireball', 'Toggle Shield'];

function effectPicker(page: Page): Locator {
  return page.getByRole('group', { name: 'Choose one effect' });
}

function effectRadio(page: Page, name: 'Ghost' | 'Spell'): Locator {
  return effectPicker(page).getByRole('radio', { name, exact: true });
}

function controlsPanel(page: Page): Locator {
  return page.getByRole('region', { name: 'Controls', exact: true });
}

/** The polite state line of the Fallback_Controls, for example "Fireball: charging. Shield: lowered." */
function effectStateLine(page: Page): Locator {
  return controlsPanel(page).getByRole('status');
}

function control(page: Page, name: string): Locator {
  return controlsPanel(page).getByRole('button', { name, exact: true });
}

function cameraPanel(page: Page): Locator {
  return page.getByRole('region', { name: 'Camera', exact: true });
}

async function startFakeCamera(page: Page): Promise<void> {
  await cameraPanel(page).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
}

async function expectControlNames(page: Page, names: readonly string[]): Promise<void> {
  await expect(controlsPanel(page).getByRole('button')).toHaveText(names.map((n) => new RegExp(`^\\s*${n}\\s*$`)));
}

async function expectUnavailable(locator: Locator, reason: string): Promise<void> {
  await expect(locator).toBeDisabled();
  await expect(locator).toHaveAccessibleDescription(reason);
}

test.describe('effect switching (FAKE camera, model assets blocked)', () => {
  test.beforeEach(async ({ page }) => blockModelAssets(page));

  test('picker lists Ghost and Spell with Spell active by default, and works before the camera starts', async ({
    page,
  }) => {
    await page.goto('/playground');

    await expect(effectPicker(page).getByRole('radio')).toHaveCount(2);
    await expect(effectRadio(page, 'Spell')).toBeChecked();
    await expect(effectRadio(page, 'Ghost')).not.toBeChecked();
    await expectControlNames(page, SPELL_CONTROLS);

    // Camera off: every control is unavailable and says why (Requirement 11.3).
    for (const name of SPELL_CONTROLS) {
      await expectUnavailable(control(page, name), 'Start the camera to use these controls.');
    }

    await effectRadio(page, 'Ghost').click();
    await expect(effectRadio(page, 'Ghost')).toBeChecked();
    await expect(effectRadio(page, 'Spell')).not.toBeChecked();
    await expectControlNames(page, GHOST_CONTROLS);
    await expect(effectStateLine(page)).toHaveText('Ghost: neutral.');
  });

  test('keyboard switching swaps controls, gesture hint and tracking line, and resets the previous effect', async ({
    page,
  }) => {
    await page.goto('/playground');
    await startFakeCamera(page);
    const hint = page.getByRole('table', { name: 'Gestures' });

    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: lowered.');
    await expect(hint.getByRole('rowheader', { name: 'Show an open palm' })).toBeVisible();
    await expect(page.getByTestId('tracking-state')).toContainText('Effect: Spell.');

    // Put Spell into a non-neutral state first.
    await control(page, 'Toggle Shield').click();
    await control(page, 'Summon fireball').click();
    await expect(effectStateLine(page)).toHaveText('Fireball: summoned. Shield: raised.');

    // Native radio group: arrow keys move and select (Requirement 7.6).
    await effectRadio(page, 'Spell').focus();
    await page.keyboard.press('ArrowUp');
    await expect(effectRadio(page, 'Ghost')).toBeChecked();
    await expect(effectRadio(page, 'Ghost')).toBeFocused();
    await expect(effectRadio(page, 'Spell')).not.toBeChecked();
    await expectControlNames(page, GHOST_CONTROLS);
    await expect(effectStateLine(page)).toHaveText('Ghost: neutral.');
    await expect(hint.getByRole('rowheader', { name: 'Hold a victory sign' })).toBeVisible();
    await expect(hint.getByRole('rowheader', { name: 'Show an open palm' })).toHaveCount(0);
    await expect(page.getByTestId('tracking-state')).toContainText('Effect: Ghost.');

    await control(page, 'Toggle Ghost').click();
    await expect(effectStateLine(page)).toHaveText('Ghost: transformed.');

    // Back to Spell: the Fireball and Shield were reset when Spell was left (Requirement 7.3).
    // The click above moved focus to the button, so return to the radio group first.
    await effectRadio(page, 'Ghost').focus();
    await page.keyboard.press('ArrowDown');
    await expect(effectRadio(page, 'Spell')).toBeChecked();
    await expectControlNames(page, SPELL_CONTROLS);
    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: lowered.');

    // And Ghost was reset to neutral when it was left.
    await expect(effectRadio(page, 'Spell')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(effectRadio(page, 'Ghost')).toBeChecked();
    await expect(effectStateLine(page)).toHaveText('Ghost: neutral.');
  });
});

test.describe('Fallback_Controls (FAKE camera, model assets blocked)', () => {
  test.beforeEach(async ({ page }) => blockModelAssets(page));

  test('Spell: summon, charge, release, cooldown, cancel and validity reasons', async ({ page }) => {
    await page.goto('/playground');
    await startFakeCamera(page);
    const state = effectStateLine(page);
    const history = await recordStateLine(page);

    await expect(state).toHaveText('Fireball: ready. Shield: lowered.');
    await expect(control(page, 'Summon fireball')).toBeEnabled();
    await expectUnavailable(control(page, 'Charge fireball'), 'Summon a fireball first.');
    await expectUnavailable(control(page, 'Release fireball'), 'Summon a fireball first.');
    await expectUnavailable(control(page, 'Cancel fireball'), 'There is no fireball to cancel.');

    await control(page, 'Summon fireball').click();
    await expect(state).toHaveText('Fireball: summoned. Shield: lowered.');
    await expectUnavailable(control(page, 'Summon fireball'), 'A fireball is already summoned.');
    await expectUnavailable(control(page, 'Release fireball'), 'Charge the fireball first.');

    // An unavailable control ignores activation (Requirement 11.4). `force`
    // skips Playwright's enabled check so the click really reaches the button.
    await control(page, 'Release fireball').click({ force: true });
    await expect(state).toHaveText('Fireball: summoned. Shield: lowered.');

    await control(page, 'Charge fireball').click();
    await expect(state).toHaveText('Fireball: charging. Shield: lowered.');
    await expectUnavailable(control(page, 'Charge fireball'), 'The fireball is already charging.');

    await control(page, 'Release fireball').click();
    // Flight (600 ms) then cooldown (500 ms) run on the render loop's timers,
    // then the Fireball is ready again. Asserted from the recorded history.
    await expect(state).toHaveText('Fireball: ready. Shield: lowered.');
    expect(await history()).toEqual([
      'Fireball: ready. Shield: lowered.',
      'Fireball: summoned. Shield: lowered.',
      'Fireball: charging. Shield: lowered.',
      'Fireball: in flight. Shield: lowered.',
      'Fireball: recharging. Shield: lowered.',
      'Fireball: ready. Shield: lowered.',
    ]);

    await control(page, 'Summon fireball').click();
    await expect(state).toHaveText('Fireball: summoned. Shield: lowered.');
    await control(page, 'Cancel fireball').click();
    await expect(state).toHaveText('Fireball: ready. Shield: lowered.');
  });

  test('Spell: Toggle Shield raises and lowers the Shield', async ({ page }) => {
    await page.goto('/playground');
    await startFakeCamera(page);

    await control(page, 'Toggle Shield').click();
    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: raised.');
    await control(page, 'Toggle Shield').click();
    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: lowered.');
  });

  test('Ghost: Toggle Ghost and Return to neutral', async ({ page }) => {
    await page.goto('/playground');
    await effectRadio(page, 'Ghost').check();
    await startFakeCamera(page);
    const state = effectStateLine(page);

    await expect(state).toHaveText('Ghost: neutral.');
    await expectUnavailable(control(page, 'Return to neutral'), 'Ghost is already neutral.');

    await control(page, 'Toggle Ghost').click();
    await expect(state).toHaveText('Ghost: transformed.');
    await control(page, 'Return to neutral').click();
    await expect(state).toHaveText('Ghost: neutral.');

    // Toggle back on after the toggle cooldown; the button waits until it is enabled again.
    await control(page, 'Toggle Ghost').click();
    await expect(state).toHaveText('Ghost: transformed.');
    await control(page, 'Toggle Ghost').click();
    await expect(state).toHaveText('Ghost: neutral.');
  });

  test('controls work from the keyboard and have touch targets of at least 44 by 44 CSS px', async ({ page }) => {
    await page.goto('/playground');
    await startFakeCamera(page);

    await control(page, 'Toggle Shield').focus();
    await page.keyboard.press('Enter');
    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: raised.');
    await page.keyboard.press('Space');
    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: lowered.');

    for (const name of SPELL_CONTROLS) {
      const box = await control(page, name).boundingBox();
      expect(box, `${name} is laid out`).not.toBeNull();
      expect(box!.width, `${name} width`).toBeGreaterThanOrEqual(44);
      expect(box!.height, `${name} height`).toBeGreaterThanOrEqual(44);
    }
  });

  test('stopping the camera disables every control again and says why', async ({ page }) => {
    await page.goto('/playground');
    await startFakeCamera(page);
    await control(page, 'Toggle Shield').click();
    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: raised.');

    await cameraPanel(page).getByRole('button', { name: 'Stop camera' }).click();
    await expect(page.getByTestId('camera-state')).toHaveText('Stopped');
    for (const name of SPELL_CONTROLS) {
      await expectUnavailable(control(page, name), 'Start the camera to use these controls.');
    }
  });
});

test.describe('Fallback_Controls with tracking unavailable (SIMULATED model-load failure, FAKE camera)', () => {
  test.beforeEach(async ({ page }) => blockModelAssets(page));

  test('Spell controls still operate after the models fail to load', async ({ page }) => {
    await page.goto('/playground');
    await startFakeCamera(page);

    await expect(page.getByTestId('tracking-state')).toContainText(
      /tracking models? could not be loaded\. Gesture control is unavailable\./,
    );
    await expect(cameraPanel(page).getByRole('button', { name: 'Retry loading models' })).toBeVisible();

    const state = effectStateLine(page);
    const history = await recordStateLine(page);
    await control(page, 'Summon fireball').click();
    await expect(state).toHaveText('Fireball: summoned. Shield: lowered.');
    await control(page, 'Charge fireball').click();
    await expect(state).toHaveText('Fireball: charging. Shield: lowered.');
    await control(page, 'Release fireball').click();
    await expect(state).toHaveText('Fireball: ready. Shield: lowered.');
    expect(await history()).toContain('Fireball: in flight. Shield: lowered.');
    await control(page, 'Summon fireball').click();
    await control(page, 'Cancel fireball').click();
    await expect(state).toHaveText('Fireball: ready. Shield: lowered.');
    await control(page, 'Toggle Shield').click();
    await expect(state).toHaveText('Fireball: ready. Shield: raised.');

    // Tracking is still unavailable: the controls did not depend on it.
    await expect(cameraPanel(page).getByRole('button', { name: 'Retry loading models' })).toBeVisible();
  });

  test('Ghost controls still operate after the models fail to load', async ({ page }) => {
    await page.goto('/playground');
    await effectRadio(page, 'Ghost').check();
    await startFakeCamera(page);

    await expect(page.getByTestId('tracking-state')).toContainText(
      /tracking models? could not be loaded\. Gesture control is unavailable\./,
    );

    const state = effectStateLine(page);
    await control(page, 'Toggle Ghost').click();
    await expect(state).toHaveText('Ghost: transformed.');
    await control(page, 'Return to neutral').click();
    await expect(state).toHaveText('Ghost: neutral.');
  });
});

test.describe('Fallback_Controls with real tracking models loaded (FAKE camera)', () => {
  test('Toggle Shield works while real hand tracking runs on the synthetic pattern', async ({ page }) => {
    // Slow on purpose: see the file comment for the observed main-thread blocking.
    test.setTimeout(240_000);
    await page.goto('/playground');
    await startFakeCamera(page);

    // Real models loaded and running; the FAKE pattern holds no hand.
    await expect(page.getByTestId('tracking-state')).toHaveText(/Effect: Spell\.\s*No hand detected\./, {
      timeout: 150_000,
    });
    await control(page, 'Toggle Shield').click({ timeout: 60_000 });
    await expect(effectStateLine(page)).toHaveText('Fireball: ready. Shield: raised.', { timeout: 30_000 });
  });
});
