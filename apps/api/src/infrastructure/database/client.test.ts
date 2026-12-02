import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUSY_TIMEOUT_MS, openDatabase, type DatabaseHandle, type OpenMode } from './client';
import { runMigrations } from './migrate';
import { attestation, block, report, user } from './schema';

let dir: string;
let file: string;
let open: DatabaseHandle[] = [];

function track(handle: DatabaseHandle): DatabaseHandle {
  open.push(handle);
  return handle;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-client-'));
  file = join(dir, 'test.db');
});

afterEach(() => {
  for (const handle of open) handle.close();
  open = [];
  rmSync(dir, { recursive: true, force: true });
});

describe('openDatabase modes', () => {
  it('uses a 5000 ms busy timeout in every mode', () => {
    expect(BUSY_TIMEOUT_MS).toBe(5000);
    track(openDatabase(file, { mode: 'create' })).close();
    for (const mode of ['create', 'existing', 'readonly'] as OpenMode[]) {
      const handle = track(openDatabase(file, { mode }));
      expect(handle.sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
    }
    expect(track(openDatabase(file)).sqlite.pragma('busy_timeout', { simple: true })).toBe(5000);
  });

  it('refuses a missing file in existing and readonly mode without creating it', () => {
    expect(() => openDatabase(file)).toThrow();
    expect(() => openDatabase(file, { mode: 'existing' })).toThrow();
    expect(() => openDatabase(file, { mode: 'readonly' })).toThrow();
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}-wal`)).toBe(false);
  });

  it('creates the file in create mode', () => {
    track(openDatabase(file, { mode: 'create' }));
    expect(existsSync(file)).toBe(true);
  });

  it('rejects writes in readonly mode', () => {
    const writer = track(openDatabase(file, { mode: 'create' }));
    runMigrations(writer.db);
    const reader = track(openDatabase(file, { mode: 'readonly' }));
    expect(reader.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(reader.sqlite.pragma('query_only', { simple: true })).toBe(1);
    expect(() => reader.db.insert(user).values({ id: 'x', name: 'x', email: 'x@example.test' }).run()).toThrow();
  });

  it('persists Tester, attestation, Report and Block rows across reopen', () => {
    const at = new Date(1_700_000_000_123);
    const first = openDatabase(file, { mode: 'create' });
    runMigrations(first.db);
    first.db.insert(user).values({ id: 'u1', name: 'u1', email: 'u1@example.test' }).run();
    first.db.insert(user).values({ id: 'u2', name: 'u2', email: 'u2@example.test' }).run();
    first.db.insert(attestation).values({ id: 'a1', userId: 'u1', termsVersion: 1, attestedAt: at }).run();
    first.db.insert(block).values({ id: 'b1', blockerId: 'u1', blockedId: 'u2', pairKey: 'u1:u2', createdAt: at }).run();
    first.db
      .insert(report)
      .values({ id: 'r1', reporterId: 'u1', reportedId: 'u2', matchId: 'm'.repeat(16), reason: 'other', createdAt: at })
      .run();
    first.close();

    const second = track(openDatabase(file, { mode: 'existing' }));
    expect(second.db.select().from(user).all().map((row) => row.id).sort()).toEqual(['u1', 'u2']);
    expect(second.db.select().from(attestation).all()).toHaveLength(1);
    expect(second.db.select().from(block).all()).toHaveLength(1);
    expect(second.db.select().from(report).all()).toHaveLength(1);
    expect(second.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(second.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});
