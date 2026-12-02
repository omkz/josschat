/**
 * HTTP routes of the users module: `GET /api/me` (own account and attestation
 * status) and `POST /api/attestation` (R4.3). The `/api` Origin guard in
 * `app.ts` runs before these handlers.
 */
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import type { AppDatabase } from '../../infrastructure/database/client';
import { user } from '../../infrastructure/database/schema';
import type { SessionLookup } from '../auth/session';
import {
  getAttestationStatus,
  isAccountEnabled,
  recordAttestation,
  systemClock,
  type Clock,
} from './service';

export interface UsersRouteDependencies {
  readonly db: AppDatabase;
  readonly getSession: SessionLookup;
  readonly clock?: Clock;
}

export function mountUsersRoutes(app: Hono, { db, getSession, clock = systemClock }: UsersRouteDependencies): void {
  // The signed-in Tester's own account only. Partner data is never returned here.
  app.get('/api/me', async (c) => {
    c.header('Cache-Control', 'no-store');
    const session = await getSession(c.req.raw.headers);
    if (session === null) return c.json({ error: 'unauthorized' }, 401);
    // The role is read from the database, not from the session (R8.2).
    const row = db.select({ role: user.role }).from(user).where(eq(user.id, session.userId)).get();
    return c.json({
      user: { id: session.userId, email: session.email, role: row?.role ?? null },
      attestation: getAttestationStatus(db, session.userId),
    });
  });

  // The request body is ignored: the server always records the current terms version.
  app.post('/api/attestation', async (c) => {
    c.header('Cache-Control', 'no-store');
    const session = await getSession(c.req.raw.headers);
    if (session === null) return c.json({ error: 'unauthorized' }, 401);
    const now = clock();
    // A disabled account must not record terms, even with a still-valid session.
    if (!isAccountEnabled(db, session.userId, now)) return c.json({ error: 'not-eligible' }, 403);
    return c.json({ attestation: recordAttestation(db, session.userId, now) });
  });
}
