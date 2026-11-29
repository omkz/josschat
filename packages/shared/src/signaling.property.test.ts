import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_SIGNALING_MESSAGE_BYTES, PROTOCOL_VERSION } from './constants';
import {
  clientMessage,
  parseSignalingMessage,
  serializeSignalingMessage,
  serverMessage,
  utf8ByteLength,
  type ParseErrorReason,
  type RawSignalingPayload,
} from './signaling';
import {
  CLIENT_MESSAGE_TYPES,
  SERVER_MESSAGE_TYPES,
  clientMessageArb,
  clientMessageArbs,
  serverMessageArb,
  serverMessageArbs,
} from './testing/arbitraries';

const NUM_RUNS = 100;

// Feature: m2-random-video-chat, Property 1: Signaling round-trip
// **Validates: Requirements 5.10**
describe('Property 1: Signaling round-trip', () => {
  function expectRoundTrip(message: unknown, schema: typeof clientMessage | typeof serverMessage): void {
    const raw = serializeSignalingMessage(message as Parameters<typeof serializeSignalingMessage>[0]);
    const result = parseSignalingMessage(raw, schema);
    expect(result).toStrictEqual({ ok: true, message });
  }

  it('round-trips any valid client message', () => {
    fc.assert(
      fc.property(clientMessageArb, (message) => expectRoundTrip(message, clientMessage)),
      { numRuns: NUM_RUNS },
    );
  });

  it('round-trips any valid server message', () => {
    fc.assert(
      fc.property(serverMessageArb, (message) => expectRoundTrip(message, serverMessage)),
      { numRuns: NUM_RUNS },
    );
  });

  it.each(CLIENT_MESSAGE_TYPES)('round-trips client message type %s', (type) => {
    fc.assert(
      fc.property(clientMessageArbs[type], (message) => expectRoundTrip(message, clientMessage)),
      { numRuns: NUM_RUNS },
    );
  });

  it.each(SERVER_MESSAGE_TYPES)('round-trips server message type %s', (type) => {
    fc.assert(
      fc.property(serverMessageArbs[type], (message) => expectRoundTrip(message, serverMessage)),
      { numRuns: NUM_RUNS },
    );
  });

});

// Feature: m2-random-video-chat, Property 2: Oversized or malformed messages are rejected
// **Validates: Requirements 5.4, 5.5**
describe('Property 2: Oversized or malformed messages are rejected', () => {
  type Schema = typeof clientMessage | typeof serverMessage;
  type JsonObject = Record<string, unknown>;

  /** A valid message of either direction, paired with the schema it belongs to. */
  const validMessageArb: fc.Arbitrary<{ message: JsonObject; schema: Schema }> = fc.oneof(
    clientMessageArb.map((message) => ({ message: message as JsonObject, schema: clientMessage as Schema })),
    serverMessageArb.map((message) => ({ message: message as JsonObject, schema: serverMessage as Schema })),
  );
  const schemaArb = fc.constantFrom<Schema>(clientMessage, serverMessage);

  function expectRejected(raw: RawSignalingPayload, schema: Schema, error: ParseErrorReason): void {
    let result: ReturnType<typeof parseSignalingMessage> | undefined;
    expect(() => {
      result = parseSignalingMessage(raw, schema);
    }).not.toThrow();
    expect(result).toStrictEqual({ ok: false, error });
  }

  function isValidJson(text: string): boolean {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }

  const asciiBytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

  it('rejects text over the byte limit as oversize, including multi-byte text under the length limit', () => {
    // Padding a serialized valid message keeps the content otherwise acceptable,
    // so only the size check can reject it.
    const paddingCharArb = fc.constantFrom(' ', 'é', '€', '😀');
    fc.assert(
      fc.property(validMessageArb, paddingCharArb, fc.integer({ min: 1, max: 4_096 }), ({ message, schema }, pad, extra) => {
        const base = serializeSignalingMessage(message as Parameters<typeof serializeSignalingMessage>[0]);
        const missing = MAX_SIGNALING_MESSAGE_BYTES + extra - utf8ByteLength(base);
        const padBytes = utf8ByteLength(pad);
        const raw = base + pad.repeat(Math.max(0, Math.ceil(missing / padBytes)));
        expect(utf8ByteLength(raw)).toBeGreaterThan(MAX_SIGNALING_MESSAGE_BYTES);
        expectRejected(raw, schema, 'oversize');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects binary payloads over the byte limit as oversize', () => {
    fc.assert(
      fc.property(
        schemaArb,
        fc.integer({ min: 1, max: 4_096 }),
        fc.integer({ min: 0x20, max: 0x7e }),
        fc.boolean(),
        (schema, extra, byte, asArrayBuffer) => {
          const bytes = new Uint8Array(MAX_SIGNALING_MESSAGE_BYTES + extra).fill(byte);
          expectRejected(asArrayBuffer ? bytes.buffer : bytes, schema, 'oversize');
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects text that is not valid JSON as invalid-json', () => {
    // Arbitrary text, and truncated serializations of valid messages (never closed).
    const invalidTextArb = fc.oneof(
      fc.string({ maxLength: 200 }).filter((text) => !isValidJson(text)),
      validMessageArb.chain(({ message }) => {
        const full = JSON.stringify(message);
        return fc.integer({ min: 0, max: full.length - 1 }).map((end) => full.slice(0, end));
      }),
    );
    fc.assert(
      fc.property(invalidTextArb, schemaArb, (raw, schema) => expectRejected(raw, schema, 'invalid-json')),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects binary payloads that are not valid UTF-8 as invalid-json', () => {
    // These bytes never occur in well-formed UTF-8.
    const invalidByteArb = fc.constantFrom(0xc0, 0xc1, 0xf5, 0xfe, 0xff);
    fc.assert(
      fc.property(
        clientMessageArb,
        invalidByteArb,
        fc.nat(),
        (message, bad, position) => {
          // Client messages are ASCII-only, so one byte per character.
          const ascii = asciiBytes(serializeSignalingMessage(message));
          const at = position % (ascii.length + 1);
          const bytes = new Uint8Array(ascii.length + 1);
          bytes.set(ascii.subarray(0, at), 0);
          bytes[at] = bad;
          bytes.set(ascii.subarray(at), at + 1);
          expectRejected(bytes, clientMessage, 'invalid-json');
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects messages with an unsupported protocol version as unsupported-version', () => {
    const otherVersionArb = fc
      .oneof(fc.integer(), fc.double({ noNaN: true, noDefaultInfinity: true }), fc.string({ maxLength: 8 }), fc.boolean(), fc.constant(null), fc.constant([]), fc.constant({}))
      .filter((value) => JSON.stringify(value) !== JSON.stringify(PROTOCOL_VERSION));
    fc.assert(
      fc.property(validMessageArb, otherVersionArb, ({ message, schema }, version) => {
        expectRejected(JSON.stringify({ ...message, v: version }), schema, 'unsupported-version');
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('rejects well-formed JSON that violates the schema as schema', () => {
    const knownTypes = new Set<string>([...CLIENT_MESSAGE_TYPES, ...SERVER_MESSAGE_TYPES]);
    // No top-level field accepts any of these values.
    const wrongValueArb = fc.constantFrom<unknown>(null, [], { bogus: 1 });
    const mutatedArb: fc.Arbitrary<{ raw: string; schema: Schema }> = validMessageArb.chain(({ message, schema }) => {
      const keys = Object.keys(message);
      const fieldKeys = keys.filter((key) => key !== 'v');
      return fc
        .oneof(
          // Missing required field (every top-level field is required; dropping `v` skips the version check).
          fc.constantFrom(...keys).map((key) => {
            const copy = { ...message };
            delete copy[key];
            return copy;
          }),
          // Unknown extra field (all objects are strict).
          fc
            .string({ minLength: 1, maxLength: 12 })
            .filter((key) => !keys.includes(key))
            .map((key) => ({ ...message, [key]: 1 })),
          // Field of the wrong kind.
          fc.tuple(fc.constantFrom(...fieldKeys), wrongValueArb).map(([key, value]) => ({ ...message, [key]: value })),
          // Unknown message type.
          fc
            .string({ maxLength: 16 })
            .filter((type) => !knownTypes.has(type))
            .map((type) => ({ ...message, type })),
        )
        .map((mutated) => ({ raw: JSON.stringify(mutated), schema }));
    });
    // Valid JSON that is not an object.
    const nonObjectArb = fc
      .tuple(fc.oneof(fc.integer(), fc.string({ maxLength: 16 }), fc.boolean(), fc.constant(null), fc.array(fc.integer(), { maxLength: 4 })), schemaArb)
      .map(([value, schema]) => ({ raw: JSON.stringify(value), schema }));
    fc.assert(
      fc.property(fc.oneof({ weight: 4, arbitrary: mutatedArb }, { weight: 1, arbitrary: nonObjectArb }), ({ raw, schema }) =>
        expectRejected(raw, schema, 'schema'),
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
