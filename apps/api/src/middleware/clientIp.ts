/**
 * Client IP resolution for in-memory rate limits (R3.8). The result is used
 * only as a limiter key: it is never logged or stored (R15.5).
 */
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { normalizeIp } from '../infrastructure/ipAddress';

/** Upper bound on `X-Forwarded-For` hops examined; a longer chain is not walked further. */
const MAX_FORWARDED_HOPS = 16;

/**
 * Pure resolution from the direct peer address and the `X-Forwarded-For`
 * header. The header is honored only when the direct peer is a trusted proxy.
 * It is then walked from the right (the entry the nearest proxy appended),
 * skipping further trusted proxies; the first untrusted address is the client.
 * Entries to the left of it are client-controlled and ignored. If an entry is
 * malformed, the last trusted hop seen is used, so a forged header can only
 * group requests under the proxy address, never pick an arbitrary key.
 *
 * Returns null when the peer address is unknown or invalid.
 */
export function resolveClientIp(
  peerAddress: string | undefined,
  forwardedFor: string | undefined,
  trustedProxies: ReadonlySet<string>,
): string | null {
  const peer = peerAddress === undefined ? null : normalizeIp(peerAddress);
  if (peer === null) return null;
  if (!trustedProxies.has(peer) || forwardedFor === undefined) return peer;

  const hops = forwardedFor.split(',');
  let current = peer;
  for (let i = hops.length - 1, seen = 0; i >= 0 && seen < MAX_FORWARDED_HOPS; i -= 1, seen += 1) {
    const hop = normalizeIp(hops[i] ?? '');
    if (hop === null) return current;
    current = hop;
    if (!trustedProxies.has(hop)) return hop;
  }
  return current;
}

/** Direct peer address of a request served by `@hono/node-server`; undefined otherwise (e.g. `app.request` in tests). */
function peerAddressOf(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

export type ClientIpResolver = (c: Context) => string | null;

export function createClientIpResolver(trustedProxies: readonly string[]): ClientIpResolver {
  const trusted: ReadonlySet<string> = new Set(trustedProxies);
  return (c) => resolveClientIp(peerAddressOf(c), c.req.header('x-forwarded-for'), trusted);
}
