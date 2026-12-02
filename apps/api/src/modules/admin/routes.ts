/**
 * Admin_API routes under `/api/admin/*` (R2.1, R2.8, R6, R7.2, R9, R10.1).
 *
 * Order of processing: the `/api` Origin guard (app.ts), the Admin_Guard, the
 * per-admin POST rate limit, then the handler. The fallback 404 is registered
 * last, so it runs only after the guard.
 *
 * Accounts are addressed by user id. The email is resolved on the server and
 * handed to the existing `testerAccounts` operations. Bodies are read through
 * Zod schemas that strip unknown fields, so a `role` field has no effect.
 * Nothing from a request (email, password, body) is logged: one
 * `admin.action` line carries only the action code and the two ids.
 */
import { eq } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppDatabase } from '../../infrastructure/database/client';
import { user } from '../../infrastructure/database/schema';
import type { Logger } from '../../infrastructure/logger';
import { TESTER_ROLE } from '../auth/auth';
import type { SessionLookup } from '../auth/session';
import type { FixedWindowLimiter } from '../auth/signInLimiter';
import { TesterAccountError, type TesterAccounts } from '../auth/testerAccounts';
import type { Matchmaker } from '../matchmaking/matchmaker';
import type { ConnectionRegistry } from '../signaling/registry';
import { systemClock, type Clock } from '../users/service';
import { adminGuard } from './adminGuard';
import { computeStats, listReportRows, listTesters } from './queries';

/** Largest accepted request body for `POST /api/admin/users`. */
export const ADMIN_BODY_MAX_BYTES = 1_024;
export const ADMIN_MUTATION_RATE_LIMIT = { limit: 30, windowMs: 60_000 } as const;
export const ADMIN_LIMITER_MAX_KEYS = 1_000;
const MAX_USER_ID_LENGTH = 128;
const MAX_QUERY_LENGTH = 100;

export interface AdminRouteDependencies {
  readonly db: AppDatabase;
  readonly getSession: SessionLookup;
  readonly accounts: TesterAccounts;
  readonly registry: Pick<ConnectionRegistry, 'testerIds' | 'isOnline'>;
  readonly matchmaker: Pick<Matchmaker, 'queuedTesters' | 'activeMatches'>;
  /** Limits POST requests per Administrator id. */
  readonly limiter: FixedWindowLimiter;
  readonly logger: Logger;
  readonly clock?: Clock;
}

const createBodySchema = z.object({ email: z.string(), password: z.string() });

/** Integer query parameter in `[min, max]`; `undefined` means absent, `null` means invalid. */
function parseLimit(raw: string | undefined, min: number, max: number, fallback: number): number | null {
  if (raw === undefined) return fallback;
  if (!/^\d{1,5}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

/** Reads a bounded JSON body; `undefined` for an oversize, unreadable or non-JSON body. */
async function readJsonBody(c: Context): Promise<unknown> {
  const declared = c.req.header('content-length');
  if (declared !== undefined && Number(declared) > ADMIN_BODY_MAX_BYTES) return undefined;
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return undefined;
  }
  if (new TextEncoder().encode(text).byteLength > ADMIN_BODY_MAX_BYTES) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

type TargetLookup =
  | { readonly kind: 'not-found' }
  | { readonly kind: 'forbidden-target' }
  | { readonly kind: 'ok'; readonly email: string };

/** Resolves a user id to the Tester's email in one query. Any role other than `user` is refused. */
export function resolveTesterTarget(db: AppDatabase, userId: string): TargetLookup {
  if (userId.length === 0 || userId.length > MAX_USER_ID_LENGTH) return { kind: 'not-found' };
  const row = db.select({ email: user.email, role: user.role }).from(user).where(eq(user.id, userId)).get();
  if (row === undefined) return { kind: 'not-found' };
  if (row.role !== TESTER_ROLE) return { kind: 'forbidden-target' };
  return { kind: 'ok', email: row.email };
}

type CreateErrorStatus = 400 | 409;
const CREATE_ERROR_STATUS: Readonly<Record<string, CreateErrorStatus>> = {
  'invalid-email': 400,
  'password-too-short': 400,
  'password-too-long': 400,
  'password-invalid-characters': 400,
  'already-exists': 409,
};

export function mountAdminRoutes(app: Hono, deps: AdminRouteDependencies): void {
  const { db, getSession, accounts, registry, matchmaker, limiter, logger, clock = systemClock } = deps;

  app.use('/api/admin/*', adminGuard({ getSession, db, clock }));

  // Mutating requests only, keyed by the Administrator id set by the guard (R9.1).
  app.use('/api/admin/*', async (c: Context, next) => {
    if (c.req.method !== 'POST') return next();
    const decision = limiter.consume(c.get('adminId') as string);
    if (!decision.allowed) {
      c.header('Retry-After', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
      return c.json({ error: 'rate-limited' }, 429);
    }
    return next();
  });

  const logAction = (c: Context, code: string, targetId: string): void => {
    logger.info('admin.action', { testerId: c.get('adminId') as string, targetId, code });
  };

  app.get('/api/admin/stats', (c) =>
    c.json(computeStats({ db, registry, matchmaker, now: clock })),
  );

  app.get('/api/admin/users', (c) => {
    const q = c.req.query('q');
    if (q !== undefined && q.length > MAX_QUERY_LENGTH) return c.json({ error: 'invalid-request' }, 400);
    const limit = parseLimit(c.req.query('limit'), 1, 200, 50);
    if (limit === null) return c.json({ error: 'invalid-request' }, 400);
    return c.json({ users: listTesters(db, registry, clock(), { ...(q === undefined ? {} : { q }), limit }) });
  });

  app.get('/api/admin/reports', (c) => {
    const limit = parseLimit(c.req.query('limit'), 1, 1_000, 50);
    if (limit === null) return c.json({ error: 'invalid-request' }, 400);
    return c.json({ reports: listReportRows(db, clock(), limit) });
  });

  app.post('/api/admin/users', async (c) => {
    const body = createBodySchema.safeParse(await readJsonBody(c));
    if (!body.success) return c.json({ error: 'invalid-request' }, 400);
    try {
      // Only email and password are read; the role is always `user` (R1.6, R6.5).
      const created = await accounts.create(body.data.email, body.data.password);
      logAction(c, 'create', created.userId);
      return c.json({ id: created.userId, email: created.email }, 201);
    } catch (error) {
      if (error instanceof TesterAccountError) {
        const status = CREATE_ERROR_STATUS[error.code];
        if (status !== undefined) return c.json({ error: error.code }, status);
      }
      throw error;
    }
  });

  type Operation = (email: string) => Promise<{ readonly revokedSessions?: number }>;

  const mountAction = (name: 'disable' | 'enable' | 'revoke-sessions', run: Operation): void => {
    app.post(`/api/admin/users/:userId/${name}`, async (c) => {
      const userId = c.req.param('userId');
      const target = resolveTesterTarget(db, userId);
      if (target.kind === 'not-found') return c.json({ error: 'not-found' }, 404);
      if (target.kind === 'forbidden-target') return c.json({ error: 'forbidden-target' }, 403);
      let result: { readonly revokedSessions?: number };
      try {
        result = await run(target.email);
      } catch (error) {
        // The account vanished between the lookup and the operation.
        if (error instanceof TesterAccountError && error.code === 'not-found') {
          return c.json({ error: 'not-found' }, 404);
        }
        throw error;
      }
      logAction(c, name, userId);
      return c.json(result.revokedSessions === undefined ? { ok: true } : { revokedSessions: result.revokedSessions });
    });
  };

  mountAction('disable', (email) => accounts.disable(email));
  mountAction('enable', async (email) => {
    await accounts.enable(email);
    return {};
  });
  mountAction('revoke-sessions', (email) => accounts.revokeSessions(email));

  // After the guard (R2.8): unknown admin paths and methods answer 404.
  app.all('/api/admin/*', (c) => c.json({ error: 'not-found' }, 404));
}
