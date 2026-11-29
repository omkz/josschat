import { Hono } from 'hono';
import type { ApiConfig } from './infrastructure/config';
import type { Logger } from './infrastructure/logger';
import { originGuard, resolveAllowedOrigins } from './middleware/origin';

export interface AppDependencies {
  readonly config: ApiConfig;
  readonly logger: Logger;
}

/**
 * Hono app factory (R1.2). Runtime-independent: the Node entry point
 * (`src/index.ts`) binds it to a server, tests call `app.request()` directly.
 *
 * Every state-changing `/api` request passes the Origin guard first (R5.3).
 * Modules mount their routes here as later tasks add them. There are no debug
 * or unauthenticated development routes (R16.3).
 */
export function createApp({ config, logger }: AppDependencies): Hono {
  const app = new Hono();

  app.use('/api/*', originGuard(resolveAllowedOrigins(config)));

  app.notFound((c) => c.json({ error: 'not-found' }, 404));

  app.onError((_error, c) => {
    // The error itself is not logged: its message or stack may carry request data.
    logger.error('http.unhandled-error', { statusCode: 500 });
    return c.json({ error: 'internal' }, 500);
  });

  return app;
}
