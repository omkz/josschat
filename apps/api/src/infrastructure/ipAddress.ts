import { isIP } from 'node:net';

const IPV4_MAPPED_PREFIX = '::ffff:';

/**
 * Canonical form of an IP address, or null when the input is not exactly one
 * IPv4 or IPv6 address (no port, brackets or zone). IPv6 is lowercased and an
 * IPv4-mapped IPv6 address (`::ffff:127.0.0.1`, as Node reports IPv4 peers on
 * dual-stack sockets) becomes its IPv4 form, so one client has one key.
 */
export function normalizeIp(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6) return null;
  if (value.startsWith(IPV4_MAPPED_PREFIX)) {
    const mapped = value.slice(IPV4_MAPPED_PREFIX.length);
    if (isIP(mapped) === 4) return mapped;
  }
  return value;
}
