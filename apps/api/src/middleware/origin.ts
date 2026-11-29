import type { MiddlewareHandler } from 'hono';
import type { ApiConfig } from '../infrastructure/config';

/**
 * Origin checks for state-changing `/api` requests (R5.3) and, later, for the
 * `/ws` upgrade guard (R5.1), which reuses `resolveAllowedOrigins` and
 * `isOriginAllowed`.
 */

/** Methods that never change state; every other method needs an allowed Origin. */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

export type AllowedOrigins = ReadonlySet<string>;

/**
 * Exact Allowed_Origins: the configured `JOSSCHAT_ALLOWED_ORIGINS`, plus in
 * development the `https://` origin of every `JOSSCHAT_DEV_ALLOWED_HOSTS`
 * tunnel hostname (R16.2). Dev hosts are ignored in test and production.
 */
export function resolveAllowedOrigins(
  config: Pick<ApiConfig, 'mode' | 'allowedOrigins' | 'devAllowedHosts'>,
): AllowedOrigins {
  const origins = new Set(config.allowedOrigins);
  if (config.mode === 'development') {
    for (const host of config.devAllowedHosts) origins.add(`https://${host}`);
  }
  return origins;
}

/**
 * Exact string match against the allowlist. A missing header, the opaque
 * origin `null`, or any value not listed verbatim is rejected.
 */
export function isOriginAllowed(origin: string | null | undefined, allowed: AllowedOrigins): boolean {
  if (origin === undefined || origin === null || origin === '' || origin === 'null') return false;
  return allowed.has(origin);
}

/**
 * Rejects non-GET/HEAD/OPTIONS requests whose Origin is missing or not in
 * Allowed_Origins with 403 before any handler runs.
 */
export function originGuard(allowed: AllowedOrigins): MiddlewareHandler {
  return async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && !isOriginAllowed(c.req.header('origin'), allowed)) {
      return c.json({ error: 'forbidden-origin' }, 403);
    }
    return next();
  };
}
