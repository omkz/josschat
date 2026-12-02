/**
 * `GET /ws` Signaling_Socket upgrade (R5.1, R5.2). The Origin and session
 * checks run before the upgrade is accepted, so a rejected request gets a
 * plain HTTP 403 or 401 response and no WebSocket handshake.
 */
import type { Hono } from 'hono';
import type { UpgradeWebSocket } from 'hono/ws';
import type { Logger } from '../../infrastructure/logger';
import { isOriginAllowed, type AllowedOrigins } from '../../middleware/origin';
import type { SessionLookup } from '../auth/session';
import type { SignalingConnection, SignalingConnectionHandler } from './connection';

export const SIGNALING_PATH = '/ws';

/** WebSocket OPEN readyState. */
const OPEN = 1;

/** Runtime-provided upgrade helper (see `infrastructure/websocket.ts`). */
export type SignalingUpgrade = UpgradeWebSocket<unknown, { onError: (error: unknown) => void }>;

export interface SignalingRouteDependencies {
  readonly allowedOrigins: AllowedOrigins;
  readonly getSession: SessionLookup;
  readonly upgradeWebSocket: SignalingUpgrade;
  readonly handler: SignalingConnectionHandler;
  readonly logger: Logger;
  /** True when the account's stored role is exactly `user`. Read from the database on every upgrade (R3.1, R3.2). */
  readonly isTester: (userId: string) => boolean;
}

export function mountSignalingRoutes(app: Hono, deps: SignalingRouteDependencies): void {
  const { allowedOrigins, getSession, upgradeWebSocket, handler, logger, isTester } = deps;
  // Exceptions thrown by handler callbacks are logged without their message,
  // which may carry message data.
  const options = { onError: () => logger.error('ws.handler-error') };

  app.get(SIGNALING_PATH, async (c, next) => {
    if (!isOriginAllowed(c.req.header('origin'), allowedOrigins)) {
      return c.json({ error: 'forbidden-origin' }, 403);
    }
    const session = await getSession(c.req.raw.headers);
    if (session === null) return c.json({ error: 'unauthorized' }, 401);
    // Only Testers take part in signaling; no socket is registered otherwise.
    if (!isTester(session.userId)) return c.json({ error: 'forbidden' }, 403);

    const headers = c.req.raw.headers;
    let conn: SignalingConnection | null = null;
    const accept = upgradeWebSocket(
      () => ({
        onOpen: (_event, ws) => {
          conn = {
            send: (data) => ws.send(data),
            close: (code, reason) => ws.close(code, reason),
            isOpen: () => ws.readyState === OPEN,
          };
          handler.onOpen(conn, session, headers);
        },
        onMessage: (event, _ws) => {
          if (conn !== null) handler.onMessage(conn, event.data);
        },
        onClose: (event, _ws) => {
          if (conn === null) return;
          const closed = conn;
          conn = null;
          handler.onClose(closed, event.code, event.reason);
        },
      }),
      options,
    );
    return accept(c, next);
  });
}
