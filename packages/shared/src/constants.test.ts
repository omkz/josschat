import { describe, expect, it } from 'vitest';
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  INITIAL_NEGOTIATION_GENERATION,
  MAX_NEGOTIATION_GENERATION,
  MAX_SIGNALING_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  REMATCH_COOLDOWN_MS,
  REPORT_REASONS,
  REPORT_RATE_LIMIT,
  SIGN_IN_RATE_LIMIT,
  reportReasonSchema,
} from './index';

describe('shared constants', () => {
  it('match the design constants table', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MAX_SIGNALING_MESSAGE_BYTES).toBe(16_384);
    expect(REMATCH_COOLDOWN_MS).toBe(5_000);
    expect(INITIAL_NEGOTIATION_GENERATION).toBe(1);
    expect(MAX_NEGOTIATION_GENERATION).toBe(8);
    expect(SIGN_IN_RATE_LIMIT).toEqual({ limit: 5, windowMs: 60_000 });
    expect(REPORT_RATE_LIMIT).toEqual({ limit: 10, windowMs: 3_600_000 });
    expect(BACKOFF_MIN_MS).toBeLessThan(BACKOFF_MAX_MS);
  });

  it('freezes rate-limit objects', () => {
    expect(Object.isFrozen(SIGN_IN_RATE_LIMIT)).toBe(true);
    expect(Object.isFrozen(REPORT_RATE_LIMIT)).toBe(true);
  });
});

describe('REPORT_REASONS', () => {
  it('is a non-empty list of unique values', () => {
    expect(REPORT_REASONS.length).toBeGreaterThan(0);
    expect(new Set(REPORT_REASONS).size).toBe(REPORT_REASONS.length);
  });

  it('accepts every listed reason and rejects unknown ones', () => {
    for (const reason of REPORT_REASONS) {
      expect(reportReasonSchema.safeParse(reason).success).toBe(true);
    }
    expect(reportReasonSchema.safeParse('not-a-reason').success).toBe(false);
    expect(reportReasonSchema.safeParse(1).success).toBe(false);
  });
});
