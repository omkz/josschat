/**
 * Shared environment of the M2 two-browser e2e project (Requirements 17.7, 17.8).
 *
 * `playwright.config.ts` calls `ensureE2eRunEnvironment()` once in the runner
 * process. It creates a temporary directory for the SQLite database and a
 * random Better Auth secret, and stores both in `process.env`, so Playwright
 * workers (which inherit the runner's environment) and the operator-script
 * fixture use the same values. Nothing here prints the secret.
 *
 * The API_Server runs in development mode on loopback, allows only the
 * dedicated Vite dev origin and gets a STUN URL that points at an unused
 * loopback port: both browsers run on the same machine, so host candidates
 * are enough and no external STUN or TURN server is contacted.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Dedicated ports, so a running `pnpm dev` (5173 / 8787) is never reused. */
export const M2_WEB_PORT = 5183;
export const M2_API_PORT = 8797;
export const M2_WEB_ORIGIN = `http://localhost:${M2_WEB_PORT}`;
export const M2_API_URL = `http://127.0.0.1:${M2_API_PORT}`;

export const API_DIR = fileURLToPath(new URL('../../../../api', import.meta.url));
export const TSX_BIN = join(API_DIR, 'node_modules', '.bin', 'tsx');

const TMP_DIR_VAR = 'JOSSCHAT_E2E_TMP_DIR';
const SECRET_VAR = 'JOSSCHAT_E2E_AUTH_SECRET';

/** Creates the per-run temp directory and secret once; later calls reuse them. */
export function ensureE2eRunEnvironment(): void {
  if (!process.env[TMP_DIR_VAR]) {
    process.env[TMP_DIR_VAR] = mkdtempSync(join(tmpdir(), 'josschat-e2e-'));
  }
  if (!process.env[SECRET_VAR]) {
    process.env[SECRET_VAR] = randomBytes(32).toString('base64url');
  }
}

export function e2eTempDir(): string {
  const dir = process.env[TMP_DIR_VAR];
  if (!dir) throw new Error(`${TMP_DIR_VAR} is not set; run through playwright.config.ts`);
  return dir;
}

/** Environment for the API_Server, migrations and the operator script. */
export function apiEnvironment(): Record<string, string> {
  const secret = process.env[SECRET_VAR];
  if (!secret) throw new Error(`${SECRET_VAR} is not set; run through playwright.config.ts`);
  return {
    NODE_ENV: 'development',
    JOSSCHAT_DATABASE_FILE: join(e2eTempDir(), 'e2e.sqlite'),
    BETTER_AUTH_SECRET: secret,
    JOSSCHAT_ALLOWED_ORIGINS: M2_WEB_ORIGIN,
    JOSSCHAT_DEV_ALLOWED_HOSTS: '',
    JOSSCHAT_TRUSTED_PROXIES: '',
    // Unused loopback port: no external STUN traffic; loopback host candidates connect.
    JOSSCHAT_STUN_URLS: 'stun:127.0.0.1:3478',
    // No TURN in e2e.
    JOSSCHAT_TURN_URLS: '',
    JOSSCHAT_TURN_SHARED_SECRET: '',
    HOST: '127.0.0.1',
    PORT: String(M2_API_PORT),
  };
}
