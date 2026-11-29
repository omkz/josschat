import { Hono } from 'hono';
import type { ApiConfig } from './infrastructure/config';
import type { AppDatabase } from './infrastructure/database/client';
import type { Logger } from './infrastructure/logger';
import { createClientIpResolver } from './middleware/clientIp';
import { originGuard, resolveAllowedOrigins } from './middleware/origin';
import type { Auth } from './modules/auth/auth';
import { mountAuthRoutes } from './modules/auth/routes';
import { createSessionLookup } from './modules/auth/session';
import { createSignInLimiter } from './modules/auth/signInLimiter';
import { mountUsersRoutes } from './modules/users/routes';

export interface AppDependencies {
  readonly config: ApiConfig;
  readonly logger: Logger;
  /** Better Auth instance from `createAuth`. Without it no auth routes are mounted. */
  readonly auth?: Auth;
  /** Database for the users module. Users routes are mounted only with both `auth` and `db`. */
  readonly db?: AppDatabase;
}

/**
 * Hono app factory (R1.2). Runtime-independent: the Node entry point
 * (`src/index.ts`) binds it to a server, tests call `app.request()` directly.
 *
 * Every state-changing `/api` request passes the Origin guard first (R5.3).
 * Modules mount their routes here as later tasks add them. There are no debug
 * or unauthenticated development routes (R16.3).
 */
export function createApp({ config, logger, auth, db }: AppDependencies): Hono {
  const app = new Hono();

  app.use('/api/*', originGuard(resolveAllowedOrigins(config)));

  if (auth !== undefined) {
    mountAuthRoutes(app, auth, {
      signInLimiter: createSignInLimiter(),
      clientIp: createClientIpResolver(config.trustedProxies),
    });
    if (db !== undefined) mountUsersRoutes(app, { db, getSession: createSessionLookup(auth) });
  }

  app.notFound((c) => c.json({ error: 'not-found' }, 404));

  app.onError((_error, c) => {
    // The error itself is not logged: its message or stack may carry request data.
    logger.error('http.unhandled-error', { statusCode: 500 });
    return c.json({ error: 'internal' }, 500);
  });

  return app;
}
