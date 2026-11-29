/**
 * In-memory sign-in rate limit (R3.8, R15.5): at most `SIGN_IN_RATE_LIMIT`
 * attempts per (client IP, normalized email) and window on
 * `POST /api/auth/sign-in/email`, answered with 429 `too-many-attempts`.
 *
 * Interaction with Better Auth's built-in limiter: Better Auth also rate-limits
 * (enabled in production only, keyed by IP and path, 3 sign-in requests per
 * 10 s by default, memory storage). It stays on as a coarse per-IP backstop and
 * may answer short bursts with its own 429 before this limit is reached.
 * R3.8 relies on this limiter alone: it runs first, in every mode, and keys by
 * IP and email, which Better Auth's limiter cannot do.
 *
 * State lives in process memory only and is never persisted. Keys contain the
 * IP and email, so neither the keys nor the request body are ever logged.
 */
import type { MiddlewareHandler } from 'hono';
import { SIGN_IN_RATE_LIMIT, type WindowRateLimit } from '@josschat/shared';
import type { ClientIpResolver } from '../../middleware/clientIp';

export type LimitDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterMs: number };

export interface FixedWindowLimiter {
  /** Counts one attempt for `key` and says whether it is within the limit. */
  consume(key: string): LimitDecision;
  /** Number of keys currently held (for tests and memory checks). */
  readonly size: number;
}

export interface FixedWindowLimiterOptions extends WindowRateLimit {
  /** Upper bound on tracked keys. When full, the oldest window is evicted. */
  readonly maxKeys: number;
  /** Injected clock in milliseconds. */
  readonly now: () => number;
}

interface WindowState {
  readonly start: number;
  count: number;
}

/**
 * Pure fixed-window limiter. A key's window starts at its first attempt and
 * lasts `windowMs`; within it at most `limit` attempts are allowed, and
 * rejected attempts count too.
 *
 * Memory is bounded: the Map is kept in window-start order (a key is deleted
 * and reinserted when its window restarts), so expired keys are pruned from
 * the front on every call, and when `maxKeys` is still reached the oldest
 * window is evicted. Evicting a live window can only help an attacker who
 * fills `maxKeys` distinct keys inside one window, which costs far more
 * requests than the few attempts it would regain.
 */
export function createFixedWindowLimiter(options: FixedWindowLimiterOptions): FixedWindowLimiter {
  const { limit, windowMs, maxKeys, now } = options;
  if (!(Number.isInteger(limit) && limit >= 1)) throw new RangeError('limit must be a positive integer');
  if (!(Number.isFinite(windowMs) && windowMs > 0)) throw new RangeError('windowMs must be positive');
  if (!(Number.isInteger(maxKeys) && maxKeys >= 1)) throw new RangeError('maxKeys must be a positive integer');

  const windows = new Map<string, WindowState>();

  const pruneExpired = (time: number): void => {
    for (const [key, state] of windows) {
      if (time - state.start < windowMs) break;
      windows.delete(key);
    }
  };

  return {
    consume(key) {
      const time = now();
      pruneExpired(time);
      const existing = windows.get(key);
      if (existing !== undefined && time >= existing.start) {
        existing.count += 1;
        if (existing.count <= limit) return { allowed: true };
        return { allowed: false, retryAfterMs: Math.max(0, existing.start + windowMs - time) };
      }
      // New key, or a clock that moved backwards: start a fresh window at the back.
      windows.delete(key);
      while (windows.size >= maxKeys) {
        const oldest = windows.keys().next();
        if (oldest.done === true) break;
        windows.delete(oldest.value);
      }
      windows.set(key, { start: time, count: 1 });
      return { allowed: true };
    },
    get size() {
      return windows.size;
    },
  };
}

/** Longest email kept in a key (RFC 5321 path limit); longer input is truncated. */
const MAX_EMAIL_KEY_LENGTH = 320;

/** Trimmed, lowercased email, or `''` when the value is not a string. */
export function normalizeEmail(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase().slice(0, MAX_EMAIL_KEY_LENGTH);
}

/**
 * Reads `email` from a clone of the JSON request body, leaving the original
 * body unread for Better Auth. Any unreadable or non-JSON body yields `''`, so
 * such requests share one bucket per IP instead of escaping the limit.
 */
export async function readSignInEmail(request: Request): Promise<string> {
  if (request.body === null) return '';
  try {
    const body: unknown = await request.clone().json();
    if (typeof body !== 'object' || body === null) return '';
    return normalizeEmail((body as Record<string, unknown>)['email']);
  } catch {
    return '';
  }
}

/** Default bound on tracked (IP, email) keys. */
export const SIGN_IN_LIMITER_MAX_KEYS = 10_000;

export function createSignInLimiter(now: () => number = Date.now): FixedWindowLimiter {
  return createFixedWindowLimiter({ ...SIGN_IN_RATE_LIMIT, maxKeys: SIGN_IN_LIMITER_MAX_KEYS, now });
}

export interface SignInRateLimitOptions {
  readonly limiter: FixedWindowLimiter;
  readonly clientIp: ClientIpResolver;
}

/**
 * Hono middleware for the sign-in path. The caller decides which requests
 * reach it (see `routes.ts`). Requests whose client IP is unknown share one
 * bucket per email.
 */
export function signInRateLimit({ limiter, clientIp }: SignInRateLimitOptions): MiddlewareHandler {
  return async (c, next) => {
    const email = await readSignInEmail(c.req.raw);
    const key = `${clientIp(c) ?? 'unknown'}\n${email}`;
    const decision = limiter.consume(key);
    if (!decision.allowed) {
      c.header('Retry-After', String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
      return c.json({ error: 'too-many-attempts' }, 429);
    }
    return next();
  };
}
