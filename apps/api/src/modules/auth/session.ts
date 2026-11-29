/**
 * Session lookup used by other modules (users now, signaling later). Wraps
 * Better Auth's `getSession` so callers depend on a small typed shape instead
 * of the Better Auth instance.
 */
import type { Auth } from './auth';

/** The parts of a validated Better Auth session other modules need. */
export interface SessionInfo {
  readonly userId: string;
  readonly email: string;
  readonly expiresAt: Date;
}

/** Resolves the session from request headers (cookie). Null when there is no valid session. */
export type SessionLookup = (headers: Headers) => Promise<SessionInfo | null>;

export interface SessionLookupOptions {
  /**
   * Do not extend the session's expiry on this lookup. Used for periodic
   * background re-checks, so an open socket alone cannot keep a session alive.
   */
  readonly disableRefresh?: boolean;
}

export function createSessionLookup(auth: Auth, options: SessionLookupOptions = {}): SessionLookup {
  const query = options.disableRefresh === true ? { disableRefresh: true } : undefined;
  return async (headers) => {
    const result = await auth.api.getSession({ headers, ...(query === undefined ? {} : { query }) });
    if (result === null) return null;
    return {
      userId: result.user.id,
      email: result.user.email,
      expiresAt: new Date(result.session.expiresAt),
    };
  };
}
