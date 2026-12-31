/**
 * Shared helpers for the M4.3 SYNTHETIC performance specs. Everything here
 * drives the real app in headless Chromium with the FAKE camera; nothing
 * here is a Device_Run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page, type TestInfo } from '@playwright/test';
import type { BenchmarkApi } from '../../src/dev/benchmark/install';
import type { BenchmarkOptions, BenchmarkResult } from '../../src/dev/benchmark/runner';
import type { DiagnosticsSnapshot } from '../../src/engines/diagnostics/diagnosticsCollector';

declare global {
  interface Window {
    __josschatBench?: BenchmarkApi;
  }
}

/** SIMULATED model-load failure: aborts every WASM and model request, for specs that need no tracking. */
export async function blockModelAssets(page: Page): Promise<void> {
  await page.route('**/models/**', (route) => route.abort('failed'));
}

export async function waitForBench(page: Page): Promise<void> {
  await page.waitForFunction(() => typeof window.__josschatBench === 'object', null, { timeout: 20_000 });
}

/** Opens the guest Playground and starts the FAKE camera. */
export async function startPlaygroundCamera(page: Page): Promise<void> {
  await page.goto('/playground');
  await waitForBench(page);
  await cameraRegion(page).getByRole('button', { name: 'Start camera' }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
}

export function cameraRegion(page: Page) {
  return page.getByRole('region', { name: 'Camera', exact: true });
}

/**
 * Opens the guest Home_View (no API in this run, so the session lookup fails
 * and Home falls back to guest mode), turns Gesture tracking off and starts
 * the FAKE camera: the camera-only scenario.
 */
export async function startHomeCameraOnly(page: Page): Promise<void> {
  await page.goto('/');
  await waitForBench(page);
  await page.getByRole('button', { name: 'Turn camera on', exact: true }).click();
  // The camera state line and the tracking switch are in Settings.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByTestId('camera-state')).toHaveText('Active');
  const tracking = page.getByTestId('gesture-tracking-switch');
  if ((await tracking.getAttribute('aria-checked')) === 'true') await tracking.click();
  await expect(tracking).toHaveAttribute('aria-checked', 'false');
  await page.getByRole('button', { name: 'Close settings' }).click();
}

export function readSnapshot(page: Page): Promise<DiagnosticsSnapshot> {
  return page.evaluate(() => window.__josschatBench!.snapshot());
}

export function runBench(page: Page, options: BenchmarkOptions): Promise<BenchmarkResult> {
  return page.evaluate((o) => window.__josschatBench!.run({ ...o, download: false }), options);
}

/** Writes a SYNTHETIC result next to the other perf artifacts and attaches it to the report. */
export async function saveResult(testInfo: TestInfo, name: string, data: unknown): Promise<void> {
  const dir = join(testInfo.project.outputDir, 'results');
  mkdirSync(dir, { recursive: true });
  const body = `${JSON.stringify(data, null, 2)}\n`;
  writeFileSync(join(dir, `${name}.json`), body);
  await testInfo.attach(name, { body, contentType: 'application/json' });
}

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
}
