/**
 * Node.js entry point (R1.2, R1.4). Loads the config once, opens the database,
 * builds the shared runtime (`runtime.ts`) and listens on
 * `config.host:config.port`. The config loader already restricts HOST to
 * loopback outside production, so development never binds a public interface.
 */
import { serve } from '@hono/node-server';
import { loadConfigOrExit } from './infrastructure/config';
import { openDatabase, type DatabaseHandle } from './infrastructure/database/client';
import { MIGRATIONS_FOLDER } from './infrastructure/database/migrate';
import {
  findPendingMigrations,
  pendingMigrationsMessage,
  type JournalEntry,
} from './infrastructure/database/pendingMigrations';
import { createLogger } from './infrastructure/logger';
import { createNodeWebSocket } from './infrastructure/websocket';
import { createIceCredentialProvider, IceConfigurationError } from './infrastructure/ice/iceCredentialProvider';
import { createAuth } from './modules/auth/auth';
import { createServerRuntime } from './runtime';

const config = loadConfigOrExit();
const logger = createLogger();

/**
 * Opens the database and refuses to start while migrations are pending (R2.3).
 * Messages name only the command and migration tags, never paths or secrets.
 */
function openDatabaseOrExit(): DatabaseHandle {
  let handle: DatabaseHandle;
  try {
    handle = openDatabase(config.databaseFile);
  } catch {
    console.error('Database: cannot open JOSSCHAT_DATABASE_FILE');
    process.exit(1);
  }
  let pending: JournalEntry[];
  try {
    pending = findPendingMigrations(handle.db, MIGRATIONS_FOLDER);
  } catch {
    handle.close();
    console.error('Database: cannot read migration state');
    process.exit(1);
  }
  if (pending.length > 0) {
    handle.close();
    console.error(pendingMigrationsMessage(pending));
    process.exit(1);
  }
  return handle;
}

/** Kept open for the process lifetime and closed on shutdown after the server stops. */
const database = openDatabaseOrExit();
const auth = createAuth({ db: database.db, config, logger });
/** Fails startup with a message that names no URL or secret. */
function createIceCredentialProviderOrExit() {
  try {
    return createIceCredentialProvider(config);
  } catch (error) {
    console.error(error instanceof IceConfigurationError ? `ICE: ${error.message}` : 'ICE: invalid configuration');
    process.exit(1);
  }
}
const iceCredentialProvider = createIceCredentialProviderOrExit();
const webSocket = createNodeWebSocket();
const runtime = createServerRuntime({
  config,
  logger,
  db: database.db,
  auth,
  ice: iceCredentialProvider,
  upgradeWebSocket: webSocket.upgradeWebSocket,
});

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

server.on('error', (error: NodeJS.ErrnoException) => {
  // Only the errno code (e.g. `eaddrinuse`) is logged, never the message.
  const code = typeof error.code === 'string' ? error.code.toLowerCase() : 'unknown';
  logger.error('server.error', { code });
  process.exit(1);
});

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('server.stopping');
  runtime.stop();
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
