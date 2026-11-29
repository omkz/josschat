/**
 * Per-connection signaling rate limit (R5.6). Pure: no timers, the clock is
 * injected, so tests drive time explicitly.
 *
 * A token bucket admits `RATE_LIMIT_PER_SEC` messages per second with bursts
 * of up to `RATE_LIMIT_BURST`. A violation is one run of rejected messages:
 * it starts with the first message the bucket rejects and ends with the next
 * admitted message. The first message of a violation gets a `rate-limited`
 * reply; the rest of the run is discarded silently, so a flooding client
 * cannot make the server send at the flooding rate. A second violation that
 * starts within `RATE_LIMIT_VIOLATION_WINDOW_MS` of the previous one closes
 * the connection. While a client keeps flooding, refilled tokens admit a
 * message, which ends the run, and the next rejection starts the second
 * violation, so sustained abuse is closed within the window.
 */
import { RATE_LIMIT_BURST, RATE_LIMIT_PER_SEC } from '@josschat/shared';

/** A second violation within this time after the previous one closes the connection (R5.6). */
export const RATE_LIMIT_VIOLATION_WINDOW_MS = 10_000;

export interface TokenBucketOptions {
  readonly ratePerSec: number;
  readonly burst: number;
  /** Injected monotonic clock in milliseconds. */
  readonly now: () => number;
}

export interface TokenBucket {
  /** Takes one token if available. */
  tryTake(): boolean;
}

/** Starts full. A clock that moves backwards adds no tokens. */
export function createTokenBucket(options: TokenBucketOptions): TokenBucket {
  const { ratePerSec, burst, now } = options;
  let tokens = burst;
  let last = now();
  return {
    tryTake() {
      const t = now();
      const elapsed = t - last;
      if (elapsed > 0) {
        tokens = Math.min(burst, tokens + (elapsed * ratePerSec) / 1000);
        last = t;
      }
      if (tokens >= 1) {
        tokens -= 1;
        return true;
      }
      return false;
    },
  };
}

/**
 * - `allow`: process the message.
 * - `violation`: a new violation started; discard and reply `rate-limited`.
 * - `discard`: the current violation continues; discard without reply.
 * - `close`: second violation within the window; discard and close with 4008.
 */
export type RateLimitDecision = 'allow' | 'violation' | 'discard' | 'close';

export interface SignalingRateLimiterOptions {
  readonly now: () => number;
  readonly ratePerSec?: number;
  readonly burst?: number;
  readonly violationWindowMs?: number;
}

export interface SignalingRateLimiter {
  /** Counts one inbound message and decides what to do with it. */
  check(): RateLimitDecision;
}

export function createSignalingRateLimiter(options: SignalingRateLimiterOptions): SignalingRateLimiter {
  const {
    now,
    ratePerSec = RATE_LIMIT_PER_SEC,
    burst = RATE_LIMIT_BURST,
    violationWindowMs = RATE_LIMIT_VIOLATION_WINDOW_MS,
  } = options;
  const bucket = createTokenBucket({ ratePerSec, burst, now });
  let inViolation = false;
  let lastViolationAt: number | null = null;
  return {
    check() {
      if (bucket.tryTake()) {
        inViolation = false;
        return 'allow';
      }
      if (inViolation) return 'discard';
      inViolation = true;
      const t = now();
      const repeated = lastViolationAt !== null && t - lastViolationAt <= violationWindowMs;
      lastViolationAt = t;
      return repeated ? 'close' : 'violation';
    },
  };
}
