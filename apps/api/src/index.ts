/**
 * Node.js entry point (R1.2, R1.4). Loads the config once, takes the shared
 * Database_Lock, opens the database (`startup.ts`), builds the shared runtime
 * (`runtime.ts`) and listens on `config.host:config.port`. The config loader
 * already restricts HOST to loopback outside production, so development never
 * binds a public interface.
 */
import { serve } from '@hono/node-server';
import { loadConfigOrExit } from './infrastructure/config';
import { MIGRATIONS_FOLDER } from './infrastructure/database/migrate';
import { lockDepsFromEnv } from './infrastructure/lockEnv';
import { createLogger } from './infrastructure/logger';
import { createShutdown } from './infrastructure/shutdown';
import { createNodeWebSocket } from './infrastructure/websocket';
import { createIceCredentialProvider, IceConfigurationError } from './infrastructure/ice/iceCredentialProvider';
import { createAuth } from './modules/auth/auth';
import { createServerRuntime } from './runtime';
import { buildServicesOrRelease, openApiStorage, StartupFailure } from './startup';

const config = loadConfigOrExit();
const logger = createLogger();

const storage = openApiStorage(config.databaseFile, MIGRATIONS_FOLDER, lockDepsFromEnv(process.env));
if (!storage.ok) {
  console.error(storage.message);
  process.exit(1);
}
const { database, lock } = storage.value;

const services = buildServicesOrRelease(storage.value, () => {
  const auth = createAuth({ db: database.db, config, logger });
  let ice;
  try {
    ice = createIceCredentialProvider(config, undefined, { logger });
  } catch (error) {
    throw new StartupFailure(
      error instanceof IceConfigurationError ? `ICE: ${error.message}` : 'ICE: invalid configuration',
    );
  }
  const webSocket = createNodeWebSocket();
  const runtime = createServerRuntime({
    config,
    logger,
    db: database.db,
    auth,
    ice,
    upgradeWebSocket: webSocket.upgradeWebSocket,
    // Read here, not in config.ts: static serving is optional and provider-neutral.
    ...(process.env['JOSSCHAT_STATIC_DIR'] ? { staticDir: process.env['JOSSCHAT_STATIC_DIR'] } : {}),
  });
  return { webSocket, runtime };
});
if (!services.ok) {
  console.error(services.message);
  process.exit(1);
}
const { webSocket, runtime } = services.value;

const server = serve(
  {
    fetch: runtime.app.fetch,
    hostname: config.host,
    port: config.port,
    websocket: { server: webSocket.server },
  },
  () => {
    logger.info('server.listening');
  },
);
runtime.start();

const { shutdown } = createShutdown({
  closeServer: (callback) => {
    server.close(() => callback());
  },
  stopRuntime: () => runtime.stop(),
  closeDatabase: () => database.close(),
  releaseLock: () => lock.release(),
  logger,
  exit: (code) => process.exit(code),
});

server.on('error', (error: NodeJS.ErrnoException) => {
  // Only the errno code (e.g. `eaddrinuse`) is logged, never the message.
  const code = typeof error.code === 'string' ? error.code.toLowerCase() : 'unknown';
  logger.error('server.error', { code });
  shutdown('error');
});

process.on('SIGINT', () => shutdown('signal'));
process.on('SIGTERM', () => shutdown('signal'));
