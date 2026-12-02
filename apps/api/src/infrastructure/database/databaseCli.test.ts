import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireExclusive, acquireShared } from '../lockFile';
import { run as runBackup } from './backupCli';
import { run as runCheck } from './checkCli';
import { openDatabase } from './client';
import { INIT_COMMAND, runMigrations } from './migrate';
import { run as runPrune } from './pruneCli';
import { session, verification } from './schema';
import { BUSY_MESSAGE } from './tools';

const NOW = new Date('2025-06-15T12:00:00.000Z');

let dir: string;
let dbFile: string;
let backupDir: string;
let out: string[];
let err: string[];

const sink = () => ({ out: (m: string) => void out.push(m), err: (m: string) => void err.push(m) });
const env = () => ({ NODE_ENV: 'development', JOSSCHAT_DATABASE_FILE: dbFile, JOSSCHAT_BACKUP_DIR: backupDir });
const allOutput = () => [...out, ...err].join('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-dbcli-'));
  dbFile = join(dir, 'test.db');
  backupDir = join(dir, 'backups');
  mkdirSync(backupDir);
  out = [];
  err = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function migratedDatabase(): void {
  const handle = openDatabase(dbFile, { mode: 'create' });
  runMigrations(handle.db);
  handle.close();
}

function makeNewer(): void {
  const handle = openDatabase(dbFile, { mode: 'existing' });
  handle.sqlite.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run('x', 9_999_999_999_999);
  handle.close();
}

function expectPathFree(): void {
  const text = allOutput();
  expect(text).not.toContain(dir);
  expect(text).not.toContain(tmpdir());
}

describe.each([
  ['db:backup', runBackup],
  ['db:check', runCheck],
  ['db:prune', runPrune],
] as const)('%s shared behavior', (_name, run) => {
  it('exits 2 on arguments', () => {
    migratedDatabase();
    expect(run(['--x'], env(), sink())).toBe(2);
  });

  it('exits 1 on a missing database file, creates nothing, path-free', () => {
    expect(run([], env(), sink())).toBe(1);
    expect(existsSync(dbFile)).toBe(false);
    expect(allOutput()).toContain(INIT_COMMAND);
    expectPathFree();
  });

  it('exits 1 on a newer schema and names no path', () => {
    migratedDatabase();
    makeNewer();
    expect(run([], env(), sink())).toBe(1);
    expect(err.join('\n')).toContain('newer than the code');
    expectPathFree();
  });
  it('is refused while an exclusive lock exists, names the lock file only, and leaves no lock behind', () => {
    migratedDatabase();
    const exclusive = acquireExclusive(dbFile, 'migrate');
    expect(run([], env(), sink())).toBe(1);
    expect(err.join('\n')).toContain('test.db.lock');
    expectPathFree();
    exclusive.release();
    expect(run([], env(), sink())).toBe(0);
    expect(existsSync(`${dbFile}.lock`)).toBe(false);
    expect(readdirSync(`${dbFile}.locks`)).toEqual([]);
  });
  it('runs alongside a shared holder', () => {
    migratedDatabase();
    const api = acquireShared(dbFile, 'api');
    expect(run([], env(), sink())).toBe(0);
    api.release();
  });
});

describe('db:backup', () => {
  it('exits 0 and prints file name, size and check result without paths', () => {
    migratedDatabase();
    expect(runBackup([], env(), { ...sink(), now: () => NOW })).toBe(0);
    const files = readdirSync(backupDir);
    expect(files).toEqual(['josschat-backup-20250615T120000000Z.db']);
    const text = out.join('\n');
    expect(text).toContain(files[0]!);
    expect(text).toMatch(/Size: \d+ bytes/);
    expect(text).toContain('Integrity check: OK');
    expectPathFree();
  });

  it('exits 1 when the backup target already exists and keeps it', () => {
    migratedDatabase();
    expect(runBackup([], env(), { ...sink(), now: () => NOW })).toBe(0);
    expect(runBackup([], env(), { ...sink(), now: () => NOW })).toBe(1);
    expect(readdirSync(backupDir)).toHaveLength(1);
    expectPathFree();
  });

  it('prints the busy message on SQLITE_BUSY', () => {
    migratedDatabase();
    const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const open = () => {
      throw busy;
    };
    expect(runBackup([], env(), { ...sink(), openDatabase: open })).toBe(1);
    expect(err).toEqual([BUSY_MESSAGE]);
  });
});

describe('db:check', () => {
  it('exits 0 and prints OK for a healthy database', () => {
    migratedDatabase();
    expect(runCheck([], env(), sink())).toBe(0);
    expect(out).toEqual(['OK']);
    expectPathFree();
  });

  it('exits 1 and prints per-table counts for foreign key violations, no row data', () => {
    migratedDatabase();
    const handle = openDatabase(dbFile, { mode: 'existing' });
    handle.sqlite.pragma('foreign_keys = OFF');
    handle.db
      .insert(session)
      .values({ id: 'orphan-secret-id', token: 'secret-token', expiresAt: NOW, updatedAt: NOW, userId: 'no-such-user' })
      .run();
    handle.close();

    expect(runCheck([], env(), sink())).toBe(1);
    const text = err.join('\n');
    expect(text).toContain('foreign key violations in session: 1');
    expect(text).not.toContain('secret');
    expectPathFree();
  });
});

describe('db:prune', () => {
  it('exits 0 and prints deleted counts per table', () => {
    migratedDatabase();
    const handle = openDatabase(dbFile, { mode: 'existing' });
    handle.db
      .insert(verification)
      .values({ id: 'v1', identifier: 'i', value: 'v', expiresAt: new Date(NOW.getTime() - 1) })
      .run();
    handle.close();

    expect(runPrune([], env(), { ...sink(), now: () => NOW })).toBe(0);
    expect(out).toEqual(['Pruned session: 0', 'Pruned verification: 1']);
    expectPathFree();
  });
});
