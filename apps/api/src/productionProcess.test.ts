import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './infrastructure/database/client';
import { runMigrations } from './infrastructure/database/migrate';

const here = dirname(fileURLToPath(import.meta.url));
const entry = resolve(here, 'index.ts');
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-prodproc-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolveConnect) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolveConnect(true);
    });
    socket.once('error', () => resolveConnect(false));
  });
}

async function waitFor(check: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting for condition');
}

describe('API process without a .env file load (production commands)', () => {
  it('ignores a .env file in its working directory and exits 0 on SIGTERM, removing its lock file', async () => {
    const dbFile = join(dir, 'app.db');
    const h = openDatabase(dbFile, { mode: 'create' });
    runMigrations(h.db);
    h.close();

    // The sentinel makes the config invalid if anything reads this file.
    writeFileSync(join(dir, '.env'), 'JOSSCHAT_TURN_URLS=sentinel-not-a-turn-url\n');

    const port = await freePort();
    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'] ?? '',
      NODE_ENV: 'test',
      JOSSCHAT_DATABASE_FILE: dbFile,
      BETTER_AUTH_SECRET: 'x'.repeat(48),
      JOSSCHAT_ALLOWED_ORIGINS: 'http://localhost:5173',
      JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
      HOST: '127.0.0.1',
      PORT: String(port),
    };
    const child = spawn(process.execPath, ['--import', tsxLoader, entry], { cwd: dir, env });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
      child.once('exit', (code, signal) => done({ code, signal })),
    );

    try {
      const holder = join(`${dbFile}.locks`, 'api.json');
      await waitFor(async () => existsSync(holder) && (await canConnect(port)), 30_000);
      expect(readFileSync(holder, 'utf8')).toContain('"command":"api"');

      child.kill('SIGTERM');
      const result = await exited;
      expect(result).toEqual({ code: 0, signal: null });
      expect(existsSync(holder)).toBe(false);
      expect(output).not.toContain('sentinel-not-a-turn-url');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 60_000);
});
