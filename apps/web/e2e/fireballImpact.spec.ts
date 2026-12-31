/**
 * M7.1 Fireball Impact in the Playground with a FAKE camera (Requirements 1.1, 1.3, 1.5, 4.1).
 *
 * The camera is Chromium's FAKE device (a synthetic pattern). These checks cover the
 * wiring: an Impact appears on the second panel after the flight, ends after about
 * 2.5 s, and a camera stop mid-flight shows none. The look of the fire is a manual check
 * (docs/m7-1-manual-verification.md).
 *
 * Model loading is SIMULATED as failed (`page.route` aborts `/models/`): the throw does not
 * depend on tracking, and loading the models on the main thread under software rendering
 * stalls the page for seconds. Times are taken in the page by a MutationObserver, so
 * Playwright's polling delay does not distort them.
 */
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/fakeCamera';

test.use({ fakeCameraPermission: 'granted' });

const FLIGHT_MS = 1200;
const IMPACT_MS = 2500;

async function openPlaygroundWithCamera(page: Page): Promise<void> {
  await page.route('**/models/**', (route) => route.abort('failed'));
  await page.goto('/playground');
  await page.getByRole('region', { name: 'Camera', exact: true }).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
}

function partnerImpact(page: Page) {
  return page.locator('.partner-cell [data-testid="fireball-impact"]');
}

test('a Playground throw shows an Impact on the second panel that is gone after about 2.5 s', async ({ page }) => {
  await openPlaygroundWithCamera(page);
  // Click Throw in the page and record when the flight, then the Impact, appear and disappear.
  await page.evaluate(() => {
    const w = window as unknown as { __impact: Record<string, number> };
    const times: Record<string, number> = {};
    w.__impact = times;
    const t0 = performance.now();
    const sample = (): void => {
      const now = performance.now() - t0;
      const flight = document.querySelector('.stage [data-direction="outgoing"]') !== null;
      const impact = document.querySelector('.partner-cell [data-testid="fireball-impact"]') !== null;
      if (flight && times['flightShown'] === undefined) times['flightShown'] = now;
      if (impact && times['impactShown'] === undefined) times['impactShown'] = now;
      if (!impact && times['impactShown'] !== undefined && times['impactGone'] === undefined) times['impactGone'] = now;
      if (document.querySelector('section.preview [data-testid="fireball-impact"]') !== null) times['localImpact'] = now;
    };
    new MutationObserver(sample).observe(document.body, { subtree: true, childList: true });
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Throw Fireball');
    button?.click();
  });
  await expect(partnerImpact(page)).toHaveCount(1, { timeout: FLIGHT_MS + 10_000 });
  // Never part of the transmitted Composite_Canvas: a DOM layer hidden from assistive tech.
  await expect(partnerImpact(page)).toHaveAttribute('aria-hidden', 'true');
  await expect(partnerImpact(page)).toHaveCount(0, { timeout: IMPACT_MS + 10_000 });
  const times = await page.evaluate(() => (window as unknown as { __impact: Record<string, number> }).__impact);
  expect(times['flightShown']).toBeDefined();
  expect(times['localImpact']).toBeUndefined();
  // The Impact starts when the flight completes, not before.
  expect(times['impactShown']! - times['flightShown']!).toBeGreaterThanOrEqual(FLIGHT_MS - 100);
  // It ends on its own 2.5 s timer; a loaded machine can only make it later.
  const shownMs = times['impactGone']! - times['impactShown']!;
  expect(shownMs).toBeGreaterThanOrEqual(IMPACT_MS - 100);
  expect(shownMs).toBeLessThan(IMPACT_MS + 3000);
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
});

test('a camera stop mid-flight cancels the flight and shows no Impact', async ({ page }) => {
  await openPlaygroundWithCamera(page);
  // Throw, let Svelte render the flight (a microtask), then stop the camera in the same
  // task: no timer can run in between, so the stop is certainly mid-flight.
  const flightWasShown = await page.evaluate(async () => {
    const byText = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
    byText('Throw Fireball')?.click();
    await Promise.resolve();
    await Promise.resolve();
    const shown = document.querySelector('.stage [data-direction="outgoing"]') !== null;
    byText('Stop camera')?.click();
    return shown;
  });
  expect(flightWasShown).toBe(true);
  await expect(page.locator('.stage [data-direction="outgoing"]')).toHaveCount(0);
  // Watch past the flight's would-be landing.
  const impactSeen = await page.evaluate(
    (waitMs) =>
      new Promise<boolean>((resolve) => {
        let seen = false;
        const observer = new MutationObserver(() => {
          if (document.querySelector('[data-testid="fireball-impact"]') !== null) seen = true;
        });
        observer.observe(document.body, { subtree: true, childList: true });
        setTimeout(() => {
          observer.disconnect();
          resolve(seen || document.querySelector('[data-testid="fireball-impact"]') !== null);
        }, waitMs);
      }),
    FLIGHT_MS + 800,
  );
  expect(impactSeen).toBe(false);
});
