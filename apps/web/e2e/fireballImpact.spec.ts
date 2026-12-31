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

test('the WebGL shockwave stays circular on wide and narrow panels and clears by 800 ms', async ({ page }) => {
  await page.goto('/playground');
  const samples = await page.evaluate(async () => {
    const base = '/src/engines/render/';
    const { createThreeImpactFireBackend } = await import(base + 'impactFireBackend.ts');
    const { createImpactFireUniformValues, writeImpactFireUniforms } = await import(base + 'impactFire.ts');
    if (!document.createElement('canvas').getContext('webgl2')) return null;
    const backend = createThreeImpactFireBackend({ lost() {}, restored() {} });
    const frame = createImpactFireUniformValues();
    const canvas = document.createElement('canvas');
    canvas.width = backend.source.width;
    canvas.height = backend.source.height;
    const ctx = canvas.getContext('2d')!;
    try {
      return [0.6, 1.8].map((aspect) => {
        // At 400 ms the plasma is gone. Sample the upper arc away from the flames.
        const radius = 0.64 * (2 / 3) * (2 - 2 / 3);
        const sample = (ms: number) => {
          writeImpactFireUniforms(frame, ms, 0.27, aspect);
          backend.render(frame);
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(backend.source, 0, 0);
          return [0.65, 0.9, 2.2, 2.48].map((angle) => {
            const x = 0.5 + Math.cos(angle) * radius / Math.max(1, aspect);
            const y = 0.5 - Math.sin(angle) * radius * Math.min(1, aspect);
            return ctx.getImageData(x * canvas.width, y * canvas.height, 1, 1).data[3]!;
          });
        };
        return { wave: sample(400), clear: sample(800) };
      });
    } finally {
      backend.dispose();
    }
  });
  test.skip(samples === null, 'WebGL 2 unavailable');
  for (const { wave, clear } of samples!) {
    expect(Math.min(...wave)).toBeGreaterThan(10);
    expect(Math.max(...clear)).toBe(0);
  }
});

test('local Fireball audio decodes once and schedules the landing pair together', async ({ page }) => {
  await page.addInitScript(() => {
    const log = { decoded: 0, starts: [] as number[] };
    Object.assign(window, { fireballLog: log });
    const decode = AudioContext.prototype.decodeAudioData;
    AudioContext.prototype.decodeAudioData = async function (data) {
      const buffer = await decode.call(this, data);
      log.decoded++;
      return buffer;
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, ...args) {
      log.starts.push(when ?? 0);
      start.call(this, when, ...args);
    };
  });
  await openPlaygroundWithCamera(page);
  const log = () => page.evaluate(() =>
    (window as unknown as { fireballLog: { decoded: number; starts: number[] } }).fireballLog);
  await expect.poll(async () => (await log()).decoded).toBe(3);
  await page.getByRole('button', { name: 'Throw Fireball', exact: true }).click();
  await expect.poll(async () => (await log()).starts.length).toBe(3);
  const { starts } = await log();
  expect(starts[1]).toBeGreaterThan(starts[0]!);
  expect(starts[2]).toBe(starts[1]);
  const toggle = page.getByRole('switch', { name: 'Sound effects' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('button', { name: 'Receive Fireball', exact: true }).click();
  await expect(page.locator('section.preview [data-testid="fireball-impact"]')).toHaveCount(1);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(await log()).toEqual({ decoded: 3, starts });
  await toggle.click();
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
});
