/**
 * Node.js entry point (R1.2, R1.4). Loads the config once, builds the app and
 * listens on `config.host:config.port`. The config loader already restricts
 * HOST to loopback outside production, so development never binds a public
 * interface.
 */
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { loadConfigOrExit } from './infrastructure/config';
import { createLogger } from './infrastructure/logger';

const config = loadConfigOrExit();
const logger = createLogger();
const app = createApp({ config, logger });

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, () => {
  logger.info('server.listening');
});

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
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
