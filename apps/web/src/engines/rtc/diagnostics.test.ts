// Tests for the opt-in RTC diagnostics recorder and its sanitizers. Real implementation only;
// the clock is an injected counter.
import { describe, expect, it } from 'vitest';
import {
  MAX_DIAGNOSTICS_EVENTS,
  browserFamily,
  createRtcDiagnostics,
  errorName,
  matchRef,
  parseRtcDebugFlags,
  summarizeCandidate,
  type DiagnosticsEvent,
  type DiagnosticsHeader,
} from './diagnostics';

const HEADER: DiagnosticsHeader = {
  commit: 'aa85803',
  browser: 'Chrome Desktop 13x',
  privacyMode: false,
  disableDataChannel: false,
};

const PIXEL_7_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.7103.125 Mobile Safari/537.36';
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

describe('parseRtcDebugFlags', () => {
  it('enables diagnostics only for rtcDebug=1', () => {
    expect(parseRtcDebugFlags('?rtcDebug=1')).toEqual({ enabled: true, disableDataChannel: false });
    expect(parseRtcDebugFlags('')).toEqual({ enabled: false, disableDataChannel: false });
    expect(parseRtcDebugFlags('?rtcDebug=0')).toEqual({ enabled: false, disableDataChannel: false });
    expect(parseRtcDebugFlags('?rtcDebug=true')).toEqual({ enabled: false, disableDataChannel: false });
  });

  it('honors disableDataChannel=1 only together with rtcDebug=1', () => {
    expect(parseRtcDebugFlags('?rtcDebug=1&disableDataChannel=1')).toEqual({ enabled: true, disableDataChannel: true });
    expect(parseRtcDebugFlags('?disableDataChannel=1')).toEqual({ enabled: false, disableDataChannel: false });
    expect(parseRtcDebugFlags('?rtcDebug=1&disableDataChannel=true')).toEqual({
      enabled: true,
      disableDataChannel: false,
    });
  });
});

describe('createRtcDiagnostics', () => {
  it('stamps events with relative, rounded milliseconds', () => {
    let clock = 1000;
    const d = createRtcDiagnostics({ now: () => clock, header: HEADER });
    clock = 1012.6;
    d.record({ kind: 'chat-state', value: 'searching' });
    clock = 2500.2;
    d.record({ kind: 'failure', reason: 'connect-timeout' });
    const s = d.snapshot();
    expect(s.events.map((e) => e.t)).toEqual([13, 1500]);
    expect(s.lastFailure).toBe('connect-timeout');
    expect(d.toText()).toContain('+1500ms failure reason=connect-timeout');
  });

  it('caps the ring buffer at 500, counts dropped events and keeps candidate counters', () => {
    const d = createRtcDiagnostics({ now: () => 0, header: HEADER });
    d.record({ kind: 'candidate', side: 'local', type: 'host', protocol: 'udp' });
    d.record({ kind: 'candidate', side: 'local', type: 'srflx', protocol: 'udp' });
    d.record({ kind: 'candidate', side: 'remote', type: 'relay', protocol: 'tcp' });
    for (let i = 0; i < 600; i += 1) d.record({ kind: 'state', machine: 'iceConnection', value: 'checking' });
    const s = d.snapshot();
    expect(s.events).toHaveLength(MAX_DIAGNOSTICS_EVENTS);
    expect(s.dropped).toBe(603 - MAX_DIAGNOSTICS_EVENTS);
    expect(s.events.some((e) => e.kind === 'candidate')).toBe(false);
    expect(s.candidates.local.host.udp).toBe(1);
    expect(s.candidates.local.srflx.udp).toBe(1);
    expect(s.candidates.remote.relay.tcp).toBe(1);
    expect(d.toText()).toContain('local candidates: host/udp=1 srflx/udp=1');
  });

  it('notifies subscribers until they unsubscribe', () => {
    const d = createRtcDiagnostics({ now: () => 0, header: HEADER });
    let calls = 0;
    const off = d.subscribe(() => {
      calls += 1;
    });
    d.record({ kind: 'chat-state', value: 'idle' });
    off();
    d.record({ kind: 'chat-state', value: 'searching' });
    expect(calls).toBe(1);
  });

  it('tracks the selected pair, or none', () => {
    const d = createRtcDiagnostics({ now: () => 0, header: HEADER });
    expect(d.toText()).toContain('selected pair: not read');
    d.record({ kind: 'selected-pair', none: true });
    expect(d.toText()).toContain('selected pair: none');
    d.record({ kind: 'selected-pair', localType: 'host', remoteType: 'srflx', protocol: 'udp' });
    expect(d.toText()).toContain('selected pair: host -> srflx (udp)');
  });
});

describe('sanitizers', () => {
  it('summarizes candidates to type and protocol only', () => {
    expect(summarizeCandidate('candidate:1 1 UDP 2122260223 192.168.1.20 54321 typ host generation 0')).toEqual({
      type: 'host',
      protocol: 'udp',
    });
    expect(summarizeCandidate('candidate:2 1 tcp 1518280447 10.0.0.2 9 typ host tcptype active')).toEqual({
      type: 'host',
      protocol: 'tcp',
    });
    expect(summarizeCandidate('garbage')).toEqual({ type: 'unknown', protocol: 'unknown' });
    expect(summarizeCandidate(null)).toEqual({ type: 'unknown', protocol: 'unknown' });
  });

  it('keeps only short plain error names', () => {
    expect(errorName(new DOMException('ICE failed at 192.168.1.20', 'OperationError'))).toBe('OperationError');
    expect(errorName(new TypeError('bad'))).toBe('TypeError');
    expect(errorName({ name: 'Failed at 10.0.0.1' })).toBe('Error');
    expect(errorName('192.168.1.20')).toBe('Error');
  });

  it('hashes Match_IDs to 6 hex digits', () => {
    const ref = matchRef('match_aaaaaaaaaaaaaaaa');
    expect(ref).toMatch(/^[0-9a-f]{6}$/);
    expect(matchRef('match_aaaaaaaaaaaaaaaa')).toBe(ref);
    expect(matchRef('match_bbbbbbbbbbbbbbbb')).not.toBe(ref);
    // FNV-1a 32-bit of the empty string is 0x811c9dc5.
    expect(matchRef('')).toBe('811c9d');
  });

  it('reduces the user agent to browser family and masked major version', () => {
    expect(browserFamily(PIXEL_7_UA)).toBe('Chrome Android 13x');
    expect(browserFamily(DESKTOP_CHROME_UA)).toBe('Chrome Desktop 13x');
    expect(browserFamily('Mozilla/5.0 (X11; Linux x86_64; rv:139.0) Gecko/20100101 Firefox/139.0')).toBe('Other');
  });
});

describe('leak test', () => {
  const MATCH_ID = 'match_Zq8xK2pLm4Vt9wRb';
  const UFRAG = 'Xk3Q';
  const ICE_PWD = 'p4ssw0rdIcePwdLongEnough12';
  const TURN_USERNAME = '1767225600:tester-42';
  const TURN_CREDENTIAL = 'c2VjcmV0VHVybkNyZWRlbnRpYWw=';
  const TOKEN = 'sess_tok_9f8e7d6c5b4a3210';
  const EMAIL = 'tester.one@example.com';
  const IPV4_LAN = '192.168.1.37';
  const IPV4_PUBLIC = '203.0.113.45';
  const IPV4_RELAY = '198.51.100.7';
  const IPV6 = '2001:db8:85a3::8a2e:370:7334';
  const MDNS = '3f2c9a1e-7b4d-4c8e-9a6f-1d2e3c4b5a69.local';
  const PORTS = ['54321', '61234', '3478', '49152'];

  const CANDIDATES = [
    `candidate:842163049 1 udp 2122260223 ${MDNS} ${PORTS[0]} typ host generation 0 ufrag ${UFRAG} network-id 1`,
    `candidate:1 1 udp 2122262783 ${IPV6} ${PORTS[1]} typ host generation 0 ufrag ${UFRAG}`,
    `candidate:2 1 udp 1686052607 ${IPV4_PUBLIC} ${PORTS[1]} typ srflx raddr ${IPV4_LAN} rport ${PORTS[0]} generation 0 ufrag ${UFRAG}`,
    `candidate:3 1 udp 41885439 ${IPV4_RELAY} ${PORTS[2]} typ relay raddr ${IPV4_PUBLIC} rport ${PORTS[1]} ufrag ${UFRAG}`,
    `candidate:4 1 tcp 1518280447 ${IPV4_LAN} 9 typ host tcptype active generation 0 ufrag ${UFRAG}`,
  ];

  const SDP = [
    'v=0',
    `o=- 4611731400430051336 2 IN IP4 ${IPV4_LAN}`,
    's=-',
    't=0 0',
    'a=group:BUNDLE 0 1 2',
    `m=audio ${PORTS[3]} UDP/TLS/RTP/SAVPF 111`,
    `c=IN IP4 ${IPV4_PUBLIC}`,
    `a=ice-ufrag:${UFRAG}`,
    `a=ice-pwd:${ICE_PWD}`,
    'a=fingerprint:sha-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89',
    ...CANDIDATES.map((c) => `a=${c}`),
    `a=candidate:5 1 udp 2122262783 ${IPV6} ${PORTS[1]} typ host`,
  ].join('\r\n');

  const SECRETS = [
    MATCH_ID,
    UFRAG,
    ICE_PWD,
    TURN_USERNAME,
    TURN_CREDENTIAL,
    TOKEN,
    EMAIL,
    IPV4_LAN,
    IPV4_PUBLIC,
    IPV4_RELAY,
    IPV6,
    MDNS,
    'tester-42',
    ...PORTS,
  ];
  const HOSTILE = [SDP, ...CANDIDATES, ...SECRETS, `turn:${IPV4_RELAY}:${PORTS[2]}?transport=tcp`];

  function errorWith(message: string, name = 'OperationError'): Error {
    const e = new Error(message);
    e.name = name;
    return e;
  }

  it('never serializes SDP, candidates, addresses, ports, credentials or identifiers', () => {
    const d = createRtcDiagnostics({
      now: () => 0,
      header: {
        commit: TOKEN,
        browser: browserFamily(PIXEL_7_UA),
        privacyMode: true,
        disableDataChannel: true,
      },
    });
    const anyEvent = (e: Record<string, unknown>) => d.record(e as unknown as DiagnosticsEvent);

    // Sanitized entry points, as the instrumentation will call them.
    for (const candidate of CANDIDATES) {
      d.record({ kind: 'candidate', side: 'local', ...summarizeCandidate(candidate) });
      d.record({ kind: 'candidate', side: 'remote', ...summarizeCandidate(candidate) });
    }
    d.record({ kind: 'candidate', side: 'local', ...summarizeCandidate(SDP) });
    d.record({ kind: 'peer-created', role: 'offerer', gen: 1, matchRef: matchRef(MATCH_ID) });
    d.record({ kind: 'sdp', step: 'setRemoteDescription', ok: false, errorName: errorName(errorWith(`bad ${IPV4_LAN}`)) });
    d.record({ kind: 'sdp', step: 'createOffer', ok: false, errorName: errorName(errorWith(SDP, `Err ${IPV6}`)) });

    // A wrong caller passing raw values into every field of every kind.
    for (const value of HOSTILE) {
      anyEvent({ kind: 'peer-created', role: 'answerer', gen: value, matchRef: MATCH_ID, matchId: MATCH_ID });
      anyEvent({ kind: 'peer-created', role: value, gen: 2, matchRef: value });
      anyEvent({ kind: 'sdp', step: 'setLocalDescription', ok: false, errorName: value, sdp: SDP });
      anyEvent({ kind: 'sdp', step: value, ok: true });
      anyEvent({ kind: 'state', machine: 'connection', value });
      anyEvent({ kind: 'state', machine: value, value: 'failed' });
      anyEvent({ kind: 'candidate', side: 'local', type: value, protocol: value, candidate: value, address: IPV4_LAN });
      anyEvent({ kind: 'selected-pair', localType: value, remoteType: value, protocol: value, address: IPV6 });
      anyEvent({ kind: 'signal', dir: 'sent', type: 'offer', sdp: SDP, matchId: MATCH_ID, code: value });
      anyEvent({ kind: 'signal', dir: 'received', type: value, candidate: value });
      anyEvent({ kind: 'signal', dir: 'received', type: 'error', code: 'internal', message: value });
      anyEvent({ kind: 'failure', reason: value });
      anyEvent({ kind: 'socket', status: 'reconnecting', closeCode: value, reason: value, url: `wss://${IPV4_LAN}/ws?token=${TOKEN}` });
      anyEvent({ kind: 'socket', status: 'closed-terminal', terminal: value });
      anyEvent({ kind: 'invalid-message', reason: value, raw: value });
      anyEvent({ kind: 'chat-state', value, email: EMAIL });
      anyEvent({ kind: value, value });
    }
    anyEvent({ kind: 'socket', status: 'reconnecting', closeCode: Number(PORTS[0]) });
    anyEvent({ kind: 'peer-created', role: 'offerer', gen: 3, matchRef: 'abcdef' });

    const text = d.toText();
    // Allowed fields still made it through.
    expect(text).toContain('browser: Chrome Android 13x');
    expect(text).toContain('commit: unknown');
    expect(text).toContain('remote candidates:');
    expect(text).toContain('host/udp=');
    expect(text).toContain('srflx/udp=');
    expect(text).toContain('relay/udp=');
    expect(text).toContain('host/tcp=');
    expect(text).toContain(`matchRef=${matchRef(MATCH_ID)}`);
    expect(text).toContain('errorName=OperationError');
    expect(text).toContain('code=internal');

    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(text).not.toContain('ice-pwd');
    expect(text).not.toContain('candidate:');
    expect(text).not.toContain('v=0');
    expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
    expect(text).not.toMatch(/[0-9a-f]{0,4}:[0-9a-f]{0,4}:[0-9a-f]{0,4}/i);
    expect(text).not.toMatch(/\.local\b/i);
    expect(text).not.toMatch(/@/);
  });
});
