import { z } from 'zod';
import { MAX_SIGNALING_MESSAGE_BYTES, PROTOCOL_VERSION } from './constants';

// Signaling protocol schemas shared by apps/web and apps/api.
// Source: design.md "packages/shared" message catalogue of the m2-random-video-chat spec.
// Every message carries `v: PROTOCOL_VERSION` and a `type` discriminator (R5.4).
// Every SDP/ICE message carries `matchId` and the Negotiation_Generation `gen` (R8.1, R8.9).
// All fields are bounded so that any valid message fits MAX_SIGNALING_MESSAGE_BYTES,
// and all fields are JSON scalars, arrays or plain objects so messages round-trip (R5.10).

/** Upper bound for the JSON-encoded size of an SDP string, leaving room for the envelope. */
export const MAX_SDP_ENCODED_BYTES = 15_000;
/** Upper bound for an ICE candidate line. */
export const MAX_ICE_CANDIDATE_LENGTH = 1_024;
/** Upper bound for the human-readable text of an `error` message. */
export const MAX_ERROR_MESSAGE_LENGTH = 256;

/** Printable ASCII only (no control characters). */
const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;
/** Printable ASCII plus CR and LF, which SDP uses as line terminators. */
const SDP_CHARSET = /^[\x20-\x7E\r\n]*$/;

/**
 * Opaque, unguessable Match_ID issued by the API_Server.
 * URL-safe characters only (fits UUIDs and base64url tokens).
 */
export const matchIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);

/** Server-owned Negotiation_Generation; starts at 1 and only the server increments it. */
export const generationSchema = z.number().int().positive();

/**
 * SDP text. ASCII only; its JSON-encoded form (with CR/LF escapes) must stay within
 * MAX_SDP_ENCODED_BYTES so the whole message always fits the size limit.
 */
export const sdpSchema = z
  .string()
  .min(1)
  .max(MAX_SDP_ENCODED_BYTES)
  .regex(SDP_CHARSET)
  .refine((sdp) => JSON.stringify(sdp).length <= MAX_SDP_ENCODED_BYTES, {
    message: 'SDP exceeds the encoded size limit',
  });

/**
 * ICE candidate in the shape of `RTCIceCandidate.toJSON()`. An empty `candidate`
 * string is the end-of-candidates marker.
 */
export const iceCandidateSchema = z.strictObject({
  candidate: z.string().max(MAX_ICE_CANDIDATE_LENGTH).regex(PRINTABLE_ASCII),
  sdpMid: z.string().max(64).regex(PRINTABLE_ASCII).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(65_535).nullable().optional(),
  usernameFragment: z.string().max(256).regex(PRINTABLE_ASCII).nullable().optional(),
});

const iceServerUrlSchema = z
  .string()
  .max(256)
  .regex(/^(stun|stuns|turn|turns):[\x21-\x7E]+$/);

/** One ICE server entry. TURN entries carry short-lived credentials (R9.1, R9.2). */
export const iceServerSchema = z.strictObject({
  urls: z.array(iceServerUrlSchema).min(1).max(4),
  username: z.string().min(1).max(256).regex(PRINTABLE_ASCII).optional(),
  credential: z.string().min(1).max(256).regex(PRINTABLE_ASCII).optional(),
});

/**
 * ICE_Config issued by the API_Server per Match and per resumption. STUN always,
 * TURN only when configured. Never contains the TURN shared secret (R9.3).
 */
export const iceConfigSchema = z.strictObject({
  iceServers: z.array(iceServerSchema).max(4),
});

/** Typed error codes carried by the server `error` message. */
export const ERROR_CODES = [
  // Rejected inbound message (R5.5); these mirror ParseErrorReason.
  'oversize',
  'invalid-json',
  'schema',
  'unsupported-version',
  // Per-connection rate limit exceeded (R5.6).
  'rate-limited',
  // Queue entry refused: attestation missing or outdated (R4.4).
  'attestation-required',
  // Queue entry refused: account not eligible for the tester cohort (R4.5, R6.5).
  'not-eligible',
  // Privacy_Mode join refused because no relay is configured (R9.5).
  'relay-unavailable',
  // A `resume` or `restart-ice` was refused without changing any state (stale Match_ID or
  // generation, not in Reconnect_Grace, not the Offerer, already restarted) (R7.5, R7.9).
  'request-rejected',
  // Unexpected server failure; no details are exposed.
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export const errorCodeSchema = z.enum(ERROR_CODES);

export const roleSchema = z.enum(['offerer', 'answerer']);
export type Role = z.infer<typeof roleSchema>;

/** How peers recover a resumed Match: keep the Peer_Connection or rebuild it (R7.5). */
export const renegotiateSchema = z.enum(['ice-restart', 'fresh']);
export type Renegotiate = z.infer<typeof renegotiateSchema>;

const v = z.literal(PROTOCOL_VERSION);
const sig = { matchId: matchIdSchema, gen: generationSchema };

export const clientMessage = z.discriminatedUnion('type', [
  z.strictObject({ v, type: z.literal('join'), privacyMode: z.boolean() }),
  z.strictObject({ v, type: z.literal('cancel') }),
  z.strictObject({ v, type: z.literal('next'), matchId: matchIdSchema }),
  z.strictObject({ v, type: z.literal('stop') }),
  z.strictObject({ v, type: z.literal('resume'), matchId: matchIdSchema, peerAlive: z.boolean() }),
  // Offerer only (R7.9).
  z.strictObject({ v, type: z.literal('restart-ice'), ...sig }),
  z.strictObject({ v, type: z.literal('peer-connected'), ...sig }),
  z.strictObject({
    v,
    type: z.literal('connect-failed'),
    ...sig,
    reason: z.enum(['timeout', 'ice-failed', 'relay-failed']),
  }),
  z.strictObject({ v, type: z.literal('offer'), ...sig, sdp: sdpSchema }),
  z.strictObject({ v, type: z.literal('answer'), ...sig, sdp: sdpSchema }),
  z.strictObject({ v, type: z.literal('ice'), ...sig, candidate: iceCandidateSchema }),
  z.strictObject({ v, type: z.literal('pong') }),
]);

export const helloStateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('idle') }),
  z.strictObject({ kind: z.literal('searching') }),
  z.strictObject({ kind: z.literal('resumable'), matchId: matchIdSchema, role: roleSchema }),
]);

export const matchEndedReasonSchema = z.enum([
  'next',
  'stop',
  'blocked',
  'timeout',
  'disconnect',
  'connect-failed',
]);

export const serverMessage = z.discriminatedUnion('type', [
  // First message after every accepted upgrade.
  z.strictObject({ v, type: z.literal('hello'), relayAvailable: z.boolean(), state: helloStateSchema }),
  z.strictObject({ v, type: z.literal('searching') }),
  z.strictObject({ v, type: z.literal('matched'), ...sig, role: roleSchema, iceConfig: iceConfigSchema }),
  z.strictObject({ v, type: z.literal('partner-reconnecting'), matchId: matchIdSchema }),
  // To the returning Tester. `privacyMode` echoes the setting the Tester joined with, so a
  // Peer_Connection rebuilt after a page reload keeps the relay-only policy (R9.4, R9.6).
  z.strictObject({
    v,
    type: z.literal('match-resumed'),
    ...sig,
    role: roleSchema,
    iceConfig: iceConfigSchema,
    privacyMode: z.boolean(),
    renegotiate: renegotiateSchema,
  }),
  // To the waiting partner. Carries a fresh ICE_Config so both peers apply new credentials
  // (`setConfiguration` on ice-restart, new Peer_Connection on fresh).
  z.strictObject({
    v,
    type: z.literal('partner-resumed'),
    ...sig,
    iceConfig: iceConfigSchema,
    renegotiate: renegotiateSchema,
  }),
  // To both peers after an accepted `restart-ice`. Carries a fresh ICE_Config per recipient
  // (relay-only in Privacy_Mode), applied with `setConfiguration` before the restart, so an
  // ICE restart never reuses expired TURN credentials.
  z.strictObject({
    v,
    type: z.literal('negotiation'),
    ...sig,
    reason: z.literal('ice-restart'),
    iceConfig: iceConfigSchema,
  }),
  z.strictObject({ v, type: z.literal('offer'), ...sig, sdp: sdpSchema }),
  z.strictObject({ v, type: z.literal('answer'), ...sig, sdp: sdpSchema }),
  z.strictObject({ v, type: z.literal('ice'), ...sig, candidate: iceCandidateSchema }),
  z.strictObject({ v, type: z.literal('partner-left'), matchId: matchIdSchema }),
  z.strictObject({ v, type: z.literal('match-ended'), matchId: matchIdSchema, reason: matchEndedReasonSchema }),
  z.strictObject({
    v,
    type: z.literal('error'),
    code: errorCodeSchema,
    message: z.string().max(MAX_ERROR_MESSAGE_LENGTH),
  }),
  z.strictObject({ v, type: z.literal('ping') }),
]);

export type IceCandidate = z.infer<typeof iceCandidateSchema>;
export type IceServer = z.infer<typeof iceServerSchema>;
export type IceConfig = z.infer<typeof iceConfigSchema>;
export type HelloState = z.infer<typeof helloStateSchema>;
export type MatchEndedReason = z.infer<typeof matchEndedReasonSchema>;
export type ClientMessage = z.infer<typeof clientMessage>;
export type ServerMessage = z.infer<typeof serverMessage>;
export type ClientMessageType = ClientMessage['type'];
export type ServerMessageType = ServerMessage['type'];
/** SDP and ICE messages, which are bound to a Match_ID and generation. */
export type SignalMessage<M extends { type: string }> = Extract<M, { type: 'offer' | 'answer' | 'ice' }>;

// ---------------------------------------------------------------------------
// parseSignalingMessage
// ---------------------------------------------------------------------------

export type ParseErrorReason = 'oversize' | 'invalid-json' | 'schema' | 'unsupported-version';

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: ParseErrorReason };

/** Raw WebSocket payload: text frame, or binary frame as bytes. */
export type RawSignalingPayload = string | Uint8Array | ArrayBuffer;

type Utf8Decoder = { decode(input: Uint8Array): string };
type Utf8DecoderConstructor = new (label: string, options: { fatal: boolean }) => Utf8Decoder;

let decoder: Utf8Decoder | null = null;
function decodeUtf8(bytes: Uint8Array): string {
  // TextDecoder exists in browsers and Node.js; it is looked up dynamically because the
  // shared package compiles without DOM or Node type libraries.
  if (decoder === null) {
    const Ctor = (globalThis as unknown as { TextDecoder: Utf8DecoderConstructor }).TextDecoder;
    decoder = new Ctor('utf-8', { fatal: true });
  }
  return decoder.decode(bytes);
}

/**
 * UTF-8 byte length of `text`, or any value above `limit` as soon as the limit is
 * exceeded. Lone surrogates count as 3 bytes (U+FFFD), matching TextEncoder.
 */
export function utf8ByteLength(text: string, limit = Number.POSITIVE_INFINITY): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return bytes;
  }
  return bytes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse one inbound Signaling_Message. Checks, in order: UTF-8 byte size against
 * `maxBytes` (before any JSON parsing), JSON syntax, protocol version, then the schema.
 * Never throws; returns the validated message or a typed error reason (R5.4, R5.5, R5.9).
 */
export function parseSignalingMessage<S extends z.ZodType>(
  raw: RawSignalingPayload,
  schema: S,
  maxBytes: number = MAX_SIGNALING_MESSAGE_BYTES,
): ParseResult<z.output<S>> {
  let text: string;
  if (typeof raw === 'string') {
    // Each UTF-16 code unit encodes to 1-3 UTF-8 bytes, so the length bounds the size.
    if (raw.length > maxBytes || utf8ByteLength(raw, maxBytes) > maxBytes) {
      return { ok: false, error: 'oversize' };
    }
    text = raw;
  } else {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.byteLength > maxBytes) return { ok: false, error: 'oversize' };
    try {
      text = decodeUtf8(bytes);
    } catch {
      return { ok: false, error: 'invalid-json' };
    }
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: 'invalid-json' };
  }

  if (isPlainObject(value) && 'v' in value && value['v'] !== PROTOCOL_VERSION) {
    return { ok: false, error: 'unsupported-version' };
  }

  const result = schema.safeParse(value);
  if (!result.success) return { ok: false, error: 'schema' };
  return { ok: true, message: result.data };
}

/** Serialize a message for sending. The inverse of `parseSignalingMessage` for valid messages. */
export function serializeSignalingMessage(message: ClientMessage | ServerMessage): string {
  return JSON.stringify(message);
}
