import { describe, expect, it } from 'vitest';
import { resolveClientIp } from './clientIp';

const LOOPBACK: ReadonlySet<string> = new Set(['127.0.0.1', '::1']);
const NONE: ReadonlySet<string> = new Set();

describe('resolveClientIp', () => {
  it('uses the direct peer when no proxy is trusted, ignoring X-Forwarded-For', () => {
    expect(resolveClientIp('203.0.113.9', '198.51.100.1', NONE)).toBe('203.0.113.9');
  });

  it('ignores X-Forwarded-For from an untrusted peer', () => {
    expect(resolveClientIp('203.0.113.9', '198.51.100.1', LOOPBACK)).toBe('203.0.113.9');
  });

  it('normalizes IPv4-mapped peers before the trust check', () => {
    expect(resolveClientIp('::ffff:127.0.0.1', '198.51.100.1', LOOPBACK)).toBe('198.51.100.1');
  });

  it('takes the rightmost untrusted hop, so a client-supplied prefix cannot pick the key', () => {
    expect(resolveClientIp('127.0.0.1', '1.2.3.4, 198.51.100.1', LOOPBACK)).toBe('198.51.100.1');
    expect(resolveClientIp('127.0.0.1', '198.51.100.1, ::1', LOOPBACK)).toBe('198.51.100.1');
  });

  it('falls back to the last trusted hop on a malformed entry', () => {
    expect(resolveClientIp('127.0.0.1', 'garbage', LOOPBACK)).toBe('127.0.0.1');
    expect(resolveClientIp('127.0.0.1', '198.51.100.1, unknown', LOOPBACK)).toBe('127.0.0.1');
  });

  it('uses the trusted peer when the header is absent or only lists trusted hops', () => {
    expect(resolveClientIp('127.0.0.1', undefined, LOOPBACK)).toBe('127.0.0.1');
    expect(resolveClientIp('127.0.0.1', '::1', LOOPBACK)).toBe('::1');
  });

  it('returns null for an unknown or invalid peer', () => {
    expect(resolveClientIp(undefined, '198.51.100.1', LOOPBACK)).toBeNull();
    expect(resolveClientIp('not-an-ip', undefined, LOOPBACK)).toBeNull();
  });
});
