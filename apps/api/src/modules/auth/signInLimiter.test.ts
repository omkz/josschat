import { SIGN_IN_RATE_LIMIT } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import {
  createFixedWindowLimiter,
  createSignInLimiter,
  normalizeEmail,
  readSignInEmail,
  type FixedWindowLimiterOptions,
} from './signInLimiter';

function makeLimiter(overrides: Partial<FixedWindowLimiterOptions> = {}) {
  const clock = { time: 1_000 };
  const limiter = createFixedWindowLimiter({
    limit: 5,
    windowMs: 60_000,
    maxKeys: 100,
    now: () => clock.time,
    ...overrides,
  });
  return { limiter, clock };
}

describe('createFixedWindowLimiter', () => {
  it('allows `limit` attempts per window and rejects the next with the remaining time', () => {
    const { limiter, clock } = makeLimiter();
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.consume('k')).toEqual({ allowed: true });
      clock.time += 1_000;
    }
    // Window started at 1_000; now is 6_000.
    expect(limiter.consume('k')).toEqual({ allowed: false, retryAfterMs: 55_000 });
    clock.time = 60_999;
    expect(limiter.consume('k').allowed).toBe(false);
  });

  it('allows attempts again once the window has passed', () => {
    const { limiter, clock } = makeLimiter();
    for (let i = 0; i < 6; i += 1) limiter.consume('k');
    clock.time += 60_000;
    expect(limiter.consume('k')).toEqual({ allowed: true });
  });

  it('counts keys independently', () => {
    const { limiter } = makeLimiter();
    for (let i = 0; i < 5; i += 1) limiter.consume('a');
    expect(limiter.consume('a').allowed).toBe(false);
    expect(limiter.consume('b')).toEqual({ allowed: true });
  });

  it('prunes expired keys', () => {
    const { limiter, clock } = makeLimiter();
    for (let i = 0; i < 50; i += 1) limiter.consume(`key-${i}`);
    expect(limiter.size).toBe(50);
    clock.time += 60_000;
    limiter.consume('fresh');
    expect(limiter.size).toBe(1);
  });

  it('never holds more than maxKeys, evicting the oldest window', () => {
    const { limiter, clock } = makeLimiter({ maxKeys: 3 });
    for (const key of ['a', 'b', 'c', 'd']) {
      limiter.consume(key);
      clock.time += 1;
    }
    expect(limiter.size).toBe(3);
    // 'a' was evicted and starts a new window; 'd' keeps its count.
    expect(limiter.consume('a')).toEqual({ allowed: true });
    expect(limiter.size).toBe(3);
  });

  it('starts a fresh window when the clock moves backwards', () => {
    const { limiter, clock } = makeLimiter();
    for (let i = 0; i < 6; i += 1) limiter.consume('k');
    clock.time -= 500;
    expect(limiter.consume('k')).toEqual({ allowed: true });
  });

  it.each([
    { limit: 0 },
    { limit: 1.5 },
    { windowMs: 0 },
    { windowMs: Number.NaN },
    { maxKeys: 0 },
  ])('rejects invalid options %o', (overrides) => {
    expect(() => makeLimiter(overrides)).toThrow(RangeError);
  });
});

describe('createSignInLimiter', () => {
  it('uses SIGN_IN_RATE_LIMIT (5 per minute)', () => {
    let time = 0;
    const limiter = createSignInLimiter(() => time);
    for (let i = 0; i < SIGN_IN_RATE_LIMIT.limit; i += 1) expect(limiter.consume('k').allowed).toBe(true);
    expect(limiter.consume('k').allowed).toBe(false);
    time = SIGN_IN_RATE_LIMIT.windowMs;
    expect(limiter.consume('k').allowed).toBe(true);
  });
});

describe('normalizeEmail', () => {
  it('trims and lowercases', () => {
    expect(normalizeEmail('  Tester@Example.COM ')).toBe('tester@example.com');
  });

  it('maps non-strings to the empty string', () => {
    expect(normalizeEmail(undefined)).toBe('');
    expect(normalizeEmail(42)).toBe('');
    expect(normalizeEmail({ email: 'x' })).toBe('');
  });

  it('bounds the length', () => {
    expect(normalizeEmail('a'.repeat(5_000))).toHaveLength(320);
  });
});

describe('readSignInEmail', () => {
  const post = (body: string | null) =>
    new Request('http://localhost/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

  it('reads the email without consuming the original body', async () => {
    const raw = JSON.stringify({ email: 'Tester@Example.com', password: 'secret-password' });
    const request = post(raw);
    expect(await readSignInEmail(request)).toBe('tester@example.com');
    expect(request.bodyUsed).toBe(false);
    expect(await request.text()).toBe(raw);
  });

  it.each([null, '', 'not json', '[]', '"text"', '{"email":7}'])('returns "" for body %j', async (body) => {
    expect(await readSignInEmail(post(body))).toBe('');
  });
});
