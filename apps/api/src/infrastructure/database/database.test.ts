import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseHandle } from './client';
import { MIGRATIONS_FOLDER, runMigrations } from './migrate';
import { findPendingMigrations } from './pendingMigrations';
import { attestation, block, report, user } from './schema';

const EXPECTED_TABLES = ['account', 'attestation', 'block', 'report', 'session', 'user', 'verification'];

let dir: string;
let file: string;
let handle: DatabaseHandle;

function tableNames(h: DatabaseHandle): string[] {
  return h.sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name",
    )
    .pluck()
    .all() as string[];
}

function columnNames(h: DatabaseHandle, table: string): string[] {
  return (h.sqlite.prepare(`PRAGMA table_info(\`${table}\`)`).all() as { name: string }[]).map((c) => c.name);
}

function insertUser(h: DatabaseHandle, id: string): void {
  h.db.insert(user).values({ id, name: id, email: `${id}@example.test` }).run();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-db-'));
  file = join(dir, 'test.db');
  handle = openDatabase(file, { mode: 'create' });
  runMigrations(handle.db);
});

afterEach(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('database migrations', () => {
  it('creates the Better Auth and JossChat tables', () => {
    expect(tableNames(handle)).toEqual(EXPECTED_TABLES);
  });

  it('includes the admin plugin and session columns Better Auth expects', () => {
    expect(columnNames(handle, 'user')).toEqual(
      expect.arrayContaining(['role', 'banned', 'ban_reason', 'ban_expires', 'email_verified']),
    );
    expect(columnNames(handle, 'session')).toEqual(
      expect.arrayContaining(['token', 'expires_at', 'ip_address', 'user_agent', 'impersonated_by', 'user_id']),
    );
  });

  it('is idempotent when run again', () => {
    expect(() => runMigrations(handle.db)).not.toThrow();
    expect(tableNames(handle)).toEqual(EXPECTED_TABLES);
  });

  it('has no IP column outside the Better Auth session table (R15.3)', () => {
    const ipColumns = EXPECTED_TABLES.flatMap((table) =>
      columnNames(handle, table)
        .filter((column) => /(^|_)ip($|_)/i.test(column))
        .map((column) => `${table}.${column}`),
    );
    expect(ipColumns).toEqual(['session.ip_address']);
  });

  it('enforces foreign keys', () => {
    expect(() =>
      handle.db.insert(attestation).values({ id: 'a1', userId: 'missing', termsVersion: 1, attestedAt: new Date() }).run(),
    ).toThrow(/FOREIGN KEY/);
  });

  it('keeps one attestation per user', () => {
    insertUser(handle, 'u1');
    handle.db.insert(attestation).values({ id: 'a1', userId: 'u1', termsVersion: 1, attestedAt: new Date() }).run();
    expect(() =>
      handle.db.insert(attestation).values({ id: 'a2', userId: 'u1', termsVersion: 2, attestedAt: new Date() }).run(),
    ).toThrow(/UNIQUE/);
  });

  it('stores a block pair once whichever side blocked first', () => {
    insertUser(handle, 'u1');
    insertUser(handle, 'u2');
    const now = new Date();
    handle.db.insert(block).values({ id: 'b1', blockerId: 'u1', blockedId: 'u2', pairKey: 'u1:u2', createdAt: now }).run();
    expect(() =>
      handle.db.insert(block).values({ id: 'b2', blockerId: 'u2', blockedId: 'u1', pairKey: 'u1:u2', createdAt: now }).run(),
    ).toThrow(/UNIQUE/);
  });

  it('retains users, attestations, blocks and reports after the connection is reopened (R2.5)', () => {
    const at = new Date(1_700_000_000_123);
    insertUser(handle, 'u1');
    insertUser(handle, 'u2');
    handle.db.insert(attestation).values({ id: 'a1', userId: 'u1', termsVersion: 1, attestedAt: at }).run();
    handle.db.insert(block).values({ id: 'b1', blockerId: 'u1', blockedId: 'u2', pairKey: 'u1:u2', createdAt: at }).run();
    handle.db
      .insert(report)
      .values({ id: 'r1', reporterId: 'u1', reportedId: 'u2', matchId: 'm'.repeat(16), reason: 'other', createdAt: at })
      .run();
    handle.close();

    handle = openDatabase(file, { mode: 'existing' });
    expect(findPendingMigrations(handle.db, MIGRATIONS_FOLDER)).toEqual([]);
    expect(handle.db.select().from(user).all().map((row) => row.id).sort()).toEqual(['u1', 'u2']);
    expect(handle.db.select().from(attestation).all()).toEqual([{ id: 'a1', userId: 'u1', termsVersion: 1, attestedAt: at }]);
    expect(handle.db.select().from(block).all()).toEqual([
      { id: 'b1', blockerId: 'u1', blockedId: 'u2', pairKey: 'u1:u2', createdAt: at },
    ]);
    expect(handle.db.select().from(report).all()).toEqual([
      { id: 'r1', reporterId: 'u1', reportedId: 'u2', matchId: 'm'.repeat(16), reason: 'other', createdAt: at },
    ]);
  });
});
