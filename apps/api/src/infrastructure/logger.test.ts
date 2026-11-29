import { describe, expect, it } from 'vitest';
import { createLogger, sanitizeLogFields, type LogFields, type LogLevel } from './logger';

function capture() {
  const lines: { level: LogLevel; line: string }[] = [];
  const logger = createLogger({ sink: (level, line) => lines.push({ level, line }), now: () => 0 });
  return { logger, lines };
}

const EMAIL = 'tester@example.com';
const IPV4 = '203.0.113.7';
const IPV6 = '2001:db8::1';
const SDP = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-';
const CANDIDATE = 'candidate:842163049 1 udp 1677729535 203.0.113.7 46154 typ srflx';

describe('logger (R15.2)', () => {
  it('writes the event and allowlisted fields as one JSON line', () => {
    const { logger, lines } = capture();
    logger.warn('match.ended', {
      testerId: 'usr_abc123',
      matchId: 'm-42',
      socketGeneration: 3,
      negotiationGeneration: 1,
      durationMs: 1234.6,
      statusCode: 1008,
      code: 'rate-limited',
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe('warn');
    expect(JSON.parse(lines[0]?.line ?? '')).toEqual({
      ts: '1970-01-01T00:00:00.000Z',
      level: 'warn',
      event: 'match.ended',
      testerId: 'usr_abc123',
      matchId: 'm-42',
      socketGeneration: 3,
      negotiationGeneration: 1,
      durationMs: 1235,
      statusCode: 1008,
      code: 'rate-limited',
    });
  });

  it('drops fields outside the allowlist', () => {
    const { logger, lines } = capture();
    const fields = {
      matchId: 'm-1',
      email: EMAIL,
      ip: IPV4,
      remoteAddress: IPV6,
      sdp: SDP,
      candidate: CANDIDATE,
      password: 'hunter2-password',
      cookie: 'session=secret-token',
    } as unknown as LogFields;
    logger.info('ws.open', fields);
    const record = JSON.parse(lines[0]?.line ?? '') as Record<string, unknown>;
    expect(Object.keys(record).sort()).toEqual(['event', 'level', 'matchId', 'ts']);
    for (const leaked of [EMAIL, IPV4, IPV6, 'v=0', 'candidate:', 'hunter2', 'secret-token']) {
      expect(lines[0]?.line).not.toContain(leaked);
    }
  });

  it('drops allowlisted fields whose values look like personal or connection data', () => {
    const sanitized = sanitizeLogFields({
      testerId: EMAIL,
      matchId: IPV4,
      code: SDP,
      socketGeneration: IPV6,
      durationMs: -1,
      statusCode: Number.NaN,
    });
    expect(sanitized).toEqual({});
  });

  it('replaces an invalid event name instead of echoing it', () => {
    const { logger, lines } = capture();
    logger.error(`login failed for ${EMAIL}`);
    expect(JSON.parse(lines[0]?.line ?? '')).toMatchObject({ event: 'log.invalid-event' });
    expect(lines[0]?.line).not.toContain(EMAIL);
  });

  it('ignores non-object field arguments', () => {
    expect(sanitizeLogFields(null)).toEqual({});
    expect(sanitizeLogFields(SDP)).toEqual({});
  });
});
