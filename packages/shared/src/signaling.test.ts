import { describe, expect, it } from 'vitest';
import {
  ERROR_CODES,
  MAX_ERROR_MESSAGE_LENGTH,
  MAX_ICE_CANDIDATE_LENGTH,
  MAX_SDP_ENCODED_BYTES,
  MAX_SIGNALING_MESSAGE_BYTES,
  clientMessage,
  parseSignalingMessage,
  serializeSignalingMessage,
  serverMessage,
  utf8ByteLength,
  type ClientMessage,
  type ClientMessageType,
  type ServerMessage,
  type ServerMessageType,
} from './index';

const matchId = 'm_0123456789abcdef';
const iceConfig = {
  iceServers: [
    { urls: ['stun:stun.example.org:3478'] },
    { urls: ['turn:turn.example.org:3478?transport=udp'], username: '1700000000:abc', credential: 'c2VjcmV0' },
  ],
};

describe('parseSignalingMessage', () => {
  it('accepts a valid client offer and returns the typed message', () => {
    const raw = JSON.stringify({ v: 1, type: 'offer', matchId, gen: 1, sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' });
    const result = parseSignalingMessage(raw, clientMessage);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message.type).toBe('offer');
  });

  it('accepts bytes as well as text', () => {
    const bytes = new Uint8Array([...'{"v":1,"type":"pong"}'].map((c) => c.charCodeAt(0)));
    expect(parseSignalingMessage(bytes, clientMessage)).toEqual({ ok: true, message: { v: 1, type: 'pong' } });
  });

  it('returns typed errors in check order', () => {
    expect(parseSignalingMessage('x'.repeat(MAX_SIGNALING_MESSAGE_BYTES + 1), clientMessage)).toEqual({
      ok: false,
      error: 'oversize',
    });
    expect(parseSignalingMessage('{not json', clientMessage)).toEqual({ ok: false, error: 'invalid-json' });
    expect(parseSignalingMessage('{"v":2,"type":"pong"}', clientMessage)).toEqual({
      ok: false,
      error: 'unsupported-version',
    });
    expect(parseSignalingMessage('{"type":"pong"}', clientMessage)).toEqual({ ok: false, error: 'schema' });
    expect(parseSignalingMessage('{"v":1,"type":"offer","matchId":"short","gen":1,"sdp":"v=0"}', clientMessage)).toEqual(
      { ok: false, error: 'schema' },
    );
  });

  it('rejects SDP/ICE messages without matchId or a positive integer gen', () => {
    const base = { v: 1, type: 'ice', matchId, gen: 1, candidate: { candidate: '' } };
    expect(parseSignalingMessage(JSON.stringify(base), clientMessage).ok).toBe(true);
    const { matchId: _omit, ...noMatch } = base;
    expect(parseSignalingMessage(JSON.stringify(noMatch), clientMessage).ok).toBe(false);
    expect(parseSignalingMessage(JSON.stringify({ ...base, gen: 0 }), clientMessage).ok).toBe(false);
    expect(parseSignalingMessage(JSON.stringify({ ...base, gen: 1.5 }), clientMessage).ok).toBe(false);
  });

  it('counts UTF-8 bytes, not UTF-16 code units, against the limit', () => {
    const multiByte = '€'.repeat(Math.ceil(MAX_SIGNALING_MESSAGE_BYTES / 3) + 1);
    expect(multiByte.length).toBeLessThan(MAX_SIGNALING_MESSAGE_BYTES);
    expect(parseSignalingMessage(multiByte, clientMessage)).toEqual({ ok: false, error: 'oversize' });
    expect(utf8ByteLength('a€😀')).toBe(1 + 3 + 4);
  });
});

describe('resumption messages', () => {
  it('give both peers a fresh ICE_Config and the returning peer its privacy mode', () => {
    const resumed: ServerMessage = {
      v: 1,
      type: 'match-resumed',
      matchId,
      gen: 2,
      role: 'answerer',
      iceConfig,
      privacyMode: true,
      renegotiate: 'fresh',
    };
    const partner: ServerMessage = { v: 1, type: 'partner-resumed', matchId, gen: 2, iceConfig, renegotiate: 'fresh' };
    for (const message of [resumed, partner]) {
      expect(parseSignalingMessage(serializeSignalingMessage(message), serverMessage)).toEqual({ ok: true, message });
    }
    const { iceConfig: _omit, ...partnerWithoutIce } = partner;
    expect(serverMessage.safeParse(partnerWithoutIce).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Task 1.3: example-based coverage of every message type, invalid fields,
// unsupported versions and the 16 KiB size limit (R17.1, R5.4, R5.5).
// ---------------------------------------------------------------------------

const sdp = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
const candidate = {
  candidate: 'candidate:842163049 1 udp 1677729535 203.0.113.7 46154 typ srflx raddr 0.0.0.0 rport 0',
  sdpMid: '0',
  sdpMLineIndex: 0,
  usernameFragment: 'abcd',
};

const validClientMessages: Record<ClientMessageType, ClientMessage> = {
  join: { v: 1, type: 'join', privacyMode: false },
  cancel: { v: 1, type: 'cancel' },
  next: { v: 1, type: 'next', matchId },
  stop: { v: 1, type: 'stop' },
  resume: { v: 1, type: 'resume', matchId, peerAlive: true },
  'restart-ice': { v: 1, type: 'restart-ice', matchId, gen: 3 },
  'peer-connected': { v: 1, type: 'peer-connected', matchId, gen: 1 },
  'connect-failed': { v: 1, type: 'connect-failed', matchId, gen: 1, reason: 'relay-failed' },
  offer: { v: 1, type: 'offer', matchId, gen: 1, sdp },
  answer: { v: 1, type: 'answer', matchId, gen: 1, sdp },
  ice: { v: 1, type: 'ice', matchId, gen: 1, candidate },
  pong: { v: 1, type: 'pong' },
};

const validServerMessages: Record<ServerMessageType, ServerMessage> = {
  hello: { v: 1, type: 'hello', relayAvailable: true, state: { kind: 'resumable', matchId, role: 'offerer' } },
  searching: { v: 1, type: 'searching' },
  matched: { v: 1, type: 'matched', matchId, gen: 1, role: 'offerer', iceConfig },
  'partner-reconnecting': { v: 1, type: 'partner-reconnecting', matchId },
  'match-resumed': {
    v: 1,
    type: 'match-resumed',
    matchId,
    gen: 2,
    role: 'offerer',
    iceConfig,
    privacyMode: false,
    renegotiate: 'ice-restart',
  },
  'partner-resumed': { v: 1, type: 'partner-resumed', matchId, gen: 2, iceConfig, renegotiate: 'ice-restart' },
  negotiation: { v: 1, type: 'negotiation', matchId, gen: 2, reason: 'ice-restart', iceConfig },
  offer: { v: 1, type: 'offer', matchId, gen: 1, sdp },
  answer: { v: 1, type: 'answer', matchId, gen: 1, sdp },
  ice: { v: 1, type: 'ice', matchId, gen: 1, candidate: { candidate: '' } },
  'partner-left': { v: 1, type: 'partner-left', matchId },
  'match-ended': { v: 1, type: 'match-ended', matchId, reason: 'blocked' },
  error: { v: 1, type: 'error', code: 'rate-limited', message: 'Too many messages' },
  ping: { v: 1, type: 'ping' },
};

describe('clientMessage: valid messages of every type', () => {
  it.each(Object.entries(validClientMessages))('accepts %s', (_type, message) => {
    expect(parseSignalingMessage(serializeSignalingMessage(message), clientMessage)).toEqual({ ok: true, message });
  });

  it('accepts optional variants: privacy join, null ICE fields, end-of-candidates', () => {
    const variants: ClientMessage[] = [
      { v: 1, type: 'join', privacyMode: true },
      { v: 1, type: 'resume', matchId, peerAlive: false },
      { v: 1, type: 'ice', matchId, gen: 1, candidate: { candidate: '', sdpMid: null, sdpMLineIndex: null } },
      { v: 1, type: 'connect-failed', matchId, gen: 1, reason: 'timeout' },
      { v: 1, type: 'connect-failed', matchId, gen: 1, reason: 'ice-failed' },
    ];
    for (const message of variants) {
      expect(parseSignalingMessage(JSON.stringify(message), clientMessage)).toEqual({ ok: true, message });
    }
  });

  it('rejects server-only types on the client union', () => {
    for (const message of [validServerMessages.ping, validServerMessages.searching, validServerMessages.matched]) {
      expect(parseSignalingMessage(JSON.stringify(message), clientMessage)).toEqual({ ok: false, error: 'schema' });
    }
  });
});

describe('serverMessage: valid messages of every type', () => {
  it.each(Object.entries(validServerMessages))('accepts %s', (_type, message) => {
    expect(parseSignalingMessage(serializeSignalingMessage(message), serverMessage)).toEqual({ ok: true, message });
  });

  it('accepts every hello state and every error code', () => {
    for (const state of [{ kind: 'idle' }, { kind: 'searching' }] as const) {
      const message: ServerMessage = { v: 1, type: 'hello', relayAvailable: false, state };
      expect(serverMessage.safeParse(message).success).toBe(true);
    }
    for (const code of ERROR_CODES) {
      expect(serverMessage.safeParse({ v: 1, type: 'error', code, message: '' }).success).toBe(true);
    }
  });

  it('accepts a STUN-only or empty ICE_Config', () => {
    for (const config of [{ iceServers: [] }, { iceServers: [{ urls: ['stun:stun.example.org:3478'] }] }]) {
      const message = { ...validServerMessages.matched, iceConfig: config };
      expect(serverMessage.safeParse(message).success).toBe(true);
    }
  });

  it('rejects client-only types on the server union', () => {
    for (const message of [validClientMessages.pong, validClientMessages.join, validClientMessages.next]) {
      expect(parseSignalingMessage(JSON.stringify(message), serverMessage)).toEqual({ ok: false, error: 'schema' });
    }
  });
});

describe('invalid fields', () => {
  const rejectClient = (value: unknown) =>
    expect(parseSignalingMessage(JSON.stringify(value), clientMessage)).toEqual({ ok: false, error: 'schema' });
  const rejectServer = (value: unknown) =>
    expect(parseSignalingMessage(JSON.stringify(value), serverMessage)).toEqual({ ok: false, error: 'schema' });

  it('rejects unknown types, missing types and non-object payloads', () => {
    rejectClient({ v: 1, type: 'teleport' });
    rejectClient({ v: 1 });
    rejectClient({ v: 1, type: 42 });
    for (const raw of ['null', '[]', '"pong"', '1', 'true']) {
      expect(parseSignalingMessage(raw, clientMessage)).toEqual({ ok: false, error: 'schema' });
    }
  });

  it('rejects unknown extra fields (strict objects)', () => {
    rejectClient({ ...validClientMessages.pong, extra: 1 });
    rejectClient({ ...validClientMessages.ice, candidate: { ...candidate, foo: 'bar' } });
    rejectServer({ ...validServerMessages.ping, extra: 1 });
    rejectServer({ ...validServerMessages.matched, iceConfig: { iceServers: [], secret: 'x' } });
  });

  it('rejects wrong field types and enum values', () => {
    rejectClient({ ...validClientMessages.join, privacyMode: 'yes' });
    rejectClient({ v: 1, type: 'join' });
    rejectClient({ ...validClientMessages.resume, peerAlive: 1 });
    rejectClient({ ...validClientMessages['connect-failed'], reason: 'boom' });
    rejectServer({ ...validServerMessages.matched, role: 'host' });
    rejectServer({ ...validServerMessages['match-resumed'], renegotiate: 'reload' });
    rejectServer({ ...validServerMessages['match-ended'], reason: 'kicked' });
    rejectServer({ ...validServerMessages.negotiation, reason: 'fresh' });
    rejectServer({ v: 1, type: 'negotiation', matchId, gen: 2, reason: 'ice-restart' });
    rejectServer({ ...validServerMessages.error, code: 'teapot' });
    rejectServer({ ...validServerMessages.error, message: 'x'.repeat(MAX_ERROR_MESSAGE_LENGTH + 1) });
    rejectServer({ ...validServerMessages.hello, state: { kind: 'resumable', matchId } });
    rejectServer({ ...validServerMessages.hello, state: { kind: 'matched' } });
  });

  it('rejects malformed match IDs and generations', () => {
    for (const bad of ['short', 'x'.repeat(65), 'has space in the id!', 'm_0123456789abcde/', '']) {
      rejectClient({ ...validClientMessages.next, matchId: bad });
    }
    expect(clientMessage.safeParse({ ...validClientMessages.next, matchId: 'a'.repeat(16) }).success).toBe(true);
    expect(clientMessage.safeParse({ ...validClientMessages.next, matchId: 'a'.repeat(64) }).success).toBe(true);
    for (const gen of [0, -1, 1.5, '1', null]) {
      rejectClient({ ...validClientMessages.offer, gen });
      rejectServer({ ...validServerMessages.answer, gen });
    }
  });

  it('rejects empty, non-ASCII, control-character and oversize SDP', () => {
    for (const bad of ['', 'v=0\r\ns=é\r\n', 'v=0\x00', 'v=0\t']) {
      rejectClient({ ...validClientMessages.offer, sdp: bad });
    }
    rejectClient({ ...validClientMessages.answer, sdp: 'a'.repeat(MAX_SDP_ENCODED_BYTES + 1) });
    // Raw length fits, but CR/LF escapes push the JSON-encoded form past the bound.
    const escapeHeavy = '\r\n'.repeat(MAX_SDP_ENCODED_BYTES / 2 - 10);
    expect(escapeHeavy.length).toBeLessThanOrEqual(MAX_SDP_ENCODED_BYTES);
    // Checked on the schema directly: the encoded message would also exceed 16 KiB (oversize).
    expect(clientMessage.safeParse({ ...validClientMessages.offer, sdp: escapeHeavy }).success).toBe(false);
  });

  it('rejects malformed ICE candidates', () => {
    rejectClient({ ...validClientMessages.ice, candidate: {} });
    rejectClient({ ...validClientMessages.ice, candidate: 'candidate:1 1 udp 1 1.2.3.4 1 typ host' });
    rejectClient({ ...validClientMessages.ice, candidate: { candidate: 'x'.repeat(MAX_ICE_CANDIDATE_LENGTH + 1) } });
    rejectClient({ ...validClientMessages.ice, candidate: { candidate: 'a\nb' } });
    rejectClient({ ...validClientMessages.ice, candidate: { candidate: '', sdpMLineIndex: -1 } });
    rejectClient({ ...validClientMessages.ice, candidate: { candidate: '', sdpMLineIndex: 1.5 } });
  });

  it('rejects malformed ICE servers', () => {
    const withServers = (iceServers: unknown) => ({ ...validServerMessages.matched, iceConfig: { iceServers } });
    rejectServer(withServers([{ urls: [] }]));
    rejectServer(withServers([{ urls: ['https://turn.example.org'] }]));
    rejectServer(withServers([{ urls: ['turn:'] }]));
    rejectServer(withServers([{ urls: ['turn:turn.example.org'], username: '' }]));
    rejectServer(withServers(Array.from({ length: 5 }, () => ({ urls: ['stun:stun.example.org'] }))));
    rejectServer({ ...validServerMessages.matched, iceConfig: undefined });
  });

  it('rejects SDP/ICE messages without a match binding on the server union too', () => {
    for (const type of ['offer', 'answer', 'ice'] as const) {
      const { matchId: _m, ...noMatch } = validServerMessages[type] as Extract<ServerMessage, { matchId: string }>;
      rejectServer(noMatch);
      const { gen: _g, ...noGen } = validServerMessages[type] as Extract<ServerMessage, { gen: number }>;
      rejectServer(noGen);
    }
  });
});

describe('unsupported protocol version', () => {
  it.each([0, 2, -1, 1.5, '1', null, true])('rejects v=%j before schema validation', (version) => {
    const raw = JSON.stringify({ ...validClientMessages.pong, v: version });
    expect(parseSignalingMessage(raw, clientMessage)).toEqual({ ok: false, error: 'unsupported-version' });
    expect(parseSignalingMessage(raw, serverMessage)).toEqual({ ok: false, error: 'unsupported-version' });
  });

  it('reports unsupported-version even when the rest of the message is invalid', () => {
    expect(parseSignalingMessage('{"v":2,"type":"from-the-future","x":[1]}', clientMessage)).toEqual({
      ok: false,
      error: 'unsupported-version',
    });
  });

  it('treats a missing version as a schema error', () => {
    expect(parseSignalingMessage('{"type":"ping"}', serverMessage)).toEqual({ ok: false, error: 'schema' });
  });
});

describe('size limit (16 KiB)', () => {
  const pong = JSON.stringify(validClientMessages.pong);
  // JSON allows trailing whitespace, so padding keeps the message valid at any size.
  const padded = (bytes: number) => pong + ' '.repeat(bytes - pong.length);
  const toBytes = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

  it('is 16 KiB', () => {
    expect(MAX_SIGNALING_MESSAGE_BYTES).toBe(16_384);
  });

  it('accepts a message of exactly the limit as text, bytes and ArrayBuffer', () => {
    const text = padded(MAX_SIGNALING_MESSAGE_BYTES);
    const expected = { ok: true, message: validClientMessages.pong };
    expect(parseSignalingMessage(text, clientMessage)).toEqual(expected);
    expect(parseSignalingMessage(toBytes(text), clientMessage)).toEqual(expected);
    expect(parseSignalingMessage(toBytes(text).buffer, clientMessage)).toEqual(expected);
  });

  it('rejects a message one byte above the limit as text, bytes and ArrayBuffer', () => {
    const text = padded(MAX_SIGNALING_MESSAGE_BYTES + 1);
    const expected = { ok: false, error: 'oversize' };
    expect(parseSignalingMessage(text, clientMessage)).toEqual(expected);
    expect(parseSignalingMessage(toBytes(text), clientMessage)).toEqual(expected);
    expect(parseSignalingMessage(toBytes(text).buffer, clientMessage)).toEqual(expected);
  });

  it('applies the limit to UTF-8 bytes at the boundary', () => {
    // One 3-byte character replaces three ASCII spaces of padding: still exactly the limit.
    const atLimit = padded(MAX_SIGNALING_MESSAGE_BYTES - 3) + '\u2028';
    expect(utf8ByteLength(atLimit)).toBe(MAX_SIGNALING_MESSAGE_BYTES);
    // U+2028 is whitespace for JS but not JSON, so the message fits but is not valid JSON.
    expect(parseSignalingMessage(atLimit, clientMessage)).toEqual({ ok: false, error: 'invalid-json' });
    const aboveLimit = padded(MAX_SIGNALING_MESSAGE_BYTES - 2) + '€';
    expect(aboveLimit.length).toBeLessThan(MAX_SIGNALING_MESSAGE_BYTES);
    expect(parseSignalingMessage(aboveLimit, clientMessage)).toEqual({ ok: false, error: 'oversize' });
  });

  it('checks size before JSON syntax and version', () => {
    expect(parseSignalingMessage('{'.repeat(MAX_SIGNALING_MESSAGE_BYTES + 1), clientMessage)).toEqual({
      ok: false,
      error: 'oversize',
    });
    const futureVersion = '{"v":2}' + ' '.repeat(MAX_SIGNALING_MESSAGE_BYTES);
    expect(parseSignalingMessage(futureVersion, clientMessage)).toEqual({ ok: false, error: 'oversize' });
  });

  it('honours a custom maxBytes', () => {
    expect(parseSignalingMessage(pong, clientMessage, pong.length).ok).toBe(true);
    expect(parseSignalingMessage(pong, clientMessage, pong.length - 1)).toEqual({ ok: false, error: 'oversize' });
  });

  it('fits the largest valid offer within the limit', () => {
    const maxSdp = 'v=0' + 'a'.repeat(MAX_SDP_ENCODED_BYTES - 2 - 3);
    const message: ClientMessage = { v: 1, type: 'offer', matchId: 'a'.repeat(64), gen: Number.MAX_SAFE_INTEGER, sdp: maxSdp };
    const raw = serializeSignalingMessage(message);
    expect(utf8ByteLength(raw)).toBeLessThanOrEqual(MAX_SIGNALING_MESSAGE_BYTES);
    expect(parseSignalingMessage(raw, clientMessage)).toEqual({ ok: true, message });
  });

  it('rejects invalid UTF-8 bytes as invalid-json', () => {
    expect(parseSignalingMessage(new Uint8Array([0x7b, 0xff, 0x7d]), clientMessage)).toEqual({
      ok: false,
      error: 'invalid-json',
    });
  });
});
