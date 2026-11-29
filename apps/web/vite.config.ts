import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { loadEnv } from 'vite';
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

export default defineConfig(({ mode }) => {
  // Reads the root `.env` and the process environment. Prefix '' is safe here:
  // these values configure the dev server and are never exposed to client code.
  const env = loadEnv(mode, repoRoot, '');
  return {
    plugins: [svelte()],
    // Component tests mount Svelte in jsdom, which needs Svelte's browser build.
    resolve: process.env['VITEST'] ? { conditions: ['browser'] } : undefined,
    server: {
      port: 5173,
      strictPort: true,
      // Vite always accepts localhost and IP addresses; anything else must be listed.
      allowedHosts: parseAllowedHosts(env[ALLOWED_HOSTS_VAR]),
    },
    test: {
      environment: 'node',
      include: ['src/**/*.test.ts'],
      css: { include: [/tokens\.css/] },
    },
  };
});
