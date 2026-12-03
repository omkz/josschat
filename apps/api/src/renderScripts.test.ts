import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoScripts = resolve(here, '../../../scripts');

let repo: string; // temp copy of the repository layout the scripts expect
let bin: string; // stub pnpm, node and corepack
let log: string;
let data: string;

function stub(name: string, body: string): void {
  const path = join(bin, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'josschat-render-'));
  bin = join(repo, 'stubbin');
  log = join(repo, 'calls.log');
  data = join(repo, 'data');
  mkdirSync(bin);
  mkdirSync(join(repo, 'scripts'));
  mkdirSync(join(repo, 'apps/api'), { recursive: true });
  mkdirSync(data);
  for (const name of ['render-build.sh', 'render-start.sh']) {
    writeFileSync(join(repo, 'scripts', name), readFileSync(join(repoScripts, name)), { mode: 0o755 });
  }
  stub('corepack', 'exit 0');
  stub(
    'pnpm',
    [
      'if [[ "$1" == "--version" ]]; then echo "${STUB_PNPM_VERSION:-11.5.3}"; exit 0; fi',
      'echo "pnpm $*" >> "$STUB_LOG"',
      'echo "origins=${JOSSCHAT_ALLOWED_ORIGINS-<unset>}" >> "$STUB_LOG"',
      'echo "foreign-stale=${JOSSCHAT_LOCK_FOREIGN_HOST_STALE-<unset>}" >> "$STUB_LOG"',
      'if [[ -n "${STUB_FAIL_ON:-}" && "$*" == *"$STUB_FAIL_ON"* ]]; then exit 7; fi',
      'exit 0',
    ].join('\n'),
  );
  stub(
    'node',
    [
      'echo "node $*" >> "$STUB_LOG"',
      'echo "node-cwd=$PWD host=${HOST-<unset>} static=${JOSSCHAT_STATIC_DIR-<unset>} origins=${JOSSCHAT_ALLOWED_ORIGINS-<unset>}" >> "$STUB_LOG"',
      'exit 0',
    ].join('\n'),
  );
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

function run(script: string, extra: Record<string, string> = {}, drop: string[] = []) {
  const env: Record<string, string> = {
    PATH: `${bin}:/usr/bin:/bin`,
    STUB_LOG: log,
    JOSSCHAT_DATABASE_FILE: join(data, 'josschat.db'),
    JOSSCHAT_BACKUP_DIR: join(data, 'backups'),
    ...extra,
  };
  for (const key of drop) delete env[key];
  return spawnSync('bash', [join(repo, 'scripts', script)], { env, encoding: 'utf8' });
}

const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');

describe('render-start.sh', () => {
  it('initializes a missing database, creates the backup directory and execs node from apps/api', () => {
    const result = run('render-start.sh', { RENDER_EXTERNAL_URL: 'https://x.onrender.com' });
    expect(result.status).toBe(0);
    expect(calls()).toContain('pnpm --filter @josschat/api db:migrate:prod --init');
    expect(statSync(join(data, 'backups')).isDirectory()).toBe(true);
    expect(calls()).toContain('node --import tsx src/index.ts');
    expect(calls()).toContain(`node-cwd=${join(repo, 'apps/api')} host=0.0.0.0 static=${join(repo, 'apps/web/dist')}`);
  });

  it('migrates without --init when the database exists', () => {
    writeFileSync(join(data, 'josschat.db'), '');
    const result = run('render-start.sh', { RENDER_EXTERNAL_URL: 'https://x.onrender.com' });
    expect(result.status).toBe(0);
    expect(calls()).toContain('db:migrate:prod\n');
    expect(calls()).not.toContain('--init');
    expect(calls()).toContain('node --import tsx');
  });

  it('sets the foreign-host lock opt-in for the migrate step', () => {
    writeFileSync(join(data, 'josschat.db'), '');
    run('render-start.sh', { RENDER_EXTERNAL_URL: 'https://x.onrender.com' });
    expect(calls()).toContain('foreign-stale=1');
    expect(calls()).not.toContain('foreign-stale=<unset>');
  });

  it('never starts the API when the migration fails', () => {
    const result = run('render-start.sh', { RENDER_EXTERNAL_URL: 'https://x.onrender.com', STUB_FAIL_ON: 'db:migrate:prod' });
    expect(result.status).not.toBe(0);
    expect(calls()).not.toContain('node ');
  });

  describe('origin mapping', () => {
    const render = 'https://x.onrender.com';
    it('maps RENDER_EXTERNAL_URL when the origin is unset', () => {
      run('render-start.sh', { RENDER_EXTERNAL_URL: render });
      expect(calls()).toContain(`origins=${render}`);
      expect(calls()).not.toContain('origins=<unset>');
    });
    it('maps RENDER_EXTERNAL_URL when the origin is blank', () => {
      run('render-start.sh', { RENDER_EXTERNAL_URL: render, JOSSCHAT_ALLOWED_ORIGINS: '  ' });
      expect(calls()).toContain(`origins=${render}`);
    });
    it('keeps an explicit origin', () => {
      run('render-start.sh', { RENDER_EXTERNAL_URL: render, JOSSCHAT_ALLOWED_ORIGINS: 'https://chat.example.com' });
      expect(calls()).toContain('origins=https://chat.example.com');
      expect(calls()).not.toContain(render);
    });
    it('exports nothing when both are missing or blank', () => {
      expect(run('render-start.sh').status).toBe(0);
      expect(calls()).toContain('origins=<unset>');
      rmSync(log);
      run('render-start.sh', { RENDER_EXTERNAL_URL: ' ', JOSSCHAT_ALLOWED_ORIGINS: '' });
      expect(calls()).not.toContain('onrender');
      expect(calls()).toMatch(/origins=\s*\n/);
    });
  });

  it('deletes no lock file, with or without a failing migration', () => {
    const locks = join(data, 'josschat.db.locks');
    mkdirSync(locks);
    for (const name of ['api.json', 'admin.json']) writeFileSync(join(locks, name), '{"pid":1}');
    run('render-start.sh', { RENDER_EXTERNAL_URL: 'https://x.onrender.com' });
    run('render-start.sh', { RENDER_EXTERNAL_URL: 'https://x.onrender.com', STUB_FAIL_ON: 'db:migrate:prod' });
    for (const name of ['api.json', 'admin.json']) {
      expect(readFileSync(join(locks, name), 'utf8')).toBe('{"pid":1}');
    }
  });

  it('fails when the database or backup variables are missing', () => {
    expect(run('render-start.sh', {}, ['JOSSCHAT_DATABASE_FILE']).status).not.toBe(0);
    expect(run('render-start.sh', {}, ['JOSSCHAT_BACKUP_DIR']).status).not.toBe(0);
    expect(calls()).not.toContain('node ');
  });
});

describe('render-build.sh', () => {
  it('runs install, setup:models and build in order and touches no data directory', () => {
    const result = run('render-build.sh');
    expect(result.status).toBe(0);
    const lines = calls().split('\n').filter((l) => l.startsWith('pnpm '));
    expect(lines).toEqual(['pnpm install --frozen-lockfile --prod=false', 'pnpm setup:models', 'pnpm build']);
    expect(existsSync(join(data, 'backups'))).toBe(false);
  });

  it('stops before the frontend build when setup:models fails', () => {
    const result = run('render-build.sh', { STUB_FAIL_ON: 'setup:models' });
    expect(result.status).not.toBe(0);
    expect(calls()).toContain('pnpm setup:models');
    expect(calls()).not.toContain('pnpm build');
  });

  it('exits before installing when the pnpm version differs', () => {
    const result = run('render-build.sh', { STUB_PNPM_VERSION: '10.0.0' });
    expect(result.status).toBe(1);
    expect(calls()).toBe('');
  });
});
