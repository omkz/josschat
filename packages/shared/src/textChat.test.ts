import { describe, expect, it } from 'vitest';
import {
  CHAT_PROTOCOL_VERSION,
  MAX_CHAT_CODE_POINTS,
  MAX_CHAT_MESSAGE_BYTES,
  codePointLength,
  isBlankChatText,
  parseChatMessage,
  serializeChatMessage,
  truncateCodePoints,
  type ChatMessage,
} from './textChat';
import { utf8ByteLength } from './signaling';

const MATCH_ID = '0b6f7c2e-8d1a-4c3b-9e5f-1a2b3c4d5e6f';

function message(text: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { v: CHAT_PROTOCOL_VERSION, type: 'chat', matchId: MATCH_ID, messageId: 1, text, ...overrides };
}

describe('code points', () => {
  it('counts an emoji in a surrogate pair once and never splits it', () => {
    expect(codePointLength('a😀b')).toBe(3);
    expect(truncateCodePoints('😀😀😀', 2)).toBe('😀😀');
    expect(truncateCodePoints('ab', 5)).toBe('ab');
  });

  it('treats whitespace-only text as blank', () => {
    expect(isBlankChatText('  \n\t ')).toBe(true);
    expect(isBlankChatText(' hi ')).toBe(false);
  });
});

describe('parseChatMessage', () => {
  it('round-trips text and emoji', () => {
    const sent = message('Hello 👋🏽 — ¿qué tal? 🇯🇵\nsecond line');
    expect(parseChatMessage(serializeChatMessage(sent))).toEqual({ ok: true, message: sent });
  });

  it('fits 500 code points in the worst cases: 4-byte emoji and 6-byte JSON escapes', () => {
    const emoji = '😀'.repeat(MAX_CHAT_CODE_POINTS);
    const escapes = '\u0001'.repeat(MAX_CHAT_CODE_POINTS);
    const loneSurrogates = '\ud800x'.repeat(MAX_CHAT_CODE_POINTS / 2);
    for (const text of [emoji, escapes, loneSurrogates]) {
      expect(codePointLength(text)).toBe(MAX_CHAT_CODE_POINTS);
      const raw = serializeChatMessage(message(text, { messageId: 2 ** 31 - 1 }));
      expect(utf8ByteLength(raw)).toBeLessThanOrEqual(MAX_CHAT_MESSAGE_BYTES);
      expect(parseChatMessage(raw).ok).toBe(true);
    }
  });

  it('rejects 501 code points, blank text and oversize frames', () => {
    expect(parseChatMessage(serializeChatMessage(message('😀'.repeat(MAX_CHAT_CODE_POINTS + 1))))).toEqual({ ok: false, reason: 'invalid-fields' });
    expect(parseChatMessage(serializeChatMessage(message('   \n')))).toEqual({ ok: false, reason: 'invalid-fields' });
    expect(parseChatMessage(serializeChatMessage(message('')))).toEqual({ ok: false, reason: 'invalid-fields' });
    expect(parseChatMessage('x'.repeat(MAX_CHAT_MESSAGE_BYTES + 1))).toEqual({ ok: false, reason: 'oversize' });
  });

  it('rejects non-text, bad JSON, other versions and types, and unknown or wrong fields', () => {
    expect(parseChatMessage(new ArrayBuffer(4))).toEqual({ ok: false, reason: 'not-text' });
    expect(parseChatMessage('{')).toEqual({ ok: false, reason: 'invalid-json' });
    expect(parseChatMessage(JSON.stringify({ ...message('hi'), v: 2 }))).toEqual({ ok: false, reason: 'unsupported-version' });
    expect(parseChatMessage(JSON.stringify({ ...message('hi'), type: 'fireball-throw' }))).toEqual({ ok: false, reason: 'unknown-type' });
    expect(parseChatMessage(JSON.stringify({ ...message('hi'), html: '<b>' }))).toEqual({ ok: false, reason: 'invalid-fields' });
    expect(parseChatMessage(JSON.stringify({ ...message('hi'), messageId: 0 }))).toEqual({ ok: false, reason: 'invalid-fields' });
    expect(parseChatMessage(JSON.stringify({ ...message('hi'), matchId: 'nope' }))).toEqual({ ok: false, reason: 'invalid-fields' });
    expect(parseChatMessage(JSON.stringify({ ...message('hi'), text: 5 }))).toEqual({ ok: false, reason: 'invalid-fields' });
  });
});
