import { z } from 'zod';
import { matchIdSchema, utf8ByteLength } from './signaling';

/** Text chat protocol (M6.1), carried over its own RTCDataChannel. */
export const CHAT_PROTOCOL_VERSION = 1;
export const CHAT_CHANNEL_LABEL = 'josschat-chat';
/** PROVISIONAL. Longest message, in Unicode code points. */
export const MAX_CHAT_CODE_POINTS = 500;
/**
 * Frames above this UTF-8 byte size are rejected before JSON parsing. 500 code
 * points take at most 2,000 bytes as 4-byte emoji, or 3,000 bytes as 6-byte JSON
 * escapes (control characters, lone surrogates), plus an envelope under 200 bytes.
 */
export const MAX_CHAT_MESSAGE_BYTES = 4096;

/** Unicode code points of `text` (an emoji in a surrogate pair counts once). */
export function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

/** The first `max` code points of `text`, never splitting a surrogate pair. */
export function truncateCodePoints(text: string, max: number): string {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (count === max) return text.slice(0, i);
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return text;
}

/** True when `text` has no visible content (empty or only whitespace). */
export function isBlankChatText(text: string): boolean {
  return text.trim().length === 0;
}

const chatTextSchema = z
  .string()
  .refine((text) => !isBlankChatText(text), 'blank')
  .refine((text) => codePointLength(text) <= MAX_CHAT_CODE_POINTS, 'too-long');

/** One chat message. No user, timing or media fields. Strict: unknown fields are rejected. */
export const chatMessageSchema = z.strictObject({
  v: z.literal(CHAT_PROTOCOL_VERSION),
  type: z.literal('chat'),
  matchId: matchIdSchema,
  messageId: z
    .number()
    .int()
    .min(1)
    .max(2 ** 31 - 1),
  text: chatTextSchema,
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

export type ChatParseError = 'not-text' | 'oversize' | 'invalid-json' | 'unsupported-version' | 'unknown-type' | 'invalid-fields';
export type ChatParseResult = { ok: true; message: ChatMessage } | { ok: false; reason: ChatParseError };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse one inbound chat frame. Checks, in order: text frame, UTF-8 byte size (before any
 * JSON parsing), JSON syntax, protocol version, type, then the strict schema. Never throws.
 */
export function parseChatMessage(raw: unknown): ChatParseResult {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-text' };
  // Each UTF-16 code unit encodes to 1-3 UTF-8 bytes, so the length bounds the size.
  if (raw.length > MAX_CHAT_MESSAGE_BYTES || utf8ByteLength(raw, MAX_CHAT_MESSAGE_BYTES) > MAX_CHAT_MESSAGE_BYTES) {
    return { ok: false, reason: 'oversize' };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (isPlainObject(value)) {
    if ('v' in value && value['v'] !== CHAT_PROTOCOL_VERSION) return { ok: false, reason: 'unsupported-version' };
    if ('type' in value && value['type'] !== 'chat') return { ok: false, reason: 'unknown-type' };
  }
  const result = chatMessageSchema.safeParse(value);
  if (!result.success) return { ok: false, reason: 'invalid-fields' };
  return { ok: true, message: result.data };
}

/** Serialize a message for sending. The inverse of `parseChatMessage` for valid messages. */
export function serializeChatMessage(message: ChatMessage): string {
  return JSON.stringify(message);
}
