import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from './client';
import { INIT_COMMAND, MIGRATIONS_FOLDER, runMigrations } from './migrate';
import { newerSchemaMessage } from './pendingMigrations';
import { checkDatabaseForStartup } from './startupCheck';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-startup-'));
  file = join(dir, 'test.db');
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

function createDb(migrate: boolean): void {
  const h = openDatabase(file, { mode: 'create' });
  if (migrate) runMigrations(h.db);
  h.close();
}

const variants = [
  ['API', { requireWritableDirectory: true }],
  ['Operator_Script', {}],
] as const;

describe.each(variants)('checkDatabaseForStartup (%s)', (_name, options) => {
  it('refuses a missing file, names the variable and init command, and creates nothing', () => {
    const result = checkDatabaseForStartup(file, MIGRATIONS_FOLDER, options);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('JOSSCHAT_DATABASE_FILE');
      expect(result.message).toContain(INIT_COMMAND);
      expect(result.message).not.toContain(dir);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses pending migrations naming tags and the migrate command', () => {
    createDb(false);
    const result = checkDatabaseForStartup(file, MIGRATIONS_FOLDER, options);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('0000_init');
      expect(result.message).toContain('db:migrate');
      expect(result.message).not.toContain(dir);
    }
  });

  it('refuses a newer schema', () => {
    createDb(true);
    const h = openDatabase(file);
    h.sqlite.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run('x', 9_999_999_999_999);
    h.close();
    const result = checkDatabaseForStartup(file, MIGRATIONS_FOLDER, options);
    expect(result).toEqual({ ok: false, message: newerSchemaMessage() });
  });

  it('returns an open handle for a current database', () => {
    createDb(true);
    const result = checkDatabaseForStartup(file, MIGRATIONS_FOLDER, options);
    expect(result.ok).toBe(true);
    if (result.ok) result.handle.close();
  });
});

describe('checkDatabaseForStartup directory writability', () => {
  it.skipIf(process.getuid?.() === 0)('refuses an unwritable directory for the API only', () => {
    createDb(true);
    chmodSync(dir, 0o500);
    const api = checkDatabaseForStartup(file, MIGRATIONS_FOLDER, { requireWritableDirectory: true });
    expect(api.ok).toBe(false);
    if (!api.ok) {
      expect(api.message).toContain('JOSSCHAT_DATABASE_FILE');
      expect(api.message).not.toContain(dir);
    }
    expect(existsSync(file)).toBe(true);
  });
});
