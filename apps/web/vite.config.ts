import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const ALLOWED_HOSTS_VAR = 'JOSSCHAT_DEV_ALLOWED_HOSTS';
// Exact hostnames only: no scheme, port, path or leading-dot subdomain wildcard.
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

/**
 * Extra hostnames the dev server accepts besides localhost (for an HTTPS
 * tunnel to a phone). Comma-separated, opt-in, empty by default.
 */
function parseAllowedHosts(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const hosts = raw
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== '');
  for (const host of hosts) {
    if (!HOSTNAME_PATTERN.test(host)) {
      throw new Error(
        `${ALLOWED_HOSTS_VAR}: "${host}" is not an exact hostname. ` +
          'List tunnel hostnames such as abc.example.com, without scheme, port or wildcard.',
      );
    }
  }
  return hosts;
}

/**
 * Short commit of the build for the opt-in RTC diagnostics header. Falls back to
 * 'unknown' when git is unavailable or the output is not a plain commit hash.
 */
function buildCommit(): string {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    return /^[0-9a-f]{7,40}$/.test(out) ? out : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Dev_Proxy target: the API_Server's loopback address. Follows the same
 * HOST/PORT variables the API reads (defaults 127.0.0.1:8787), so a changed
 * port in the root `.env` keeps both sides in sync.
 */
function apiProxyTarget(env: Record<string, string>): string {
  const host = env['HOST']?.trim() || '127.0.0.1';
  const port = env['PORT']?.trim() || '8787';
  const urlHost = host.includes(':') ? `[${host}]` : host;
  return `http://${urlHost}:${port}`;
}

/**
 * Emits the repository-root THIRD_PARTY_NOTICES.md (single source of truth)
 * into the build output as /THIRD_PARTY_NOTICES.txt, so browsers that receive
 * the bundled third-party code can read its notices. Build only; no UI link.
 */
function thirdPartyNotices(): Plugin {
  return {
    name: 'josschat-third-party-notices',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD_PARTY_NOTICES.txt',
        source: readFileSync(new URL('../../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8'),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Reads the root `.env` and the process environment. Prefix '' is safe here:
  // these values configure the dev server and are never exposed to client code.
  const env = loadEnv(mode, repoRoot, '');
  const apiTarget = apiProxyTarget(env);
  return {
    plugins: [svelte(), thirdPartyNotices()],
    define: { __JOSSCHAT_COMMIT__: JSON.stringify(buildCommit()) },
    // Component tests mount Svelte in jsdom, which needs Svelte's browser build.
    resolve: process.env['VITEST'] ? { conditions: ['browser'] } : undefined,
    server: {
      port: 5173,
      strictPort: true,
      // Vite always accepts localhost and IP addresses; anything else must be listed.
      allowedHosts: parseAllowedHosts(env[ALLOWED_HOSTS_VAR]),
      // Same-origin /api and /ws go to the API_Server. Host and Origin pass
      // through unchanged so the API's Origin check sees the browser origin;
      // xfwd adds X-Forwarded-For for the API's trusted-proxy client IP.
      proxy: {
        '^/api(?:[/?]|$)': { target: apiTarget, xfwd: true },
        '^/ws(?:[/?]|$)': { target: apiTarget, ws: true, xfwd: true },
      },
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.ts'],
      css: { include: [/tokens\.css/] },
    },
  };
});
