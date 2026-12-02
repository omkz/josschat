/**
 * Admin_Guard table-driven test (task 4.4). Real temporary SQLite database with
 * directly inserted rows (no password hashing, no Better Auth) and a fake
 * session lookup.
 *
 * Requirements: 2.2, 2.3, 2.4, 2.7.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { user } from '../../infrastructure/database/schema';
import type { SessionLookup } from '../auth/session';
import { adminGuard } from './adminGuard';

const NOW = new Date('2025-01-01T00:00:00Z');

interface Row {
  readonly id: string;
  readonly role: string | null;
  readonly banned: boolean;
}

const ROWS: readonly Row[] = [
  { id: 'tester-1', role: 'user', banned: false },
  { id: 'admin-1', role: 'admin', banned: false },
  { id: 'admin-disabled', role: 'admin', banned: true },
];

describe('adminGuard', () => {
  let dir: string;
  let handle: DatabaseHandle;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-admin-guard-'));
    handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
    runMigrations(handle.db);
    for (const row of ROWS) {
      handle.db
        .insert(user)
        .values({ id: row.id, name: 'n', email: `${row.id}@example.com`, role: row.role, banned: row.banned })
        .run();
    }
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // The revoked session of a disabled admin resolves to no session, like any revoked session.
  it.each([
    ['no session', null, 401, false],
    ['Tester', 'tester-1', 403, false],
    ['enabled admin', 'admin-1', 200, true],
    ['disabled admin', 'admin-disabled', 403, false],
    ['revoked session of a disabled admin', null, 401, false],
  ] as const)('%s -> %i', async (_name, userId, status, reachesHandler) => {
    const getSession: SessionLookup = async () =>
      userId === null ? null : { userId, email: 'x@example.com', expiresAt: new Date(NOW.getTime() + 1_000) };
    let handlerCalls = 0;
    const app = new Hono<{ Variables: { adminId: string } }>();
    app.use('/api/admin/*', adminGuard({ getSession, db: handle.db, clock: () => NOW }));
    app.get('/api/admin/probe', (c) => {
      handlerCalls += 1;
      return c.json({ adminId: c.get('adminId') });
    });

    const response = await app.request('/api/admin/probe');
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(handlerCalls).toBe(reachesHandler ? 1 : 0);
    if (status === 401) expect(await response.json()).toEqual({ error: 'unauthorized' });
    if (status === 403) expect(await response.json()).toEqual({ error: 'forbidden' });
    if (reachesHandler) expect(await response.json()).toEqual({ adminId: userId });
  });
});
