import { defineConfig, devices } from '@playwright/test';

/**
 * M4.3 synthetic performance specs (`pnpm --filter @josschat/web test:perf`).
 * Not part of `test:e2e`: the default config ignores `e2e/perf/`.
 *
 * Every run here is a SYNTHETIC_RUN: headless Chromium, software WebGL and
 * Chromium's FAKE camera (a generated test pattern with no hand or face).
 * Results check measurement wiring and give synthetic numbers only; they are
 * never Device_Runs and never stand in for the Reference_Device.
 *
 * The camera-rate projects set the FAKE camera's frame rate with the
 * `fps=` option of `--use-fake-device-for-media-stream`.
 */
const PORT = 5173;
const BASE_URL = `http://localhost:${PORT}`;

function fakeCamera(fps: number | null): string[] {
  return [
    fps === null ? '--use-fake-device-for-media-stream' : `--use-fake-device-for-media-stream=fps=${fps}`,
    // FAKE permission prompt: auto-accepts; these specs never test denial.
    '--use-fake-ui-for-media-stream',
    // Unquantized `performance.memory`, for the heap checks.
    '--enable-precise-memory-info',
  ];
}

function cameraRateProject(fps: number) {
  return {
    name: `perf-fake-camera-${fps}fps`,
    testMatch: 'cameraFps.spec.ts',
    metadata: { fps },
    use: { ...devices['Desktop Chrome'], channel: 'chromium', permissions: ['camera'], launchOptions: { args: fakeCamera(fps) } },
  };
}

export default defineConfig({
  testDir: './e2e/perf',
  testMatch: '**/*.spec.ts',
  outputDir: './test-results/perf',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: { baseURL: BASE_URL, trace: 'retain-on-failure' },
  projects: [
    cameraRateProject(15),
    cameraRateProject(20),
    cameraRateProject(30),
    {
      name: 'perf-synthetic',
      testIgnore: 'cameraFps.spec.ts',
      use: { ...devices['Desktop Chrome'], channel: 'chromium', permissions: ['camera'], launchOptions: { args: fakeCamera(30) } },
    },
  ],
  webServer: {
    command: `pnpm exec vite --port ${PORT} --strictPort --mode development`,
    url: BASE_URL,
    reuseExistingServer: !process.env['CI'],
    timeout: 60_000,
  },
});
