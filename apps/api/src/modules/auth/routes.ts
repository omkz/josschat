/**
 * HTTP routes of the auth module: the Better Auth handler under `/api/auth`,
 * the admin path block (R3.14), the sign-in limit (R3.8) and the
 * disabled-account response normalization (R3.7). `GET /api/me` lives in the
 * users module.
 */
import type { Hono } from 'hono';
import type { ClientIpResolver } from '../../middleware/clientIp';
import { AUTH_BASE_PATH, type Auth } from './auth';
import { signInRateLimit, type FixedWindowLimiter } from './signInLimiter';

const ADMIN_PATH_PATTERN = /^\/api\/auth\/admin(?:\/|$)/;
const SIGN_IN_EMAIL_PATH = `${AUTH_BASE_PATH}/sign-in/email`;

/**
 * Canonical form used for path checks: percent-decoded, repeated slashes
 * collapsed, lowercased. Null when the path cannot be decoded.
 */
function canonicalAuthPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  return decoded.replace(/\/{2,}/g, '/').toLowerCase();
}

/**
 * True for any spelling of a path under `/api/auth/admin`: percent-encoded
 * characters are decoded, repeated slashes collapsed and case ignored, so no
 * variant can slip past the block to Better Auth's router. Undecodable paths
 * are treated as admin paths (fail closed).
 */
export function isAdminAuthPath(pathname: string): boolean {
  const canonical = canonicalAuthPath(pathname);
  return canonical === null || ADMIN_PATH_PATTERN.test(canonical);
}

/**
 * True for any spelling of `/api/auth/sign-in/email` (same canonicalization
 * as the admin block, plus an optional trailing slash), so encoded or
 * differently cased variants cannot bypass the sign-in limit.
 */
export function isSignInEmailPath(pathname: string): boolean {
  const canonical = canonicalAuthPath(pathname);
  return canonical !== null && canonical.replace(/\/$/, '') === SIGN_IN_EMAIL_PATH;
}

/**
 * Better Auth's response body for a wrong email or password (better-auth
 * 1.7.29, status 401). The integration tests compare it with a live response.
 */
export const INVALID_CREDENTIALS_STATUS = 401;
export const INVALID_CREDENTIALS_BODY = Object.freeze({
  message: 'Invalid email or password',
  code: 'INVALID_EMAIL_OR_PASSWORD',
});
/** Code the admin plugin returns (status 403) when a banned account signs in with the right password. */
const BANNED_USER_CODE = 'BANNED_USER';

/**
 * R3.7: a disabled account must look like invalid credentials to the client.
 * Better Auth answers a banned account's correct password with 403
 * `BANNED_USER`, which would confirm that the password is right and the account
 * exists. That response is replaced with the invalid-credentials response;
 * every other response passes through unchanged.
 */
export async function normalizeBannedSignIn(response: Response): Promise<Response> {
  if (response.status !== 403) return response;
  let code: unknown;
  try {
    const body: unknown = await response.clone().json();
    code = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['code'] : undefined;
  } catch {
    return response;
  }
  if (code !== BANNED_USER_CODE) return response;
  return new Response(JSON.stringify(INVALID_CREDENTIALS_BODY), {
    status: INVALID_CREDENTIALS_STATUS,
    headers: { 'content-type': 'application/json' },
  });
}

export interface AuthRouteOptions {
  readonly signInLimiter: FixedWindowLimiter;
  readonly clientIp: ClientIpResolver;
}

export function mountAuthRoutes(app: Hono, auth: Auth, options: AuthRouteOptions): void {
  // Registered before the Better Auth handler: every method on every admin
  // path gets 404, with or without a session.
  app.use(`${AUTH_BASE_PATH}/*`, async (c, next) => {
    if (isAdminAuthPath(new URL(c.req.url).pathname)) return c.json({ error: 'not-found' }, 404);
    return next();
  });

  // Sign-in limit (R3.8), also before the Better Auth handler. See
  // `signInLimiter.ts` for how it relates to Better Auth's own limiter.
  const limitSignIn = signInRateLimit({ limiter: options.signInLimiter, clientIp: options.clientIp });
  app.use(`${AUTH_BASE_PATH}/*`, async (c, next) => {
    if (c.req.method !== 'POST' || !isSignInEmailPath(new URL(c.req.url).pathname)) return next();
    return limitSignIn(c, next);
  });

  app.on(['GET', 'POST'], `${AUTH_BASE_PATH}/*`, async (c) => {
    const response = await auth.handler(c.req.raw);
    const isSignIn = c.req.method === 'POST' && isSignInEmailPath(new URL(c.req.url).pathname);
    return isSignIn ? normalizeBannedSignIn(response) : response;
  });
}
