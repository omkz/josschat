import Database from 'better-sqlite3';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireExclusive, acquireShared, type SharedLockCommand } from '../lockFile';
import { openDatabase } from './client';
import { createBackupFile } from './tools';
import { MIGRATE_COMMAND, MIGRATIONS_FOLDER, runMigrations } from './migrate';
import { EXIT_FAILURE, EXIT_OK, run } from './restoreCli';

const NOW = new Date('2025-06-15T12:00:00.000Z');

let dir: string;
let dbFile: string;
let sourceFile: string;
let backupDir: string;
let out: string[];
let err: string[];

const sink = () => ({ out: (m: string) => void out.push(m), err: (m: string) => void err.push(m), now: () => NOW });
const env = () => ({ NODE_ENV: 'development', JOSSCHAT_DATABASE_FILE: dbFile, JOSSCHAT_BACKUP_DIR: backupDir });
const allOutput = () => [...out, ...err].join('\n');
const lockFile = () => `${dbFile}.lock`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-restore-'));
  dbFile = join(dir, 'live.db');
  sourceFile = join(dir, 'source.db');
  backupDir = join(dir, 'backups'); // absolute temp path
  mkdirSync(backupDir);
  out = [];
  err = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Creates a migrated database holding one row `marker(v)` and closes it (no -wal/-shm left). */
function makeDatabase(file: string, marker: string): void {
  const handle = openDatabase(file, { mode: 'create' });
  runMigrations(handle.db);
  handle.sqlite.exec('CREATE TABLE marker (v text)');
  handle.sqlite.prepare('INSERT INTO marker (v) VALUES (?)').run(marker);
  handle.close();
}

function markers(file: string): string[] {
  const handle = openDatabase(file, { mode: 'readonly' });
  try {
    return (handle.sqlite.prepare('SELECT v FROM marker').all() as { v: string }[]).map((r) => r.v);
  } finally {
    handle.close();
  }
}

/** Copy of the migrations folder with one extra migration, so a current database counts as older. */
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

const backups = () => readdirSync(backupDir);

describe('db:restore', () => {
  describe('dry run', () => {
    it('changes nothing and leaves no lock file', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(join(dir, 'origin.db'), 'backup');
      // A real Backup_File (VACUUM INTO output), so validating it creates no -wal/-shm next to it.
      const backup = createBackupFile(join(dir, 'origin.db'), backupDir, 'backup', NOW);
      sourceFile = join(backupDir, backup.name);
      const before = readFileSync(dbFile);
      const dirBefore = readdirSync(dir).sort();

      expect(run([sourceFile], env(), sink())).toBe(EXIT_OK);

      expect(readFileSync(dbFile).equals(before)).toBe(true);
      expect(readdirSync(dir).sort()).toEqual(dirBefore);
      expect(backups()).toEqual([backup.name]);
      expect(existsSync(lockFile())).toBe(false);
      expect(existsSync(`${dbFile}.locks`)).toBe(false);
      expect(allOutput()).toContain('Dry run');
      expect(allOutput()).toContain('JOSSCHAT_DATABASE_FILE');
    });
  });

  describe('Database_Lock', () => {
    it.each(['api', 'operator', 'backup', 'check', 'prune'] as const satisfies readonly SharedLockCommand[])(
      'is refused while a shared lock is held by %s',
      (command) => {
        makeDatabase(dbFile, 'live');
        makeDatabase(sourceFile, 'backup');
        const before = readFileSync(dbFile);
        const holder = acquireShared(dbFile, command);
        try {
          expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_FAILURE);
          expect(err.join('\n')).toContain('Database lock refused');
          expect(err.join('\n')).toContain(command);
          expect(readFileSync(dbFile).equals(before)).toBe(true);
          expect(existsSync(lockFile())).toBe(false);
          expect(backups()).toEqual([]);
        } finally {
          holder.release();
        }
      },
    );

    it('is refused while migrate holds the exclusive lock, and leaves that lock in place', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(sourceFile, 'backup');
      const before = readFileSync(dbFile);
      const migrate = acquireExclusive(dbFile, 'migrate');
      try {
        expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_FAILURE);
        expect(err.join('\n')).toContain('migrate');
        expect(readFileSync(dbFile).equals(before)).toBe(true);
        expect(existsSync(lockFile())).toBe(true); // migrate's own gate, not removed by restore
        expect(backups()).toEqual([]);
      } finally {
        migrate.release();
      }
      expect(existsSync(lockFile())).toBe(false);
    });
  });

  describe('source validation', () => {
    it('refuses a corrupt source, changes nothing and leaves no lock', () => {
      makeDatabase(dbFile, 'live');
      writeFileSync(sourceFile, Buffer.alloc(4096, 0x41));
      const before = readFileSync(dbFile);

      expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_FAILURE);

      expect(err.join('\n')).toContain('source.db');
      expect(readFileSync(dbFile).equals(before)).toBe(true);
      expect(existsSync(lockFile())).toBe(false);
      expect(existsSync(`${dbFile}.restore.tmp`)).toBe(false);
      expect(backups()).toEqual([]);
    });

    describe('rejected sources (exit 1, nothing changed)', () => {
      function expectRefused(source: string, message: string): void {
        const before = readFileSync(dbFile);
        const dirBefore = readdirSync(dir).sort();
        expect(run([source, '--yes'], env(), sink())).toBe(EXIT_FAILURE);
        expect(err.join('\n')).toContain(message);
        expect(readFileSync(dbFile).equals(before)).toBe(true);
        expect(readdirSync(dir).sort()).toEqual(dirBefore);
        expect(backups()).toEqual([]);
        expect(existsSync(lockFile())).toBe(false);
      }

      it('a symbolic link to a valid backup', () => {
        makeDatabase(dbFile, 'live');
        makeDatabase(join(dir, 'real.db'), 'backup');
        symlinkSync(join(dir, 'real.db'), sourceFile);
        expectRefused(sourceFile, 'symbolic link');
      });

      it('a directory', () => {
        makeDatabase(dbFile, 'live');
        mkdirSync(sourceFile);
        expectRefused(sourceFile, 'not a regular file');
      });

      it.each(['', '-wal', '-shm'])('the live database file family (suffix "%s")', (suffix) => {
        makeDatabase(dbFile, 'live');
        if (suffix !== '') writeFileSync(`${dbFile}${suffix}`, 'x');
        expectRefused(`${dbFile}${suffix}`, 'live database');
      });

      it('an empty file', () => {
        makeDatabase(dbFile, 'live');
        writeFileSync(sourceFile, '');
        expectRefused(sourceFile, 'empty');
      });

      it('a database of unrelated tables with no applied migration', () => {
        makeDatabase(dbFile, 'live');
        const other = new Database(sourceFile);
        other.exec('CREATE TABLE unrelated (id integer)');
        other.close();
        expectRefused(sourceFile, 'no applied migration');
      });
    });

    it('accepts a valid backup and restores it', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(sourceFile, 'backup');
      expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_OK);
      expect(markers(dbFile)).toEqual(['backup']);
    });

    it('refuses a newer source, changes nothing and leaves no lock', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(sourceFile, 'backup');
      const handle = openDatabase(sourceFile, { mode: 'existing' });
      handle.sqlite
        .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
        .run('future', Date.now() + 10 * 365 * 24 * 3600 * 1000);
      handle.close();
      const before = readFileSync(dbFile);

      expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_FAILURE);

      expect(err.join('\n')).toContain('newer than the code');
      expect(readFileSync(dbFile).equals(before)).toBe(true);
      expect(existsSync(lockFile())).toBe(false);
      expect(backups()).toEqual([]);
    });
  });

  describe('confirmed restore', () => {
    it('writes a Restore_Safety_Backup, replaces the content and leaves no -wal/-shm or lock', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(sourceFile, 'backup');
      // Stale sidecar files from an earlier run must not survive the restore.
      writeFileSync(`${dbFile}-wal`, 'stale');
      writeFileSync(`${dbFile}-shm`, 'stale');

      expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_OK);

      expect(markers(dbFile)).toEqual(['backup']);
      expect(existsSync(`${dbFile}-wal`)).toBe(false);
      expect(existsSync(`${dbFile}-shm`)).toBe(false);
      expect(existsSync(`${dbFile}.restore.tmp`)).toBe(false);
      expect(existsSync(lockFile())).toBe(false);

      const files = backups();
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^josschat-pre-restore-.*\.db$/);
      expect(markers(join(backupDir, files[0]!))).toEqual(['live']);

      expect(allOutput()).toContain(files[0]!);
      expect(allOutput()).toContain('WARNING');
      expect(allOutput()).toContain('Sessions that were revoked');
      expect(allOutput()).toContain('Testers that were removed');
      expect(allOutput()).toContain('Password changes');
      expect(allOutput()).toContain('Reports, Blocks and attestations');
      expect(allOutput()).toContain('Operator_Script');
      expect(allOutput()).not.toContain(MIGRATE_COMMAND); // current schema: no pending hint
      expect(allOutput()).not.toContain(dir);
    });

    it('prints the pending-migration command for an older source', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(sourceFile, 'backup');
      const folder = folderWithExtraMigration();

      expect(run([sourceFile, '--yes'], env(), { ...sink(), migrationsFolder: folder })).toBe(EXIT_OK);

      expect(markers(dbFile)).toEqual(['backup']);
      expect(out.join('\n')).toContain(MIGRATE_COMMAND);
      expect(out.join('\n')).toContain('pending migrations');
      expect(out.join('\n')).toContain('WARNING');
    });

    it('restores when the Database_File is missing and makes no safety backup', () => {
      makeDatabase(sourceFile, 'backup');

      expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_OK);

      expect(markers(dbFile)).toEqual(['backup']);
      expect(backups()).toEqual([]);
      expect(existsSync(lockFile())).toBe(false);
    });

    it('refuses while a leftover <db>.restore.tmp exists and keeps it', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(sourceFile, 'backup');
      writeFileSync(`${dbFile}.restore.tmp`, 'leftover');

      expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_FAILURE);

      expect(err.join('\n')).toContain('restore.tmp');
      expect(readFileSync(`${dbFile}.restore.tmp`, 'utf8')).toBe('leftover');
      expect(markers(dbFile)).toEqual(['live']);
      expect(existsSync(lockFile())).toBe(false);
      // The safety backup was already written and is named in the message.
      expect(backups()).toHaveLength(1);
      expect(err.join('\n')).toContain(backups()[0]!);
    });
  });

  /**
   * RECORDED OBSERVATION (SQLite via better-sqlite3, Linux, journal_mode=WAL database):
   * the exclusive check `PRAGMA journal_mode = DELETE` with `timeout: 0` fails with
   * SQLITE_BUSY while ANOTHER connection is open, including
   *   - an idle connection that ran one query and holds no transaction, and
   *   - a connection inside an open read transaction.
   * It only switches to `delete` when no other connection to the file is open.
   * So the check detects other open connections in the same or another process on
   * the same host. It cannot see processes that never opened the file, other hosts,
   * or network file systems, and is a safeguard, not a guarantee.
   */
  describe('exclusive check (journal_mode=DELETE, timeout 0)', () => {
    function switchToDelete(): { busy: boolean; mode?: unknown } {
      const target = new Database(dbFile, { fileMustExist: true, timeout: 0 });
      try {
        return { busy: false, mode: target.pragma('journal_mode = DELETE', { simple: true }) };
      } catch (error) {
        return { busy: (error as { code?: string }).code?.startsWith('SQLITE_BUSY') === true };
      } finally {
        target.close();
      }
    }

    it('succeeds when no other connection is open', () => {
      makeDatabase(dbFile, 'live');
      expect(switchToDelete()).toEqual({ busy: false, mode: 'delete' });
    });

    it('detects an idle second connection', () => {
      makeDatabase(dbFile, 'live');
      const other = openDatabase(dbFile, { mode: 'existing' });
      try {
        other.sqlite.prepare('SELECT v FROM marker').all();
        expect(switchToDelete().busy).toBe(true);
      } finally {
        other.close();
      }
    });

    it('detects a second connection with an open read transaction', () => {
      makeDatabase(dbFile, 'live');
      const other = openDatabase(dbFile, { mode: 'existing' });
      try {
        other.sqlite.exec('BEGIN');
        other.sqlite.prepare('SELECT v FROM marker').all();
        expect(switchToDelete().busy).toBe(true);
      } finally {
        other.close();
      }
    });

    it('makes a confirmed restore refuse, name the safety backup and leave the content unchanged', () => {
      makeDatabase(dbFile, 'live');
      makeDatabase(sourceFile, 'backup');
      const other = openDatabase(dbFile, { mode: 'existing' });
      try {
        other.sqlite.prepare('SELECT v FROM marker').all();
        expect(run([sourceFile, '--yes'], env(), sink())).toBe(EXIT_FAILURE);
        expect(err.join('\n')).toContain('Stop the API server');
        expect(err.join('\n')).toContain('Restore_Safety_Backup: josschat-pre-restore-');
        expect(existsSync(lockFile())).toBe(false);
        expect(existsSync(`${dbFile}.restore.tmp`)).toBe(false);
      } finally {
        other.close();
      }
      expect(markers(dbFile)).toEqual(['live']);
    });
  });
});
