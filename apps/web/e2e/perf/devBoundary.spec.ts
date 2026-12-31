/**
 * M4.3 design "Benchmark_Runner": the dev-only benchmark tools are not in a
 * production build. Builds into a temporary directory and searches every
 * emitted file. The repository's root `.env` sets `NODE_ENV=development`,
 * which makes `import.meta.env.DEV` true in `vite build`; this check proves
 * the loader guard still drops the tools.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const webRoot = fileURLToPath(new URL('../../', import.meta.url));

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

test('a production build contains no benchmark tools', () => {
  test.setTimeout(120_000);
  const outDir = mkdtempSync(join(tmpdir(), 'josschat-build-'));
  try {
    execFileSync('pnpm', ['exec', 'vite', 'build', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'error'], {
      cwd: webRoot,
      stdio: 'pipe',
      timeout: 110_000,
    });
    const offenders = listFiles(outDir).filter((file) => {
      const text = readFileSync(file, 'latin1');
      return text.includes('__josschatBench') || text.includes('josschat-benchmark') || text.includes('installBenchmark');
    });
    expect(offenders).toEqual([]);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
