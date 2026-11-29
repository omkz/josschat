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

export function createSessionLookup(auth: Auth): SessionLookup {
  return async (headers) => {
    const result = await auth.api.getSession({ headers });
    if (result === null) return null;
    return {
      userId: result.user.id,
      email: result.user.email,
      expiresAt: new Date(result.session.expiresAt),
    };
  };
}
