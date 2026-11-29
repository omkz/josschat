import { Hono } from 'hono';
import type { ApiConfig } from './infrastructure/config';
import type { AppDatabase } from './infrastructure/database/client';
import type { Logger } from './infrastructure/logger';
import { createClientIpResolver } from './middleware/clientIp';
import { originGuard, resolveAllowedOrigins } from './middleware/origin';
import type { Auth } from './modules/auth/auth';
import { mountAuthRoutes } from './modules/auth/routes';
import { mountModerationRoutes } from './modules/moderation/routes';
import type { ModerationService } from './modules/moderation/service';
import { createSessionLookup } from './modules/auth/session';
import { createSignInLimiter } from './modules/auth/signInLimiter';
import type { SignalingConnectionHandler } from './modules/signaling/connection';
import { mountSignalingRoutes, type SignalingUpgrade } from './modules/signaling/routes';
import { mountUsersRoutes } from './modules/users/routes';
import { isAccountEnabled } from './modules/users/service';

/** Runtime WebSocket support for `/ws`. The route is mounted only with both `auth` and `signaling`. */
export interface SignalingDependencies {
  readonly upgradeWebSocket: SignalingUpgrade;
  readonly handler: SignalingConnectionHandler;
}

export interface AppDependencies {
  readonly config: ApiConfig;
  readonly logger: Logger;
  /** Better Auth instance from `createAuth`. Without it no auth routes are mounted. */
  readonly auth?: Auth;
  /** Database for the users module. Users routes are mounted only with both `auth` and `db`. */
  readonly db?: AppDatabase;
  readonly signaling?: SignalingDependencies;
  /** Report/block service. `/api/report` and `/api/block` are mounted only with `auth`, `db` and this. */
  readonly moderation?: ModerationService;
}

/**
 * Hono app factory (R1.2). Runtime-independent: the Node entry point
 * (`src/index.ts`) binds it to a server, tests call `app.request()` directly.
 *
 * Every state-changing `/api` request passes the Origin guard first (R5.3).
 * Modules mount their routes here as later tasks add them. There are no debug
 * or unauthenticated development routes (R16.3).
 */
export function createApp({ config, logger, auth, db, signaling, moderation }: AppDependencies): Hono {
  const app = new Hono();
  const allowedOrigins = resolveAllowedOrigins(config);

  app.use('/api/*', originGuard(allowedOrigins));

  if (auth !== undefined) {
    mountAuthRoutes(app, auth, {
      signInLimiter: createSignInLimiter(),
      clientIp: createClientIpResolver(config.trustedProxies),
    });
    const getSession = createSessionLookup(auth);
    if (db !== undefined) {
      mountUsersRoutes(app, { db, getSession });
      if (moderation !== undefined) {
        mountModerationRoutes(app, {
          service: moderation,
          getSession,
          isAccountEnabled: (userId, now) => isAccountEnabled(db, userId, now),
        });
      }
    }
    if (signaling !== undefined) {
      mountSignalingRoutes(app, { allowedOrigins, getSession, logger, ...signaling });
    }
  }

  app.notFound((c) => c.json({ error: 'not-found' }, 404));

  app.onError((_error, c) => {
    // The error itself is not logged: its message or stack may carry request data.
    logger.error('http.unhandled-error', { statusCode: 500 });
    return c.json({ error: 'internal' }, 500);
  });

  return app;
}
