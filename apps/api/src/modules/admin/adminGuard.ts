/**
 * Admin_Guard: middleware for `/api/admin/*` (R2.1 to R2.7). It runs after the
 * `/api` Origin guard in `app.ts`.
 *
 * The role and the disabled state are read from the database on every request,
 * never from the session or a cache, so a role change or a ban takes effect on
 * the next request (R2.5).
 */
import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import type { AppDatabase } from '../../infrastructure/database/client';
import { user } from '../../infrastructure/database/schema';
import type { SessionLookup } from '../auth/session';
import { ADMIN_ROLE } from '../auth/testerAccounts';
import { isAccountEnabled, systemClock, type Clock } from '../users/service';

export interface AdminGuardDependencies {
  readonly getSession: SessionLookup;
  readonly db: AppDatabase;
  readonly clock?: Clock;
}

export interface AdminContext {
  readonly role: string | null;
  readonly enabled: boolean;
}

/** Reads the stored role and the account state fresh from the database. A missing account has no role and is not enabled. */
export function getAdminContext(db: AppDatabase, userId: string, now: Date): AdminContext {
  const row = db.select({ role: user.role }).from(user).where(eq(user.id, userId)).get();
  return { role: row?.role ?? null, enabled: isAccountEnabled(db, userId, now) };
}

export function adminGuard(deps: AdminGuardDependencies): MiddlewareHandler {
  const { getSession, db, clock = systemClock } = deps;
  return async (c, next) => {
    // Set before any early return so rejections are never cacheable either (R2.6).
    c.header('Cache-Control', 'no-store');
    const session = await getSession(c.req.raw.headers);
    if (session === null) return c.json({ error: 'unauthorized' }, 401);
    const context = getAdminContext(db, session.userId, clock());
    if (context.role !== ADMIN_ROLE || !context.enabled) return c.json({ error: 'forbidden' }, 403);
    c.set('adminId', session.userId);
    await next();
    return undefined;
  };
}
