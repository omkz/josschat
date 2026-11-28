/**
 * Request_Token pattern: a monotonically increasing generation number held
 * per resource type. An async request captures the current value when it is
 * issued; when it settles, the captured value is compared with the current
 * one. A mismatch means the result is stale (cancelled, stopped, disposed,
 * effect changed, navigated away) and must not be used.
 */
export interface RequestTokenSource {
  /** Current token value. */
  current(): number;
  /** Make every outstanding request stale. Returns the new token value. */
  invalidate(): number;
  /** True if `token` is still the current value. */
  isCurrent(token: number): boolean;
}

export function createRequestTokenSource(): RequestTokenSource {
  let token = 0;
  return {
    current: () => token,
    invalidate: () => ++token,
    isCurrent: (candidate) => candidate === token,
  };
}

export type RequestTokenResult<T> =
  | { readonly status: "current"; readonly value: T }
  | { readonly status: "stale" };

/** Releases a resource acquired by a request that turned out to be stale. */
export type ReleaseStale<T> = (value: T) => void | Promise<void>;

/**
 * Runs `request` under the token captured at call time.
 *
 * - Resolves while current: returns `{ status: "current", value }`.
 * - Resolves while stale: calls `release(value)` immediately (errors from
 *   `release` are swallowed) and returns `{ status: "stale" }`. The caller
 *   must not register or use the value.
 * - Rejects while current: rethrows the original error.
 * - Rejects while stale: discards the error and returns `{ status: "stale" }`.
 *
 * Callers that want a new request to supersede earlier ones call
 * `source.invalidate()` before calling this helper. Requests issued under the
 * same token (for example two models loaded for one effect) stay current
 * together until the next invalidation.
 */
export async function withRequestToken<T>(
  source: RequestTokenSource,
  request: () => Promise<T>,
  release?: ReleaseStale<T>,
): Promise<RequestTokenResult<T>> {
  const token = source.current();
  let value: T;
  try {
    value = await request();
  } catch (error: unknown) {
    if (!source.isCurrent(token)) {
      return { status: "stale" };
    }
    throw error;
  }

  if (source.isCurrent(token)) {
    return { status: "current", value };
  }

  if (release) {
    try {
      // Fire and forget: a stale resource must not delay or fail the caller.
      void Promise.resolve(release(value)).catch(() => undefined);
    } catch {
      // A failing release must not surface through a stale result.
    }
  }
  return { status: "stale" };
}
