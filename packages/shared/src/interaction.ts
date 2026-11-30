import { z } from 'zod';
import { matchIdSchema, utf8ByteLength } from './signaling';

/** Cross-screen interaction protocol (M3.1), carried over an RTCDataChannel. */
export const INTERACTION_PROTOCOL_VERSION = 1;
export const INTERACTION_CHANNEL_LABEL = 'josschat-interaction';
/** Messages above this UTF-8 byte size are rejected before JSON parsing (R2.3). */
export const MAX_INTERACTION_MESSAGE_BYTES = 1024;

/**
 * One Fireball throw. No timing, landmark, media, user or timestamp fields (R2.1, R2.2).
 * Strict: unknown fields are rejected (R2.4).
 */
export const fireballThrowSchema = z.strictObject({
  v: z.literal(INTERACTION_PROTOCOL_VERSION),
  type: z.literal('fireball-throw'),
  matchId: matchIdSchema,
  eventId: z
    .number()
    .int()
    .min(1)
    .max(2 ** 31 - 1),
});

export type FireballThrow = z.infer<typeof fireballThrowSchema>;

export type InteractionParseError =
  | 'not-text'
  | 'oversize'
  | 'invalid-json'
  | 'unsupported-version'
  | 'unknown-type'
  | 'invalid-fields';

export type InteractionParseResult =
  | { ok: true; event: FireballThrow }
  | { ok: false; reason: InteractionParseError };

const KNOWN_TYPES: ReadonlySet<unknown> = new Set(['fireball-throw']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse one inbound interaction message. Checks, in order: text frame, UTF-8 byte size
 * (before any JSON parsing), JSON syntax, protocol version, event type, then the strict
 * schema. Never throws; returns the validated event or a reason code (R2.3, R2.4).
 */
export function parseInteractionEvent(raw: unknown): InteractionParseResult {
  if (typeof raw !== 'string') return { ok: false, reason: 'not-text' };

  // Each UTF-16 code unit encodes to 1-3 UTF-8 bytes, so the length bounds the size.
  if (
    raw.length > MAX_INTERACTION_MESSAGE_BYTES ||
    utf8ByteLength(raw, MAX_INTERACTION_MESSAGE_BYTES) > MAX_INTERACTION_MESSAGE_BYTES
  ) {
    return { ok: false, reason: 'oversize' };
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }

  if (isPlainObject(value)) {
    if ('v' in value && value['v'] !== INTERACTION_PROTOCOL_VERSION) {
      return { ok: false, reason: 'unsupported-version' };
    }
    if ('type' in value && !KNOWN_TYPES.has(value['type'])) {
      return { ok: false, reason: 'unknown-type' };
    }
  }

  const result = fireballThrowSchema.safeParse(value);
  if (!result.success) return { ok: false, reason: 'invalid-fields' };
  return { ok: true, event: result.data };
}

/** Serialize an event for sending. The inverse of `parseInteractionEvent` for valid events. */
export function serializeInteractionEvent(event: FireballThrow): string {
  return JSON.stringify(event);
}
