import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_INTERACTION_MESSAGE_BYTES,
  parseInteractionEvent,
  serializeInteractionEvent,
  type FireballThrow,
} from './interaction';
import { utf8ByteLength } from './signaling';

const event: FireballThrow = { v: 1, type: 'fireball-throw', matchId: 'm_0123456789abcdef', eventId: 1 };

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseInteractionEvent', () => {
  it('accepts a valid fireball-throw event', () => {
    expect(parseInteractionEvent(JSON.stringify(event))).toEqual({ ok: true, event });
  });

  it('rejects a 1025-byte message as oversize before JSON.parse', () => {
    const base = JSON.stringify({ ...event, pad: '' });
    const raw = base.replace('"pad":""', `"pad":"${'x'.repeat(MAX_INTERACTION_MESSAGE_BYTES + 1 - base.length)}"`);
    expect(utf8ByteLength(raw)).toBe(1025);
    const parse = vi.spyOn(JSON, 'parse');

    expect(parseInteractionEvent(raw)).toEqual({ ok: false, reason: 'oversize' });
    expect(parse).not.toHaveBeenCalled();
  });

  it('rejects an unknown protocol version', () => {
    expect(parseInteractionEvent(JSON.stringify({ ...event, v: 2 }))).toEqual({
      ok: false,
      reason: 'unsupported-version',
    });
  });

  it('rejects an unknown event type', () => {
    expect(parseInteractionEvent(JSON.stringify({ ...event, type: 'shield-raise' }))).toEqual({
      ok: false,
      reason: 'unknown-type',
    });
  });

  it('rejects an extra field', () => {
    expect(parseInteractionEvent(JSON.stringify({ ...event, timestamp: 123 }))).toEqual({
      ok: false,
      reason: 'invalid-fields',
    });
  });
});

describe('serializeInteractionEvent', () => {
  it('round-trips through parseInteractionEvent', () => {
    const sent: FireballThrow = { ...event, eventId: 2 ** 31 - 1 };
    expect(parseInteractionEvent(serializeInteractionEvent(sent))).toEqual({ ok: true, event: sent });
  });
});
