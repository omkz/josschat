import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Text-level check of the Blueprint. No YAML parser by design (Requirement 8.1, 8.5).
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const blueprint = readFileSync(resolve(root, 'render.yaml'), 'utf8');
const buildScript = readFileSync(resolve(root, 'scripts/render-build.sh'), 'utf8');
const rootPackage = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
  packageManager: string;
  engines: { node: string };
};

// Comment-free lines, so explanatory comments never satisfy or break an assertion.
const lines = blueprint
  .split('\n')
  .map((line) => line.replace(/\s+#.*$/, '').trimEnd())
  .filter((line) => line.trim() !== '' && !line.trim().startsWith('#'));
const code = lines.join('\n');

function envValue(key: string): string | undefined {
  const index = lines.findIndex((line) => line.trim() === `- key: ${key}`);
  if (index < 0) return undefined;
  return lines[index + 1]?.trim();
}

describe('render.yaml', () => {
  it('defines exactly one web service with the fixed topology (1.1)', () => {
    expect(code.match(/^\s*- type:/gm)).toHaveLength(1);
    expect(code).toMatch(/^\s*- type: web$/m);
    for (const line of ['runtime: node', 'name: josschat', 'region: singapore', 'plan: starter', 'numInstances: 1']) {
      expect(lines.map((l) => l.trim())).toContain(line);
    }
  });

  it('defines one 1 GB disk at /var/data and no extra resources (1.2)', () => {
    expect(code.match(/^\s*disk:$/gm)).toHaveLength(1);
    expect(code).toMatch(/^\s*mountPath: \/var\/data$/m);
    expect(code).toMatch(/^\s*sizeGB: 1$/m);
    for (const forbidden of [
      'preDeployCommand',
      'scaling',
      'databases:',
      'keyvalue',
      'type: worker',
      'type: cron',
      'type: pserv',
      'type: redis',
      'maxInstances',
      'minInstances',
    ]) {
      expect(code).not.toContain(forbidden);
    }
    expect(code.match(/^services:$/gm)).toHaveLength(1);
  });

  it('sets the health check path and the committed scripts (1.3, 2.2)', () => {
    expect(code).toMatch(/^\s*healthCheckPath: \/healthz$/m);
    expect(code).toMatch(/^\s*buildCommand: \.\/scripts\/render-build\.sh$/m);
    expect(code).toMatch(/^\s*startCommand: \.\/scripts\/render-start\.sh$/m);
  });

  it('sets the fixed environment values and an exact Node.js version (1.4)', () => {
    expect(envValue('NODE_ENV')).toBe('value: production');
    expect(envValue('JOSSCHAT_DATABASE_FILE')).toBe('value: /var/data/josschat.db');
    expect(envValue('JOSSCHAT_BACKUP_DIR')).toBe('value: /var/data/backups');
    const nodeVersion = /^value: (\d+)\.(\d+)\.(\d+)$/.exec(envValue('NODE_VERSION') ?? '');
    expect(nodeVersion).not.toBeNull();
    const [major, minor] = [Number(nodeVersion![1]), Number(nodeVersion![2])];
    expect(rootPackage.engines.node).toBe('>=22.12.0');
    expect(major > 22 || (major === 22 && minor >= 12)).toBe(true);
  });

  it('generates the auth secret and syncs the STUN list from the dashboard (1.5)', () => {
    expect(envValue('BETTER_AUTH_SECRET')).toBe('generateValue: true');
    expect(envValue('JOSSCHAT_STUN_URLS')).toBe('sync: false');
  });

  it('declares no excluded variable and no literal secret (1.6)', () => {
    for (const key of [
      'JOSSCHAT_TURN_URLS',
      'JOSSCHAT_TURN_SHARED_SECRET',
      'JOSSCHAT_TRUSTED_PROXIES',
      'JOSSCHAT_ALLOWED_ORIGINS',
      'JOSSCHAT_DEV_ALLOWED_HOSTS',
    ]) {
      expect(blueprint).not.toContain(key);
    }
    const keys = [...code.matchAll(/^\s*- key: (\S+)$/gm)].map((m) => m[1]);
    expect(keys.sort()).toEqual(
      [
        'BETTER_AUTH_SECRET',
        'CLOUDFLARE_TURN_KEY_API_TOKEN',
        'CLOUDFLARE_TURN_KEY_ID',
        'JOSSCHAT_BACKUP_DIR',
        'JOSSCHAT_DATABASE_FILE',
        'JOSSCHAT_STUN_URLS',
        'NODE_ENV',
        'NODE_VERSION',
      ].sort(),
    );
    // The Cloudflare TURN variables are dashboard-only (`sync: false`), with no value.
    expect(envValue('CLOUDFLARE_TURN_KEY_ID')).toBe('sync: false');
    expect(envValue('CLOUDFLARE_TURN_KEY_API_TOKEN')).toBe('sync: false');
    const withoutCloudflareKeys = code.replace(/^\s*- key: CLOUDFLARE_TURN_KEY_API_TOKEN$/m, '');
    expect(withoutCloudflareKeys).not.toMatch(/(?:password|token)/i);
    // Only BETTER_AUTH_SECRET may mention "secret", and only by key name.
    expect(code.match(/secret/gi)?.length ?? 0).toBe(1);
  });
});

describe('render build script', () => {
  it('pins pnpm to the packageManager version (2.1)', () => {
    const pinned = /^pnpm@(\d+\.\d+\.\d+)$/.exec(rootPackage.packageManager)?.[1];
    expect(pinned).toBe('11.5.3');
    expect(buildScript).toContain(`PNPM_VERSION="${pinned}"`);
  });

  it('installs, fetches models, then builds, in that order (2.2)', () => {
    const install = buildScript.indexOf('pnpm install --frozen-lockfile --prod=false');
    const models = buildScript.indexOf('pnpm setup:models');
    const build = buildScript.indexOf('pnpm build');
    expect(install).toBeGreaterThan(-1);
    expect(models).toBeGreaterThan(install);
    expect(build).toBeGreaterThan(models);
  });
});
