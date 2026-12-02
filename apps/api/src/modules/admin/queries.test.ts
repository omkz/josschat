/**
 * Admin_API read queries (task 4.5): dashboard statistics, Tester search and the
 * report list. Rows are inserted directly into a migrated temporary SQLite
 * database; the registry and Matchmaker are in-memory fakes. No password
 * hashing and no HTTP server (the reports route test uses `app.request`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { attestation, report, user } from '../../infrastructure/database/schema';
import { createLogger } from '../../infrastructure/logger';
import { createFixedWindowLimiter } from '../auth/signInLimiter';
import type { TesterAccounts } from '../auth/testerAccounts';
import { ATTESTATION_TERMS_VERSION } from '@josschat/shared';
import { computeStats, escapeLike, listReportRows, listTesters } from './queries';
import { mountAdminRoutes } from './routes';

const NOW = new Date(1_000_000_000_000);
const RUNS = { numRuns: 100 } as const;

let dir: string;
let handle: DatabaseHandle;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-admin-queries-'));
  handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
  runMigrations(handle.db);
});

afterAll(() => {
  handle.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  handle.db.delete(report).run();
  handle.db.delete(attestation).run();
  handle.db.delete(user).run();
});

interface Seed {
  readonly id: string;
  readonly email?: string;
  readonly role: string | null;
  readonly banned?: boolean | null;
  readonly banExpires?: Date | null;
  readonly createdAt?: Date;
}

function insertUser(seed: Seed): void {
  handle.db
    .insert(user)
    .values({
      id: seed.id,
      name: 'T',
      email: seed.email ?? `${seed.id}@example.com`,
      role: seed.role,
      banned: seed.banned ?? false,
      banExpires: seed.banExpires ?? null,
      ...(seed.createdAt === undefined ? {} : { createdAt: seed.createdAt }),
    })
    .run();
}

function insertReport(id: string, reporterId: string, reportedId: string, createdAt: Date): void {
  handle.db.insert(report).values({ id, reporterId, reportedId, matchId: `m-${id}`, reason: 'spam-or-scam', createdAt }).run();
}

const fakeMatchmaker = (queued: readonly string[], matches: ReadonlyArray<readonly [string, string]>) => ({
  queuedTesters: () => queued.map((testerId) => ({ testerId, privacyMode: false, enqueuedAt: 0 })),
  activeMatches: () =>
    matches.map(([a, b], i) => ({ matchId: `m${i}`, a, b, offerer: a, privacyMode: {} }) as never),
});

const fakeRegistry = (online: readonly string[]) => ({
  testerIds: () => online,
  isOnline: (id: string) => online.includes(id),
});

describe('computeStats', () => {
  it('excludes administrators and null roles from every count', () => {
    insertUser({ id: 't1', role: 'user' });
    insertUser({ id: 't2', role: 'user', banned: true });
    insertUser({ id: 'adm', role: 'admin', banned: true });
    insertUser({ id: 'nul', role: null });
    insertReport('r1', 't1', 't2', NOW);
    const stats = computeStats({
      db: handle.db,
      registry: fakeRegistry(['t1', 'adm', 'nul', 'ghost']),
      matchmaker: fakeMatchmaker(['adm', 't2'], [['adm', 't1'], ['t1', 't2']]),
      now: () => NOW,
    });
    expect(stats).toEqual({
      totalTesters: 2,
      onlineTesters: 1,
      searchingTesters: 1,
      activeMatches: 1,
      disabledTesters: 1,
      totalReports: 1,
    });
  });

  it('treats an expired ban as enabled and a future ban as disabled', () => {
    insertUser({ id: 'past', role: 'user', banned: true, banExpires: new Date(NOW.getTime() - 1) });
    insertUser({ id: 'future', role: 'user', banned: true, banExpires: new Date(NOW.getTime() + 1) });
    const stats = computeStats({ db: handle.db, registry: fakeRegistry([]), matchmaker: fakeMatchmaker([], []), now: () => NOW });
    expect(stats.disabledTesters).toBe(1);
  });
});

describe('listTesters', () => {
  it('lists Testers only, newest first, with the documented fields', () => {
    insertUser({ id: 'a', role: 'user', createdAt: new Date(1_000) });
    insertUser({ id: 'b', role: 'user', createdAt: new Date(2_000), banned: true });
    insertUser({ id: 'adm', role: 'admin', createdAt: new Date(3_000) });
    insertUser({ id: 'odd', role: 'moderator', createdAt: new Date(4_000) });
    handle.db.insert(attestation).values({ id: 'at', userId: 'a', termsVersion: ATTESTATION_TERMS_VERSION, attestedAt: NOW }).run();
    const rows = listTesters(handle.db, fakeRegistry(['a']), NOW);
    expect(rows.map((r) => r.id)).toEqual(['b', 'a']);
    expect(rows[1]).toEqual({
      id: 'a',
      email: 'a@example.com',
      createdAt: new Date(1_000),
      status: 'enabled',
      online: true,
      attestation: { current: true },
    });
    expect(rows[0]).toMatchObject({ status: 'disabled', online: false, attestation: { current: false } });
  });

  it('treats %, _ and \\ in q literally', () => {
    insertUser({ id: 'p', role: 'user', email: 'a%b@example.com' });
    insertUser({ id: 'u', role: 'user', email: 'a_b@example.com' });
    insertUser({ id: 'x', role: 'user', email: 'axb@example.com' });
    insertUser({ id: 's', role: 'user', email: 'a\\b@example.com' });
    const search = (q: string) => listTesters(handle.db, fakeRegistry([]), NOW, { q }).map((r) => r.id);
    expect(search('a%b')).toEqual(['p']);
    expect(search('a_b')).toEqual(['u']);
    expect(search('a\\b')).toEqual(['s']);
    expect(search('%')).toEqual(['p']);
    expect(search('A_B')).toEqual(['u']);
  });
});

describe('listReportRows', () => {
  it('maps reports newest first with the reported account state', () => {
    insertUser({ id: 'rep', role: 'user' });
    insertUser({ id: 'bad', role: 'user', banned: true });
    insertReport('r1', 'rep', 'bad', new Date(1_000));
    insertReport('r2', 'rep', 'bad', new Date(2_000));
    const rows = listReportRows(handle.db, NOW);
    expect(rows.map((r) => r.id)).toEqual(['r2', 'r1']);
    expect(rows[0]).toEqual({
      id: 'r2',
      createdAt: new Date(2_000),
      reporter: { id: 'rep', email: 'rep@example.com' },
      reported: { id: 'bad', email: 'bad@example.com', role: 'user', status: 'disabled' },
      matchId: 'm-r2',
      reason: 'spam-or-scam',
    });
  });
});

// Feature: m4-2-admin-dashboard, Property 1: dashboard statistics equal their defined derivation
describe('Property 1: dashboard statistics', () => {
  /** **Validates: Requirements 3.5, 4.1, 4.2, 4.3** */
  it('equal the derivation from database rows, registry and Matchmaker', () => {
    const roleArb = fc.constantFrom<string | null>('user', 'user', 'admin', null, 'other');
    const banArb = fc.constantFrom<{ banned: boolean | null; banExpires: Date | null }>(
      { banned: false, banExpires: null },
      { banned: null, banExpires: null },
      { banned: true, banExpires: null },
      { banned: true, banExpires: new Date(NOW.getTime() - 1) },
      { banned: true, banExpires: new Date(NOW.getTime()) },
      { banned: true, banExpires: new Date(NOW.getTime() + 1) },
      { banned: false, banExpires: new Date(NOW.getTime() + 1) },
    );
    const idArb = fc.integer({ min: 0, max: 11 }).map((n) => `u${n}`);
    const scenario = fc.record({
      users: fc.uniqueArray(fc.record({ id: idArb, role: roleArb, ban: banArb }), { selector: (u) => u.id, maxLength: 12 }),
      online: fc.uniqueArray(idArb, { maxLength: 12 }),
      queued: fc.uniqueArray(idArb, { maxLength: 12 }),
      matches: fc.array(fc.tuple(idArb, idArb), { maxLength: 6 }),
      reports: fc.nat(5),
    });

    fc.assert(
      fc.property(scenario, (s) => {
        handle.db.delete(report).run();
        handle.db.delete(user).run();
        for (const u of s.users) insertUser({ id: u.id, role: u.role, ...u.ban });
        for (let i = 0; i < s.reports && s.users.length > 0; i += 1) {
          insertReport(`r${i}`, s.users[0]!.id, s.users[s.users.length - 1]!.id, new Date(i));
        }
        const testers = new Set(s.users.filter((u) => u.role === 'user').map((u) => u.id));
        const disabled = s.users.filter(
          (u) => u.role === 'user' && u.ban.banned === true && (u.ban.banExpires === null || u.ban.banExpires.getTime() > NOW.getTime()),
        ).length;
        const expectedReports = s.users.length > 0 ? s.reports : 0;

        const stats = computeStats({
          db: handle.db,
          registry: fakeRegistry(s.online),
          matchmaker: fakeMatchmaker(s.queued, s.matches),
          now: () => NOW,
        });

        expect(stats).toEqual({
          totalTesters: testers.size,
          onlineTesters: s.online.filter((id) => testers.has(id)).length,
          searchingTesters: s.queued.filter((id) => testers.has(id)).length,
          activeMatches: s.matches.filter(([a, b]) => testers.has(a) && testers.has(b)).length,
          disabledTesters: disabled,
          totalReports: expectedReports,
        });
        for (const value of Object.values(stats)) expect(Number.isInteger(value) && value >= 0).toBe(true);
      }),
      RUNS,
    );
  });
});

// Feature: m4-2-admin-dashboard, Property 2: user search returns exactly the matching Testers
describe('Property 2: user search', () => {
  /** **Validates: Requirements 5.1, 5.2, 5.3, 5.6** */
  it('returns exactly the Testers whose email contains q, with %, _ and \\ literal', () => {
    const charArb = fc.constantFrom(...'abAB%_\\.-@x1'.split(''));
    const localArb = fc.string({ unit: charArb, minLength: 1, maxLength: 6 });
    const scenario = fc.record({
      users: fc.uniqueArray(
        fc.record({
          local: localArb,
          role: fc.constantFrom<string | null>('user', 'user', 'admin', null, 'other'),
          createdAt: fc.integer({ min: 0, max: 5 }),
        }),
        { selector: (u) => u.local.toLowerCase(), maxLength: 15 },
      ),
      q: fc.string({ unit: charArb, minLength: 0, maxLength: 4 }),
    });

    fc.assert(
      fc.property(scenario, ({ users, q }) => {
        handle.db.delete(user).run();
        const rows = users.map((u, i) => ({
          id: `id${String(i).padStart(2, '0')}`,
          email: `${u.local}@example.com`,
          role: u.role,
          createdAt: new Date(u.createdAt),
        }));
        for (const r of rows) insertUser(r);

        const expected = rows
          .filter((r) => r.role === 'user' && r.email.toLowerCase().includes(q.toLowerCase()))
          .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime() || (x.id < y.id ? 1 : -1))
          .map((r) => r.id);

        const actual = listTesters(handle.db, fakeRegistry([]), NOW, { q, limit: 200 });
        expect(actual.map((r) => r.id)).toEqual(expected);
        expect(Object.keys(actual[0] ?? {}).every((k) => ['id', 'email', 'createdAt', 'status', 'online', 'attestation'].includes(k))).toBe(true);
      }),
      RUNS,
    );
  });

  it('escapeLike escapes every wildcard and the escape character', () => {
    expect(escapeLike('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
  });
});

describe('GET /api/admin/reports (route)', () => {
  function buildApp(): Hono {
    insertUser({ id: 'adm', role: 'admin' });
    const app = new Hono();
    mountAdminRoutes(app, {
      db: handle.db,
      getSession: () => Promise.resolve({ userId: 'adm', email: 'adm@example.com', expiresAt: new Date(NOW.getTime() + 60_000) }),
      accounts: {} as TesterAccounts,
      registry: fakeRegistry([]),
      matchmaker: fakeMatchmaker([], []),
      limiter: createFixedWindowLimiter({ limit: 30, windowMs: 60_000, maxKeys: 10, now: () => 0 }),
      logger: createLogger({ sink: () => undefined }),
      clock: () => NOW,
    });
    return app;
  }

  it('returns the documented shape, newest first, as no-store', async () => {
    const app = buildApp();
    insertUser({ id: 'rep', role: 'user' });
    insertUser({ id: 'bad', role: 'user' });
    insertReport('r1', 'rep', 'bad', new Date(1_000));
    insertReport('r2', 'rep', 'bad', new Date(2_000));
    const res = await app.request('/api/admin/reports');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { reports: Array<Record<string, unknown>> };
    expect(body.reports.map((r) => r['id'])).toEqual(['r2', 'r1']);
    expect(body.reports[0]).toEqual({
      id: 'r2',
      createdAt: new Date(2_000).toISOString(),
      reporter: { id: 'rep', email: 'rep@example.com' },
      reported: { id: 'bad', email: 'bad@example.com', role: 'user', status: 'enabled' },
      matchId: 'm-r2',
      reason: 'spam-or-scam',
    });
  });

  it('applies the limit and rejects values outside 1..1000', async () => {
    const app = buildApp();
    insertUser({ id: 'rep', role: 'user' });
    insertReport('r1', 'rep', 'rep', new Date(1_000));
    insertReport('r2', 'rep', 'rep', new Date(2_000));
    const ok = async (limit: string) => ((await (await app.request(`/api/admin/reports?limit=${limit}`)).json()) as { reports: unknown[] }).reports.length;
    expect(await ok('1')).toBe(1);
    expect(await ok('1000')).toBe(2);
    for (const bad of ['0', '1001', '-1', '1.5', 'abc', '']) {
      const res = await app.request(`/api/admin/reports?limit=${bad}`);
      expect(res.status, bad).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid-request' });
    }
  });
});
