/**
 * Composition root shared by the Node entry point and the in-process
 * integration tests, so both run the same wiring: Matchmaker (with the
 * DB-backed Block predicate), connection registry, signaling dispatcher,
 * socket lifecycle, moderation service and the Hono app.
 *
 * Runtime-specific pieces stay outside: the caller opens the database, builds
 * Better Auth and the Ice_Credential_Provider, creates the WebSocket adapter
 * (`infrastructure/websocket.ts`) and binds `app.fetch` to a server.
 */
import type { Hono } from 'hono';
import { createApp } from './app';
import type { ApiConfig } from './infrastructure/config';
import type { AppDatabase } from './infrastructure/database/client';
import type { IceCredentialProvider } from './infrastructure/ice/iceCredentialProvider';
import type { Logger } from './infrastructure/logger';
import type { Auth } from './modules/auth/auth';
import { ADMIN_LIMITER_MAX_KEYS, ADMIN_MUTATION_RATE_LIMIT } from './modules/admin/routes';
import { createSessionLookup } from './modules/auth/session';
import { createFixedWindowLimiter } from './modules/auth/signInLimiter';
import { Matchmaker } from './modules/matchmaking/matchmaker';
import { isPairBlocked } from './modules/moderation/repository';
import { createModerationService, type ModerationService } from './modules/moderation/service';
import { createSignalingConnectionHandler } from './modules/signaling/connection';
import { createSignalingDispatcher, type SignalingDispatcher } from './modules/signaling/dispatcher';
import { createSignalingLifecycle } from './modules/signaling/lifecycle';
import { createConnectionRegistry, type ConnectionRegistry } from './modules/signaling/registry';
import type { SignalingUpgrade } from './modules/signaling/routes';
import { getEligibility, isAccountEnabled } from './modules/users/service';

/** Interval overrides; production uses the defaults of each module. Tests shorten them. */
export interface RuntimeTiming {
  readonly heartbeatIntervalMs?: number;
  readonly sessionRecheckMs?: number;
  readonly matchmakerTickMs?: number;
}

export interface ServerRuntimeOptions {
  readonly config: ApiConfig;
  readonly logger: Logger;
  readonly db: AppDatabase;
  readonly auth: Auth;
  readonly ice: IceCredentialProvider;
  /** Runtime WebSocket upgrade helper (Node: `createNodeWebSocket().upgradeWebSocket`). */
  readonly upgradeWebSocket: SignalingUpgrade;
  readonly timing?: RuntimeTiming;
  /** Built frontend directory served by the app. Unset: no static serving. */
  readonly staticDir?: string;
}

export interface ServerRuntime {
  readonly app: Hono;
  readonly matchmaker: Matchmaker;
  readonly registry: ConnectionRegistry;
  readonly dispatcher: SignalingDispatcher;
  readonly moderation: ModerationService;
  /** Starts the Matchmaker tick. Call once the server listens. */
  start(): void;
  /** Stops the Matchmaker tick (shutdown). Per-socket timers stop when their sockets close. */
  stop(): void;
}

export function createServerRuntime(options: ServerRuntimeOptions): ServerRuntime {
  const { config, logger, db, auth, ice, upgradeWebSocket, timing = {}, staticDir } = options;

  const matchmaker = new Matchmaker({
    clock: () => Date.now(),
    random: Math.random,
    // Synchronous DB lookup, so a stored Block always takes precedence in pairing (R6.3).
    isBlocked: (key) => isPairBlocked(db, key),
  });
  const registry = createConnectionRegistry({
    // Error messages may carry message data, so only the ids are logged.
    onCallbackError: (_error, lease) =>
      logger.error('ws.release-error', { testerId: lease.testerId, socketGeneration: lease.generation }),
    // Called only for the Tester's current socket; replaced and stale closes never reach it.
    onTesterDisconnected: (lease) => dispatcher.onTesterDisconnected(lease),
  });
  const dispatcher: SignalingDispatcher = createSignalingDispatcher({
    matchmaker,
    registry,
    ice,
    checkEligibility: (session, now) => getEligibility(db, session, now),
    logger,
    ...(timing.matchmakerTickMs === undefined ? {} : { tickIntervalMs: timing.matchmakerTickMs }),
  });
  const lifecycle = createSignalingLifecycle({
    logger,
    ice,
    // Background re-checks must not extend the session (R3.11).
    getSession: createSessionLookup(auth, { disableRefresh: true }),
    isAccountEnabled: (userId, now) => isAccountEnabled(db, userId, now),
    getHelloState: dispatcher.getHelloState,
    ...(timing.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: timing.heartbeatIntervalMs }),
    ...(timing.sessionRecheckMs === undefined ? {} : { sessionRecheckMs: timing.sessionRecheckMs }),
  });
  const moderation = createModerationService({ db, matchmaker, execute: dispatcher.execute });
  const app = createApp({
    config,
    logger,
    auth,
    db,
    moderation,
    ...(staticDir === undefined ? {} : { staticDir }),
    admin: {
      registry,
      matchmaker,
      limiter: createFixedWindowLimiter({
        ...ADMIN_MUTATION_RATE_LIMIT,
        maxKeys: ADMIN_LIMITER_MAX_KEYS,
        now: () => Date.now(),
      }),
    },
    signaling: {
      upgradeWebSocket,
      handler: createSignalingConnectionHandler({
        registry,
        logger,
        onAccepted: (lease, session, headers) => {
          // Matchmaking first, so `hello` reports the state after a socket replacement.
          dispatcher.onAccepted(lease, session);
          lifecycle.onAccepted(lease, session, headers);
        },
        onPong: lifecycle.onPong,
        dispatch: dispatcher.dispatch,
      }),
    },
  });

  return {
    app,
    matchmaker,
    registry,
    dispatcher,
    moderation,
    start: () => dispatcher.start(),
    stop: () => dispatcher.stop(),
  };
}
