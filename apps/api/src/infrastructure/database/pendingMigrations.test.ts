import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseHandle } from './client';
import { INIT_COMMAND, MIGRATE_COMMAND, MIGRATIONS_FOLDER, runMigrations } from './migrate';
import {
  findPendingMigrations,
  getSchemaState,
  newerSchemaMessage,
  pendingMigrationsMessage,
  readJournal,
} from './pendingMigrations';

let dir: string;
let handle: DatabaseHandle;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-pending-'));
  handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('findPendingMigrations', () => {
  it('reports every journal entry when the migrations table is missing', () => {
    const journal = readJournal(MIGRATIONS_FOLDER);
    expect(journal.length).toBeGreaterThan(0);
    expect(findPendingMigrations(handle.db, MIGRATIONS_FOLDER)).toEqual(journal);
  });

  it('reports nothing after the migrations ran', () => {
    runMigrations(handle.db);
    expect(findPendingMigrations(handle.db, MIGRATIONS_FOLDER)).toEqual([]);
  });

  it('reports only the newer entry when the folder gained a migration, and migrate applies it', () => {
    runMigrations(handle.db);
    const folder = join(dir, 'drizzle');
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    const journalFile = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const last = journal.entries[journal.entries.length - 1]!;
    const extra = { ...last, idx: last.idx + 1, when: last.when + 1000, tag: '9999_test_extra' };
    journal.entries.push(extra);
    writeFileSync(journalFile, JSON.stringify(journal));
    writeFileSync(join(folder, `${extra.tag}.sql`), 'CREATE TABLE `test_extra` (`id` text PRIMARY KEY NOT NULL);');

    expect(findPendingMigrations(handle.db, folder)).toEqual([{ tag: extra.tag, when: extra.when }]);

    runMigrations(handle.db, folder);
    expect(findPendingMigrations(handle.db, folder)).toEqual([]);
  });
});

describe('getSchemaState', () => {
  it('is empty for a new file without tables', () => {
    expect(getSchemaState(handle.db, MIGRATIONS_FOLDER)).toEqual({ kind: 'empty' });
  });

  it('is current after the migrations ran', () => {
    runMigrations(handle.db);
    expect(getSchemaState(handle.db, MIGRATIONS_FOLDER)).toEqual({ kind: 'current' });
  });

  it('is pending with the entries when the journal is ahead', () => {
    runMigrations(handle.db);
    const folder = join(dir, 'drizzle');
    cpSync(MIGRATIONS_FOLDER, folder, { recursive: true });
    const journalFile = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const last = journal.entries[journal.entries.length - 1]!;
    const extra = { ...last, idx: last.idx + 1, when: last.when + 1000, tag: '9999_test_extra' };
    journal.entries.push(extra);
    writeFileSync(journalFile, JSON.stringify(journal));

    expect(getSchemaState(handle.db, folder)).toEqual({
      kind: 'pending',
      pending: [{ tag: extra.tag, when: extra.when }],
    });
  });

  it('is newer when the database applied a migration the journal does not have', () => {
    runMigrations(handle.db);
    const newest = Math.max(...readJournal(MIGRATIONS_FOLDER).map((entry) => entry.when));
    handle.sqlite
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run('future', newest + 1000);

    expect(getSchemaState(handle.db, MIGRATIONS_FOLDER)).toEqual({ kind: 'newer' });
    const message = newerSchemaMessage();
    expect(message).toContain('newer than the code');
    expect(message).not.toContain(dir);
    expect(INIT_COMMAND).toContain('--init');
  });
});

describe('pendingMigrationsMessage', () => {
  it('names the migration command and the pending tags', () => {
    const message = pendingMigrationsMessage([
      { tag: '0001_a', when: 1 },
      { tag: '0002_b', when: 2 },
    ]);
    expect(message).toContain(MIGRATE_COMMAND);
    expect(message).toContain('2 pending migration(s): 0001_a, 0002_b');
  });

  it('is the message for a fresh database', () => {
    const message = pendingMigrationsMessage(findPendingMigrations(handle.db, MIGRATIONS_FOLDER));
    expect(message).toContain(MIGRATE_COMMAND);
    expect(message).not.toContain(dir);
  });
});
