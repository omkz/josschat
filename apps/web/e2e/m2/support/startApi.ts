/**
 * Playwright `webServer` command for the M2 e2e project (Requirement 17.7).
 *
 * Creates and migrates a fresh SQLite database in the per-run temp directory
 * through `db:migrate --init`, then starts the real API_Server (`apps/api/src/index.ts`) on
 * loopback with the e2e environment from `environment.ts`. On SIGTERM/SIGINT
 * it stops the API and deletes the temp directory.
 *
 * Run with the API package's tsx: `apps/api/node_modules/.bin/tsx e2e/m2/support/startApi.ts`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { API_DIR, TSX_BIN, apiEnvironment, e2eTempDir } from './environment';

const env = { ...process.env, ...apiEnvironment() };
const tempDir = e2eTempDir();

function cleanup(): void {
  rmSync(tempDir, { recursive: true, force: true });
}

const migration = spawnSync(TSX_BIN, ['src/infrastructure/database/migrateCli.ts', '--init'], {
  cwd: API_DIR,
  env,
  stdio: 'inherit',
});
if (migration.status !== 0) {
  console.error('e2e: database migration failed');
  cleanup();
  process.exit(1);
}

const api = spawn(TSX_BIN, ['src/index.ts'], { cwd: API_DIR, env, stdio: 'inherit' });

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  if (api.exitCode === null) api.kill('SIGTERM');
  else finish(api.exitCode);
}
function finish(code: number | null): void {
  cleanup();
  process.exit(code ?? 0);
}

api.on('exit', (code) => {
  if (!stopping) console.error('e2e: API_Server exited unexpectedly');
  finish(stopping ? 0 : (code ?? 1));
});
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
