import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { loadConfig } from './config';
import { createLogger } from './logger';
import { isAssetPath, resolveStaticPath } from './staticFiles';

let base: string;
let root: string;

const HTML = { accept: 'text/html,application/xhtml+xml' };

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'josschat-static-')));
  root = join(base, 'dist');
  mkdirSync(join(root, 'assets'), { recursive: true });
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(root, 'index.html'), '<html>index</html>');
  writeFileSync(join(root, 'assets', 'app.js'), 'console.log(1)');
  writeFileSync(join(root, '.secret'), 'hidden');
  writeFileSync(join(base, 'outside', 'leak.txt'), 'leak');
  symlinkSync(join(base, 'outside'), join(root, 'link'));
  symlinkSync(join(base, 'outside', 'leak.txt'), join(root, 'leak.txt'));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function appFor(staticDir?: string) {
  const config = loadConfig({
    NODE_ENV: 'development',
    JOSSCHAT_DATABASE_FILE: './data/test.db',
    BETTER_AUTH_SECRET: 'a'.repeat(40),
    JOSSCHAT_ALLOWED_ORIGINS: 'http://localhost:5173',
    JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
  });
  const logger = createLogger({ sink: () => undefined });
  return createApp({ config, logger, ...(staticDir === undefined ? {} : { staticDir }) });
}

describe('serveStatic (render-blueprint R4.3-R4.8)', () => {
  it('serves an existing file, and HEAD without a body', async () => {
    const app = appFor(root);
    const response = await app.request('/assets/app.js');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('console.log(1)');
    expect(response.headers.get('content-type')).toContain('javascript');
    const head = await app.request('/assets/app.js', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('falls back to index.html for a navigation request', async () => {
    const app = appFor(root);
    for (const path of ['/', '/lobby', '/a/b']) {
      const response = await app.request(path, { headers: HTML });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<html>index</html>');
    }
  });

  it('returns 404 for a non-navigation request without text/html', async () => {
    expect((await appFor(root).request('/lobby')).status).toBe(404);
  });

  it('returns 404 for a missing asset, never index.html', async () => {
    const app = appFor(root);
    for (const path of ['/missing.js', '/assets/missing', '/models/x', '/assets/']) {
      const response = await app.request(path, { headers: HTML });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('index');
    }
  });

  it('never serves index.html for /api/* and /ws, and keeps the JSON 404', async () => {
    const app = appFor(root);
    for (const path of ['/api/nothing', '/ws', '/ws/x']) {
      const response = await app.request(path, { headers: HTML });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not-found' });
    }
  });

  it('passes non-GET requests through to the existing handlers', async () => {
    const response = await appFor(root).request('/lobby', { method: 'POST', headers: HTML });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not-found' });
  });

  it.each([
    '/%2e%2e/outside/leak.txt',
    '/assets%2findex.html',
    '/assets%5cindex.html',
    '/index.html%00',
    '/.secret',
    '/assets/.hidden',
    '/link/leak.txt',
    '/link',
    '/leak.txt',
    '/%zz',
  ])('returns 404 for unsafe path %s', async (path) => {
    const response = await appFor(root).request(path, { headers: HTML });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('leak');
  });

  it('behaves as before without staticDir', async () => {
    const app = appFor();
    expect((await app.request('/assets/app.js')).status).toBe(404);
    expect((await app.request('/lobby', { headers: HTML })).status).toBe(404);
    expect((await app.request('/healthz')).status).toBe(200);
  });
});

describe('resolveStaticPath / isAssetPath', () => {
  it('resolves a regular file to its real path', () => {
    expect(resolveStaticPath(root, '/assets/app.js')).toBe(join(root, 'assets', 'app.js'));
  });

  // The WHATWG URL parser rewrites `%2E%2E` and `\` before a request reaches the app,
  // so those raw forms are checked on the resolver directly.
  it.each(['/assets/%2E%2E/index.html', '/assets\\app.js', '/assets/%2e%2e%2findex.html'])(
    'returns null for raw form %s',
    (path) => {
      expect(resolveStaticPath(root, path)).toBeNull();
    },
  );

  it.each(['/../outside/leak.txt', '/assets/../index.html', '/a\\b', '/a\0b', '/.secret', '/link/leak.txt', '/leak.txt', '/assets', '/missing'])(
    'returns null for %j',
    (path) => {
      expect(resolveStaticPath(root, path)).toBeNull();
    },
  );

  it('classifies asset paths', () => {
    expect(isAssetPath('/a.js')).toBe(true);
    expect(isAssetPath('/assets/x')).toBe(true);
    expect(isAssetPath('/models/x')).toBe(true);
    expect(isAssetPath('/lobby')).toBe(false);
    expect(isAssetPath('/')).toBe(false);
  });
});
