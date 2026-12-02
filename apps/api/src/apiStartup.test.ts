import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './infrastructure/database/client';
import { MIGRATIONS_FOLDER, runMigrations } from './infrastructure/database/migrate';
import { buildServicesOrRelease, openApiStorage, StartupFailure } from './startup';

let dir: string;
let file: string;
const apiSlot = () => join(`${file}.locks`, 'api.json');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-apistartup-'));
  file = join(dir, 'test.db');
  const h = openDatabase(file, { mode: 'create' });
  runMigrations(h.db);
  h.close();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('API startup', () => {
  it('refuses a second API on the same file through the api.json slot', () => {
    const first = openApiStorage(file, MIGRATIONS_FOLDER);
    expect(first.ok).toBe(true);
    const second = openApiStorage(file, MIGRATIONS_FOLDER);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.message).toContain('api.json');
      expect(second.message).not.toContain(dir);
    }
    expect(existsSync(apiSlot())).toBe(true);
    if (first.ok) {
      first.value.database.close();
      first.value.lock.release();
    }
    expect(existsSync(apiSlot())).toBe(false);
  });

  it('creates no lock for a missing file and releases the lock when the schema check fails', () => {
    const missing = join(dir, 'missing.db');
    expect(openApiStorage(missing, MIGRATIONS_FOLDER).ok).toBe(false);
    expect(existsSync(`${missing}.locks`)).toBe(false);

    const empty = join(dir, 'empty.db');
    openDatabase(empty, { mode: 'create' }).close();
    const result = openApiStorage(empty, MIGRATIONS_FOLDER);
    expect(result.ok).toBe(false);
    expect(existsSync(join(`${empty}.locks`, 'api.json'))).toBe(false);
  });

  it('closes the database and releases the lock when service setup fails after open', () => {
    const storage = openApiStorage(file, MIGRATIONS_FOLDER);
    if (!storage.ok) throw new Error('storage should open');
    const result = buildServicesOrRelease(storage.value, () => {
      throw new StartupFailure('ICE: invalid configuration');
    });
    expect(result).toEqual({ ok: false, message: 'ICE: invalid configuration' });
    expect(existsSync(apiSlot())).toBe(false);
    expect(storage.value.database.sqlite.open).toBe(false);
    // The slot is free again for a new API.
    const again = openApiStorage(file, MIGRATIONS_FOLDER);
    expect(again.ok).toBe(true);
    if (again.ok) {
      again.value.database.close();
      again.value.lock.release();
    }
  });

  it('keeps the database open and the lock held when service setup succeeds', () => {
    const storage = openApiStorage(file, MIGRATIONS_FOLDER);
    if (!storage.ok) throw new Error('storage should open');
    expect(buildServicesOrRelease(storage.value, () => 42)).toEqual({ ok: true, value: 42 });
    expect(existsSync(apiSlot())).toBe(true);
    storage.value.database.close();
    storage.value.lock.release();
  });
});
