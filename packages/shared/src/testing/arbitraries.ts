// Test-only fast-check arbitraries for the signaling protocol. Not exported from the
// package entry point. Every arbitrary stays within the bounds of the schemas in
// ../signaling.ts, so each generated message is a valid Signaling_Message.
import fc from 'fast-check';
import { PROTOCOL_VERSION } from '../constants';
import {
  ERROR_CODES,
  MAX_ERROR_MESSAGE_LENGTH,
  MAX_ICE_CANDIDATE_LENGTH,
  MAX_SDP_ENCODED_BYTES,
  type ClientMessage,
  type ClientMessageType,
  type HelloState,
  type IceCandidate,
  type IceConfig,
  type IceServer,
  type ServerMessage,
  type ServerMessageType,
} from '../signaling';

/** `fc.record` with plain-prototype objects, matching what JSON.parse produces. */
function rec<T>(model: { [K in keyof T]: fc.Arbitrary<T[K]> }): fc.Arbitrary<T> {
  return fc.record(model, { noNullPrototype: true });
}

const MATCH_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'.split('');

function charRange(min: number, max: number): fc.Arbitrary<string> {
  return fc.integer({ min, max }).map((code) => String.fromCharCode(code));
}

/** One printable ASCII character (0x20-0x7E). */
export const printableCharArb = charRange(0x20, 0x7e);

export function printableStringArb(minLength: number, maxLength: number): fc.Arbitrary<string> {
  return fc.string({ unit: printableCharArb, minLength, maxLength });
}

export const matchIdArb = fc.string({ unit: fc.constantFrom(...MATCH_ID_ALPHABET), minLength: 16, maxLength: 64 });

export const generationArb = fc.oneof(
  fc.integer({ min: 1, max: 1_000 }),
  fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
);

/** Longest prefix of `sdp` whose JSON-encoded form fits MAX_SDP_ENCODED_BYTES. */
function fitSdp(sdp: string): string {
  let encoded = 2; // surrounding quotes
  for (let i = 0; i < sdp.length; i++) {
    const ch = sdp[i];
    encoded += ch === '\r' || ch === '\n' || ch === '"' || ch === '\\' ? 2 : 1;
    if (encoded > MAX_SDP_ENCODED_BYTES) return sdp.slice(0, i);
  }
  return sdp;
}

const sdpCharArb = fc.oneof(
  { weight: 8, arbitrary: printableCharArb },
  { weight: 1, arbitrary: fc.constantFrom('\r', '\n', '"', '\\') },
);

/** SDP text: short, typical, and near the encoded size limit. */
export const sdpArb = fc
  .oneof(
    fc.string({ unit: sdpCharArb, minLength: 1, maxLength: 200 }),
    fc.string({ unit: sdpCharArb, minLength: 1, maxLength: MAX_SDP_ENCODED_BYTES }),
    fc.string({ unit: sdpCharArb, minLength: MAX_SDP_ENCODED_BYTES - 200, maxLength: MAX_SDP_ENCODED_BYTES }),
  )
  .map(fitSdp);

/** ICE candidate; optional fields are either absent, null, or a value. */
export const iceCandidateArb: fc.Arbitrary<IceCandidate> = fc.record(
  {
    candidate: printableStringArb(0, MAX_ICE_CANDIDATE_LENGTH),
    sdpMid: fc.option(printableStringArb(0, 64), { nil: null }),
    sdpMLineIndex: fc.option(fc.integer({ min: 0, max: 65_535 }), { nil: null }),
    usernameFragment: fc.option(printableStringArb(0, 256), { nil: null }),
  },
  { requiredKeys: ['candidate'], noNullPrototype: true },
);

const iceServerUrlArb = fc
  .tuple(
    fc.constantFrom('stun', 'stuns', 'turn', 'turns'),
    fc.string({ unit: charRange(0x21, 0x7e), minLength: 1, maxLength: 250 }),
  )
  .map(([scheme, rest]) => `${scheme}:${rest}`);

export const iceServerArb: fc.Arbitrary<IceServer> = fc.record(
  {
    urls: fc.array(iceServerUrlArb, { minLength: 1, maxLength: 4 }),
    username: printableStringArb(1, 256),
    credential: printableStringArb(1, 256),
  },
  { requiredKeys: ['urls'], noNullPrototype: true },
);

export const iceConfigArb: fc.Arbitrary<IceConfig> = rec({
  iceServers: fc.array(iceServerArb, { maxLength: 4 }),
});

export const roleArb = fc.constantFrom('offerer', 'answerer' as const);
export const renegotiateArb = fc.constantFrom('ice-restart', 'fresh' as const);

export const helloStateArb: fc.Arbitrary<HelloState> = fc.oneof(
  fc.constant({ kind: 'idle' as const }),
  fc.constant({ kind: 'searching' as const }),
  rec({ kind: fc.constant('resumable' as const), matchId: matchIdArb, role: roleArb }),
);

/** Error text: ASCII up to the full limit, or arbitrary Unicode (surrogate pairs count as 2). */
const errorMessageArb = fc.oneof(
  fc.string({ maxLength: MAX_ERROR_MESSAGE_LENGTH }),
  fc.string({ unit: 'binary', maxLength: MAX_ERROR_MESSAGE_LENGTH / 2 }),
);

const v = fc.constant(PROTOCOL_VERSION);
const sig = { matchId: matchIdArb, gen: generationArb };
const lit = <T extends string>(value: T) => fc.constant(value);

type ArbitraryPerType<M extends { type: string }> = { [K in M['type']]: fc.Arbitrary<Extract<M, { type: K }>> };

/** One arbitrary per client message type; the mapped type forces full coverage. */
export const clientMessageArbs: ArbitraryPerType<ClientMessage> = {
  join: rec({ v, type: lit('join'), privacyMode: fc.boolean() }),
  cancel: rec({ v, type: lit('cancel') }),
  next: rec({ v, type: lit('next'), matchId: matchIdArb }),
  stop: rec({ v, type: lit('stop') }),
  resume: rec({ v, type: lit('resume'), matchId: matchIdArb, peerAlive: fc.boolean() }),
  'restart-ice': rec({ v, type: lit('restart-ice'), ...sig }),
  'peer-connected': rec({ v, type: lit('peer-connected'), ...sig }),
  'connect-failed': rec({
    v,
    type: lit('connect-failed'),
    ...sig,
    reason: fc.constantFrom('timeout', 'ice-failed', 'relay-failed' as const),
  }),
  offer: rec({ v, type: lit('offer'), ...sig, sdp: sdpArb }),
  answer: rec({ v, type: lit('answer'), ...sig, sdp: sdpArb }),
  ice: rec({ v, type: lit('ice'), ...sig, candidate: iceCandidateArb }),
  pong: rec({ v, type: lit('pong') }),
};

/** One arbitrary per server message type; the mapped type forces full coverage. */
export const serverMessageArbs: ArbitraryPerType<ServerMessage> = {
  hello: rec({ v, type: lit('hello'), relayAvailable: fc.boolean(), state: helloStateArb }),
  searching: rec({ v, type: lit('searching') }),
  matched: rec({ v, type: lit('matched'), ...sig, role: roleArb, iceConfig: iceConfigArb }),
  'partner-reconnecting': rec({ v, type: lit('partner-reconnecting'), matchId: matchIdArb }),
  'match-resumed': rec({
    v,
    type: lit('match-resumed'),
    ...sig,
    role: roleArb,
    iceConfig: iceConfigArb,
    privacyMode: fc.boolean(),
    renegotiate: renegotiateArb,
  }),
  'partner-resumed': rec({
    v,
    type: lit('partner-resumed'),
    ...sig,
    iceConfig: iceConfigArb,
    renegotiate: renegotiateArb,
  }),
  negotiation: rec({ v, type: lit('negotiation'), ...sig, reason: lit('ice-restart'), iceConfig: iceConfigArb }),
  offer: rec({ v, type: lit('offer'), ...sig, sdp: sdpArb }),
  answer: rec({ v, type: lit('answer'), ...sig, sdp: sdpArb }),
  ice: rec({ v, type: lit('ice'), ...sig, candidate: iceCandidateArb }),
  'partner-left': rec({ v, type: lit('partner-left'), matchId: matchIdArb }),
  'match-ended': rec({
    v,
    type: lit('match-ended'),
    matchId: matchIdArb,
    reason: fc.constantFrom('next', 'stop', 'blocked', 'timeout', 'disconnect', 'connect-failed' as const),
  }),
  error: rec({ v, type: lit('error'), code: fc.constantFrom(...ERROR_CODES), message: errorMessageArb }),
  ping: rec({ v, type: lit('ping') }),
};

export const CLIENT_MESSAGE_TYPES = Object.keys(clientMessageArbs) as ClientMessageType[];
export const SERVER_MESSAGE_TYPES = Object.keys(serverMessageArbs) as ServerMessageType[];

/** Any valid client message, uniformly across message types. */
export const clientMessageArb: fc.Arbitrary<ClientMessage> = fc.oneof(
  ...(Object.values(clientMessageArbs) as fc.Arbitrary<ClientMessage>[]),
);

/** Any valid server message, uniformly across message types. */
export const serverMessageArb: fc.Arbitrary<ServerMessage> = fc.oneof(
  ...(Object.values(serverMessageArbs) as fc.Arbitrary<ServerMessage>[]),
);
