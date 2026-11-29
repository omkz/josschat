/**
 * Auth_Service: the Better Auth instance (design "auth", R3.1, R3.2, R3.9,
 * R3.14, R15.3, R15.5).
 *
 * - Email/password sign-in only; public sign-up is disabled, so
 *   `POST /api/auth/sign-up/email` is rejected and creates no account.
 * - The admin plugin is loaded only for its server APIs (used in-process by the
 *   Operator_Script). Its HTTP endpoints are listed in `disabledPaths` and the
 *   Hono router additionally answers every `/api/auth/admin/*` path with 404
 *   (see `routes.ts`). `adminRoles` names a role that no account is given.
 * - Session cookies are HTTP-only and SameSite=Lax, and Secure outside development.
 * - No IP address is persisted: the session database hooks replace `ipAddress`
 *   with null on every insert and update. IP tracking itself stays enabled
 *   because Better Auth's built-in rate limiter keys by IP, and that limiter
 *   keeps its state in memory only.
 * - Better Auth's own log lines are reduced to a fixed event plus level, so no
 *   library message (which may contain emails or request data) reaches the log.
 */
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { admin } from 'better-auth/plugins/admin';
import { adminAc, userAc } from 'better-auth/plugins/admin/access';
import type { ApiConfig } from '../../infrastructure/config';
import type { AppDatabase } from '../../infrastructure/database/client';
import { authSchema } from '../../infrastructure/database/schema';
import type { Logger } from '../../infrastructure/logger';
import { resolveAllowedOrigins } from '../../middleware/origin';

/** Mount path of the Better Auth handler (Better Auth's default `basePath`). */
export const AUTH_BASE_PATH = '/api/auth';

/** Role every Tester account gets. */
export const TESTER_ROLE = 'user';

/**
 * The only admin role. No account is ever assigned it: the Operator_Script
 * creates accounts with `TESTER_ROLE`, and there is no HTTP endpoint that sets
 * a role (R3.14).
 */
export const UNASSIGNED_ADMIN_ROLE = 'operator-cli-only';

export interface AuthDependencies {
  readonly db: AppDatabase;
  readonly config: Pick<ApiConfig, 'mode' | 'betterAuthSecret' | 'allowedOrigins' | 'devAllowedHosts'>;
  /** Receives a fixed `auth.library-log` event for Better Auth warnings and errors. */
  readonly logger?: Logger;
}

function createAdminPlugin() {
  return admin({
    defaultRole: TESTER_ROLE,
    adminRoles: [UNASSIGNED_ADMIN_ROLE],
    roles: { [TESTER_ROLE]: userAc, [UNASSIGNED_ADMIN_ROLE]: adminAc },
  });
}

/** Router paths (relative to `AUTH_BASE_PATH`) of every admin plugin endpoint. */
function adminEndpointPaths(plugin: ReturnType<typeof createAdminPlugin>): string[] {
  return Object.values(plugin.endpoints).map((endpoint) => endpoint.path);
}

export function createAuth({ db, config, logger }: AuthDependencies) {
  const adminPlugin = createAdminPlugin();
  const trustedOrigins = [...resolveAllowedOrigins(config)];
  // Same-origin deployment: the browser reaches the API through the web origin
  // (Dev_Proxy in development, Hono serving the frontend in production), so the
  // first configured Allowed_Origin is the public base URL.
  const publicOrigin = config.allowedOrigins[0];
  if (publicOrigin === undefined) throw new Error('createAuth: at least one allowed origin is required');

  return betterAuth({
    appName: 'JossChat',
    baseURL: publicOrigin,
    basePath: AUTH_BASE_PATH,
    secret: config.betterAuthSecret,
    trustedOrigins,
    database: drizzleAdapter(db, { provider: 'sqlite', schema: authSchema }),
    emailAndPassword: { enabled: true, disableSignUp: true },
    plugins: [adminPlugin],
    disabledPaths: adminEndpointPaths(adminPlugin),
    rateLimit: { storage: 'memory' },
    advanced: {
      useSecureCookies: config.mode !== 'development',
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
    },
    databaseHooks: {
      session: {
        create: { before: async () => ({ data: { ipAddress: null } }) },
        update: { before: async () => ({ data: { ipAddress: null } }) },
      },
    },
    telemetry: { enabled: false },
    logger: {
      level: 'warn',
      log: (level) => {
        if (logger === undefined) return;
        if (level === 'error') logger.error('auth.library-log');
        else if (level === 'warn') logger.warn('auth.library-log');
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
