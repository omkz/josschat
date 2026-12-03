import { cpSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireShared } from '../lockFile';
import { openDatabase } from './client';
import { INIT_COMMAND, MIGRATIONS_FOLDER, runMigrations } from './migrate';
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE, run } from './migrateCli';
import { findPendingMigrations } from './pendingMigrations';

let dir: string;
let dbFile: string;
let backupDir: string;
let out: string[];
let err: string[];

const sink = () => ({ out: (m: string) => void out.push(m), err: (m: string) => void err.push(m) });
const env = (extra: Record<string, string> = {}) => ({
  NODE_ENV: 'development',
  JOSSCHAT_BACKUP_DIR: backupDir,
  JOSSCHAT_DATABASE_FILE: dbFile,
  ...extra,
});
const allOutput = () => [...out, ...err].join('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-migratecli-'));
  dbFile = join(dir, 'test.db');
  backupDir = join(dir, 'backups');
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

/** Copy of the migrations folder with one extra pending migration. */
function folderWithExtraMigration(): string {
  const folder = join(dir, 'drizzle');
  cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
  const journalFile = join(folder, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as {
    entries: { idx: number; when: number; tag: string }[];
  };
  const last = journal.entries[journal.entries.length - 1]!;
  journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag: '9999_test_extra' });
  writeFileSync(journalFile, JSON.stringify(journal));
  writeFileSync(join(folder, '9999_test_extra.sql'), 'CREATE TABLE extra_t (id integer);\n');
  return folder;
}

describe('migrateCli run', () => {
  it('exits 2 on unknown or repeated arguments', () => {
    expect(run(['--force'], env(), sink())).toBe(EXIT_USAGE);
    expect(run(['--init', '--init'], env(), sink())).toBe(EXIT_USAGE);
    expect(existsSync(dbFile)).toBe(false);
  });

  it('exits 1 when JOSSCHAT_DATABASE_FILE is missing or relative in production', () => {
    expect(run([], { NODE_ENV: 'development' }, sink())).toBe(EXIT_FAILURE);
    expect(err.join('\n')).toContain('JOSSCHAT_DATABASE_FILE');
    err = [];
    expect(run([], { NODE_ENV: 'production', JOSSCHAT_DATABASE_FILE: 'rel.db' }, sink())).toBe(EXIT_FAILURE);
    expect(err.join('\n')).toContain('absolute path');
  });

  it('without --init a missing file exits 1, creates nothing and names --init', () => {
    expect(run([], env(), sink())).toBe(EXIT_FAILURE);
    expect(existsSync(dbFile)).toBe(false);
    expect(err.join('\n')).toContain(INIT_COMMAND);
  });

  it('--init creates and migrates a new database', () => {
    expect(run(['--init'], env(), sink())).toBe(EXIT_OK);
    expect(out).toEqual(['Initialized new database']);
    const handle = openDatabase(dbFile, { mode: 'readonly' });
    expect(findPendingMigrations(handle.db, MIGRATIONS_FOLDER)).toEqual([]);
    handle.close();
  });

  it('--init refuses an existing file and runs no migration', () => {
    writeFileSync(dbFile, '');
    expect(run(['--init'], env(), sink())).toBe(EXIT_FAILURE);
    expect(readFileSync(dbFile).length).toBe(0);
  });

  it('--init refuses a missing parent directory', () => {
    const nested = join(dir, 'missing', 'x.db');
    expect(run(['--init'], env({ JOSSCHAT_DATABASE_FILE: nested }), sink())).toBe(EXIT_FAILURE);
    expect(existsSync(join(dir, 'missing'))).toBe(false);
  });

  it('reports an up to date database', () => {
    migratedDatabase();
    expect(run([], env(), sink())).toBe(EXIT_OK);
    expect(out).toEqual(['Database is up to date']);
  });

  it('applies pending migrations', () => {
    migratedDatabase();
    const folder = folderWithExtraMigration();
    expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_OK);
    const handle = openDatabase(dbFile, { mode: 'readonly' });
    expect(findPendingMigrations(handle.db, folder)).toEqual([]);
    handle.close();
  });

  describe('foreign-host api.json left by a previous instance', () => {
    const leftover = () => {
      migratedDatabase();
      mkdirSync(`${dbFile}.locks`);
      const path = join(`${dbFile}.locks`, 'api.json');
      writeFileSync(
        path,
        JSON.stringify({ pid: 4242, command: 'api', hostname: 'previous-instance', startedAt: '2024-01-01T00:00:00.000Z' }),
      );
      return path;
    };

    it('succeeds and removes the record when JOSSCHAT_LOCK_FOREIGN_HOST_STALE=1', () => {
      const path = leftover();
      const before = readFileSync(dbFile);
      expect(run([], env({ JOSSCHAT_LOCK_FOREIGN_HOST_STALE: '1' }), sink())).toBe(EXIT_OK);
      expect(out).toEqual(['Database is up to date']);
      expect(existsSync(path)).toBe(false);
      expect(existsSync(`${dbFile}.lock`)).toBe(false);
      expect(readFileSync(dbFile).equals(before)).toBe(true);
    });

    it('exits 1 with the sanitized lock message and leaves the file when unset', () => {
      const path = leftover();
      const content = readFileSync(path, 'utf8');
      expect(run([], env(), sink())).toBe(EXIT_FAILURE);
      expect(err.join('\n')).toContain('Database lock refused: api.json');
      expect(err.join('\n')).toContain('previous-instance');
      expect(err.join('\n')).not.toContain(dir);
      expect(readFileSync(path, 'utf8')).toBe(content);
      expect(existsSync(`${dbFile}.lock`)).toBe(false);
    });
  });

  it('migrates an empty existing file', () => {
    writeFileSync(dbFile, '');
    expect(run([], env(), sink())).toBe(EXIT_OK);
    expect(out).toEqual(['Migrations applied']);
  });

  it('refuses a database newer than the code and applies nothing', () => {
    migratedDatabase();
    const handle = openDatabase(dbFile);
    handle.sqlite
      .prepare('INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)')
      .run('future', Date.now() + 10 * 365 * 24 * 3600 * 1000);
    handle.close();
    expect(run([], env(), { ...sink(), migrationsFolder: folderWithExtraMigration() })).toBe(EXIT_FAILURE);
    expect(err.join('\n')).toContain('newer than the code');
    const check = openDatabase(dbFile, { mode: 'readonly' });
    const extra = check.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'extra_t'").get();
    check.close();
    expect(extra).toBeUndefined();
  });

  it('exits 1 when a migration fails', () => {
    migratedDatabase();
    const folder = folderWithExtraMigration();
    writeFileSync(join(folder, '9999_test_extra.sql'), 'THIS IS NOT SQL;\n');
    expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_FAILURE);
    expect(err.join('\n')).toContain('Migration failed');
  });

  describe('sanitized failure output', () => {
    const leaky = (code?: string) =>
      Object.assign(new Error(`unable to open /secret/dir/leak.db: near "SELECT secret_col FROM users": syntax error`), {
        ...(code === undefined ? {} : { code }),
      });
    const expectNoLeak = () => {
      const text = allOutput();
      expect(text).not.toContain('/secret');
      expect(text).not.toContain('leak.db');
      expect(text).not.toContain('SELECT');
      expect(text).not.toContain('secret_col');
    };

    it('open failure prints a fixed message with an allowlisted code only', () => {
      migratedDatabase();
      const failing = () => {
        throw leaky('SQLITE_CANTOPEN');
      };
      expect(run([], env(), { ...sink(), openDatabase: failing })).toBe(EXIT_FAILURE);
      expect(err).toEqual(['Cannot open database (SQLITE_CANTOPEN).']);
      expectNoLeak();
    });

    it('migration failure omits driver text and unknown codes', () => {
      migratedDatabase();
      const throwing = new Proxy({}, { get: () => { throw leaky('SQLITE_SECRET_CODE'); } });
      const fakeOpen = () => ({ db: throwing, sqlite: {}, close: () => undefined }) as never;
      expect(run([], env(), { ...sink(), openDatabase: fakeOpen })).toBe(EXIT_FAILURE);
      expect(err).toEqual(['Migration failed.']);
      expectNoLeak();
    });

    it('a failing real migration prints no SQL text', () => {
      migratedDatabase();
      const folder = folderWithExtraMigration();
      writeFileSync(join(folder, '9999_test_extra.sql'), 'SELECT secret_col FROM nowhere;\n');
      expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_FAILURE);
      expect(err.join('\n')).toContain('Migration failed');
      expect(allOutput()).not.toContain('secret_col');
      expect(allOutput()).not.toContain('nowhere');
    });
  });

  it('never prints the database path', () => {
    mkdirSync(join(dir, 'sub'));
    const nested = join(dir, 'sub', 'secretname.db');
    const e = env({ JOSSCHAT_DATABASE_FILE: nested });
    run([], e, sink());
    run(['--init'], e, sink());
    run(['--init'], e, sink());
    run([], e, sink());
    expect(allOutput()).not.toContain('secretname');
    expect(allOutput()).not.toContain(dir);
  });

  const backups = () => (existsSync(backupDir) ? readdirSync(backupDir) : []);
  const tableExists = (name: string) => {
    const h = openDatabase(dbFile, { mode: 'readonly' });
    const row = h.sqlite.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name);
    h.close();
    return row !== undefined;
  };
  describe('Database_Lock', () => {
    it('is refused while a shared holder exists and applies no migration', () => {
      migratedDatabase();
      const folder = folderWithExtraMigration();
      const api = acquireShared(dbFile, 'api');
      expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_FAILURE);
      expect(err.join('\n')).toContain('api.json');
      expect(allOutput()).not.toContain(dir);
      expect(tableExists('extra_t')).toBe(false);
      expect(backups()).toEqual([]);
      expect(existsSync(`${dbFile}.lock`)).toBe(false);
      api.release();
      expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_OK);
      expect(tableExists('extra_t')).toBe(true);
      expect(existsSync(`${dbFile}.lock`)).toBe(false);
    });
    it('--init is refused while the gate is held by another process and creates no database', () => {
      writeFileSync(`${dbFile}.lock`, 'garbage');
      expect(run(['--init'], env(), sink())).toBe(EXIT_FAILURE);
      expect(existsSync(dbFile)).toBe(false);
      expect(err.join('\n')).toContain('test.db.lock');
    });
    it('a missing file without --init takes no lock', () => {
      expect(run([], env(), sink())).toBe(EXIT_FAILURE);
      expect(existsSync(`${dbFile}.lock`)).toBe(false);
      expect(existsSync(`${dbFile}.locks`)).toBe(false);
    });
    it('--init releases the lock afterwards', () => {
      expect(run(['--init'], env(), sink())).toBe(EXIT_OK);
      expect(existsSync(`${dbFile}.lock`)).toBe(false);
    });
  });
  describe('pre-migration backup', () => {

    it('is created for a pending database and not for current, empty or --init', () => {
      expect(run(['--init'], env(), sink())).toBe(EXIT_OK);
      expect(backups()).toEqual([]);
      expect(run([], env(), sink())).toBe(EXIT_OK);
      expect(backups()).toEqual([]);

      const folder = folderWithExtraMigration();
      expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_OK);
      const files = backups();
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^josschat-pre-migrate-\d{8}T\d{9}Z\.db$/);
      expect(out.join('\n')).toContain(files[0]!);
      expect(tableExists('extra_t')).toBe(true);
    });

    it('is not created for an empty existing file', () => {
      writeFileSync(dbFile, '');
      expect(run([], env(), sink())).toBe(EXIT_OK);
      expect(backups()).toEqual([]);
    });

    it('a failing migration leaves the schema unchanged and reports the backup name', () => {
      migratedDatabase();
      const folder = folderWithExtraMigration();
      writeFileSync(
        join(folder, '9999_test_extra.sql'),
        'CREATE TABLE extra_t (id integer);\n--> statement-breakpoint\nTHIS IS NOT SQL;\n',
      );
      expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_FAILURE);
      const files = backups();
      expect(files).toHaveLength(1);
      expect(err.join('\n')).toContain(files[0]!);
      expect(tableExists('extra_t')).toBe(false);
      const h = openDatabase(dbFile, { mode: 'readonly' });
      expect(findPendingMigrations(h.db, folder).map((m) => m.tag)).toEqual(['9999_test_extra']);
      h.close();
    });

    it('a backup failure applies no migration', () => {
      migratedDatabase();
      const folder = folderWithExtraMigration();
      writeFileSync(backupDir, 'not a directory');
      expect(run([], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_FAILURE);
      expect(err.join('\n')).toContain('no migration was applied');
      expect(tableExists('extra_t')).toBe(false);
    });

    it('a backup name collision applies no migration and keeps the existing file', () => {
      migratedDatabase();
      const folder = folderWithExtraMigration();
      mkdirSync(backupDir);
      const fixed = new Date('2030-01-02T03:04:05.678Z');
      const name = 'josschat-pre-migrate-20300102T030405678Z.db';
      writeFileSync(join(backupDir, name), 'keep');
      expect(run([], env(), { ...sink(), migrationsFolder: folder, now: () => fixed })).toBe(EXIT_FAILURE);
      expect(readFileSync(join(backupDir, name), 'utf8')).toBe('keep');
      expect(tableExists('extra_t')).toBe(false);
    });
  });
});
