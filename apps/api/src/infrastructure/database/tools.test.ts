import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './client';
import {
  backupFileName,
  BUSY_MESSAGE,
  checkLiveDatabase,
  createBackupFile,
  isBusyError,
  loadToolEnv,
  runIntegrityCheck,
  ToolError,
  type BackupLabel,
} from './tools';

const require = createRequire(import.meta.url);
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

let dir: string;
let dbFile: string;
let backupDir: string;

function makeDb(file: string, rows = 3): void {
  const handle = openDatabase(file, { mode: 'create' });
  handle.sqlite.exec('CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  const insert = handle.sqlite.prepare('INSERT INTO item (name) VALUES (?)');
  for (let i = 0; i < rows; i++) insert.run(`row-${i}`);
  handle.close();
}

function countRows(file: string): number {
  const handle = openDatabase(file, { mode: 'readonly' });
  try {
    return (handle.sqlite.prepare('SELECT COUNT(*) AS n FROM item').get() as { n: number }).n;
  } finally {
    handle.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-tools-'));
  dbFile = join(dir, 'live.db');
  backupDir = join(dir, 'backups');
  mkdirSync(backupDir, { mode: 0o700 });
  makeDb(dbFile);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('loadToolEnv', () => {
  const prod = (extra: Record<string, string | undefined> = {}) => ({
    NODE_ENV: 'production',
    JOSSCHAT_DATABASE_FILE: dbFile,
    ...extra,
  });

  it('rejects a missing or unset backup directory in production, naming the variable', () => {
    expect(() => loadToolEnv(prod(), { needsBackupDir: true })).toThrow(/JOSSCHAT_BACKUP_DIR/);
    expect(() => loadToolEnv({ ...prod(), NODE_ENV: undefined }, { needsBackupDir: true })).toThrow(
      /JOSSCHAT_BACKUP_DIR/,
    );
  });

  it('rejects a relative backup directory in production', () => {
    expect(() => loadToolEnv(prod({ JOSSCHAT_BACKUP_DIR: 'backups' }), { needsBackupDir: true })).toThrow(
      /JOSSCHAT_BACKUP_DIR.*absolute/,
    );
  });

  it('rejects a missing and a non-directory backup directory in production', () => {
    expect(() =>
      loadToolEnv(prod({ JOSSCHAT_BACKUP_DIR: join(dir, 'nope') }), { needsBackupDir: true }),
    ).toThrow(/JOSSCHAT_BACKUP_DIR/);
    const notDir = join(dir, 'file.txt');
    writeFileSync(notDir, 'x');
    expect(() => loadToolEnv(prod({ JOSSCHAT_BACKUP_DIR: notDir }), { needsBackupDir: true })).toThrow(
      /JOSSCHAT_BACKUP_DIR/,
    );
  });

  it.skipIf(isRoot)('rejects an unwritable backup directory in production', () => {
    chmodSync(backupDir, 0o500);
    try {
      expect(() =>
        loadToolEnv(prod({ JOSSCHAT_BACKUP_DIR: backupDir }), { needsBackupDir: true }),
      ).toThrow(/JOSSCHAT_BACKUP_DIR/);
    } finally {
      chmodSync(backupDir, 0o700);
    }
  });

  it('accepts a valid production configuration', () => {
    const env = loadToolEnv(prod({ JOSSCHAT_BACKUP_DIR: backupDir }), { needsBackupDir: true });
    expect(env.mode).toBe('production');
    expect(env.backupDir).toBe(backupDir);
  });

  it('creates a missing development backup directory with mode 0700 (umask 0o022)', () => {
    // The built-in default lives in the repository; an explicit missing
    // directory under tmp exercises the same creation branch.
    const target = join(dir, 'dev-backups');
    const previous = process.umask(0o022);
    try {
      const env = loadToolEnv(
        { NODE_ENV: 'development', JOSSCHAT_DATABASE_FILE: dbFile, JOSSCHAT_BACKUP_DIR: target },
        { needsBackupDir: true },
      );
      expect(env.backupDir).toBe(target);
    } finally {
      process.umask(previous);
    }
    expect(statSync(target).mode & 0o777).toBe(0o700);
  });

  it('names the init command for a missing database file without creating it', () => {
    const missing = join(dir, 'missing.db');
    expect(() =>
      loadToolEnv({ NODE_ENV: 'development', JOSSCHAT_DATABASE_FILE: missing }, { needsBackupDir: false }),
    ).toThrow(/JOSSCHAT_DATABASE_FILE.*--init/);
    expect(existsSync(missing)).toBe(false);
  });
});

describe('createBackupFile', () => {
  const now = new Date('2024-01-02T03:04:05.678Z');

  it('names files josschat-<label>-<UTC stamp>.db', () => {
    expect(backupFileName('backup', now)).toBe('josschat-backup-20240102T030405678Z.db');
  });

  it('produces a verified copy while another process commits WAL writes', async () => {
    const betterSqlitePath = require.resolve('better-sqlite3');
    const script = `
      const Database = require(${JSON.stringify(betterSqlitePath)});
      const db = new Database(${JSON.stringify(dbFile)}, { timeout: 5000 });
      db.pragma('journal_mode = WAL');
      const insert = db.prepare('INSERT INTO item (name) VALUES (?)');
      const tx = db.transaction(() => { for (let i = 0; i < 20; i++) insert.run('w'); });
      console.log('ready');
      setInterval(() => { try { tx(); } catch (e) {} }, 1);
    `;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolveReady, reject) => {
        child.once('error', reject);
        child.once('exit', () => reject(new Error('writer exited early')));
        child.stdout.once('data', () => resolveReady());
      });
      await new Promise((r) => setTimeout(r, 100));
      const before = countRows(dbFile);

      let result!: ReturnType<typeof createBackupFile>;
      for (let i = 0; i < 5; i++) {
        result = createBackupFile(dbFile, backupDir, 'backup', new Date(now.getTime() + i));
        expect(runIntegrityCheck(join(backupDir, result.name)).ok).toBe(true);
        const backedUp = countRows(join(backupDir, result.name));
        expect(backedUp).toBeGreaterThanOrEqual(before);
        expect(backedUp).toBeLessThanOrEqual(countRows(dbFile));
        // Seed rows plus whole 20-row transactions only: no partial commit.
        expect((backedUp - 3) % 20).toBe(0);
      }
      expect(result.bytes).toBeGreaterThan(0);
    } finally {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
    expect(runIntegrityCheck(dbFile).ok).toBe(true);
  });

  it('creates the file with mode 0600 under umask 0o022', () => {
    const previous = process.umask(0o022);
    try {
      const { name } = createBackupFile(dbFile, backupDir, 'backup', now);
      expect(statSync(join(backupDir, name)).mode & 0o777).toBe(0o600);
      expect(countRows(join(backupDir, name))).toBe(3);
    } finally {
      process.umask(previous);
    }
  });

  it.each<BackupLabel>(['backup', 'pre-migrate', 'pre-restore'])(
    'refuses to overwrite an existing %s file and leaves it byte-identical',
    (label) => {
      const target = join(backupDir, backupFileName(label, now));
      const content = Buffer.from('precious existing content');
      writeFileSync(target, content);
      expect(() => createBackupFile(dbFile, backupDir, label, now)).toThrow(/already exists/);
      expect(readFileSync(target).equals(content)).toBe(true);
      expect(readdirSync(backupDir)).toEqual([backupFileName(label, now)]);
    },
  );

  it('VACUUM INTO via the readonly connection works and refuses an existing SQLite database', () => {
    const existing = join(dir, 'existing.db');
    makeDb(existing, 1);
    const before = readFileSync(existing);

    const source = openDatabase(dbFile, { mode: 'readonly' });
    try {
      // Same setup as vacuumInto in tools.ts (readonly sets query_only=ON).
      expect(() => source.sqlite.prepare('VACUUM INTO ?').run(join(dir, 'blocked.db'))).toThrow(/readonly/);
      source.sqlite.pragma('query_only = OFF');
      expect(() => source.sqlite.prepare('VACUUM INTO ?').run(existing)).toThrow();
      const fresh = join(dir, 'fresh.db');
      source.sqlite.prepare('VACUUM INTO ?').run(fresh);
      expect(countRows(fresh)).toBe(3);
    } finally {
      source.close();
    }
    expect(readFileSync(existing).equals(before)).toBe(true);
  });

  it('deletes only this run\'s file when the integrity check fails', () => {
    // Database whose foreign key is violated: the copy fails the check.
    const bad = join(dir, 'bad.db');
    const raw = new Database(bad);
    raw.pragma('foreign_keys = OFF');
    raw.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    raw.exec('CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))');
    raw.exec('INSERT INTO child (parent_id) VALUES (99)');
    raw.close();

    const other = join(backupDir, 'josschat-backup-20200101T000000000Z.db');
    writeFileSync(other, 'other run');
    expect(() => createBackupFile(bad, backupDir, 'backup', now)).toThrow(/integrity check and was deleted/);
    expect(readdirSync(backupDir)).toEqual(['josschat-backup-20200101T000000000Z.db']);
    expect(readFileSync(other, 'utf8')).toBe('other run');
  });
});

describe('checkLiveDatabase', () => {
  function snapshotDirs(): string[] {
    return readdirSync(tmpdir()).filter((n) => n.startsWith('josschat-check-'));
  }

  it('reports ok, leaves the live file unchanged and removes the snapshot', () => {
    const before = snapshotDirs();
    const bytes = readFileSync(dbFile);
    const result = checkLiveDatabase(dbFile);
    expect(result.ok).toBe(true);
    expect(snapshotDirs()).toEqual(before);
    expect(readFileSync(dbFile).equals(bytes)).toBe(true);
    expect(existsSync(`${dbFile}-wal`) ? statSync(`${dbFile}-wal`).size : 0).toBe(0);
  });

  it('reports a foreign-key violation as table plus count only', () => {
    const raw = new Database(dbFile);
    raw.pragma('foreign_keys = OFF');
    raw.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    raw.exec('CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id))');
    raw.exec('INSERT INTO child (parent_id) VALUES (98), (99)');
    raw.close();

    const result = checkLiveDatabase(dbFile);
    expect(result.ok).toBe(false);
    expect(result.integrityProblems).toBe(0);
    expect([...result.foreignKeyProblems]).toEqual([['child', 2]]);
  });

  it('removes the snapshot when the check throws', () => {
    const before = snapshotDirs();
    const notDb = join(dir, 'not-a-db.db');
    writeFileSync(notDb, 'this is not an sqlite database file at all, just text '.repeat(10));
    expect(() => checkLiveDatabase(notDb)).toThrow(ToolError);
    expect(snapshotDirs()).toEqual(before);
  });
});

describe('isBusyError', () => {
  it('maps a held write lock to the fixed busy message', () => {
    const holder = new Database(dbFile);
    holder.pragma('journal_mode = WAL');
    holder.exec('BEGIN IMMEDIATE');
    const second = new Database(dbFile, { timeout: 0 });
    try {
      let caught: unknown;
      try {
        second.exec('BEGIN IMMEDIATE');
      } catch (error) {
        caught = error;
      }
      expect(isBusyError(caught)).toBe(true);
      expect(isBusyError(new Error('other'))).toBe(false);
      expect(isBusyError(null)).toBe(false);
      expect(BUSY_MESSAGE).toBe('Database is busy; try again');
    } finally {
      second.close();
      holder.exec('ROLLBACK');
      holder.close();
    }
  });
});
