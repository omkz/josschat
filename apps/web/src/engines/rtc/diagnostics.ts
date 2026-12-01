/**
 * Opt-in RTC connection diagnostics (bugfix spec rtc-connection-diagnostics, R2.1, R2.3,
 * R2.6, R2.7, R2.8, R3.1).
 *
 * Framework-independent (no Svelte or UI imports). Enabled only by the exact URL parameter
 * `rtcDebug=1`. The recorder stores only enumerated values, numbers and booleans: every
 * field is checked against an allowlist again in `record`, so a wrong caller cannot store
 * free text such as SDP, ICE candidate strings, IP addresses, ports, credentials, tokens,
 * full Match_IDs or error messages. Events live in a bounded ring buffer. The recorder never
 * writes to the console and never sends anything over the network.
 */
import type { ClientMessage, ErrorCode, ParseErrorReason, ServerMessage } from '@josschat/shared';
import { ERROR_CODES } from '@josschat/shared';

// ---------------------------------------------------------------------------
// URL flags
// ---------------------------------------------------------------------------

export interface RtcDebugFlags {
  readonly enabled: boolean;
  /** Only honored together with `rtcDebug=1` (R2.3). */
  readonly disableDataChannel: boolean;
}

/** Parses `location.search`. Only the exact value `'1'` turns a flag on. */
export function parseRtcDebugFlags(search: string): RtcDebugFlags {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return { enabled: false, disableDataChannel: false };
  }
  const enabled = params.get('rtcDebug') === '1';
  return { enabled, disableDataChannel: enabled && params.get('disableDataChannel') === '1' };
}

// ---------------------------------------------------------------------------
// Allowlists
// ---------------------------------------------------------------------------

const ROLES = ['offerer', 'answerer'] as const;
const SDP_STEPS = ['createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription'] as const;
const STATE_VALUES = {
  iceGathering: ['new', 'gathering', 'complete'],
  iceConnection: ['new', 'checking', 'connected', 'completed', 'disconnected', 'failed', 'closed'],
  connection: ['new', 'connecting', 'connected', 'disconnected', 'failed', 'closed'],
  signaling: ['stable', 'have-local-offer', 'have-remote-offer', 'have-local-pranswer', 'have-remote-pranswer', 'closed'],
} as const;
const CANDIDATE_TYPES = ['host', 'srflx', 'prflx', 'relay'] as const;
const CANDIDATE_PROTOCOLS = ['udp', 'tcp'] as const;
const SIGNAL_TYPES = [
  // Client messages.
  'join',
  'cancel',
  'next',
  'stop',
  'resume',
  'restart-ice',
  'peer-connected',
  'connect-failed',
  'offer',
  'answer',
  'ice',
  'pong',
  // Server-only messages.
  'hello',
  'searching',
  'matched',
  'partner-reconnecting',
  'match-resumed',
  'partner-resumed',
  'negotiation',
  'partner-left',
  'match-ended',
  'error',
  'ping',
] as const;
const FAILURE_REASONS = ['connect-timeout', 'ice-failed', 'negotiation-error', 'relay-failed'] as const;
const SOCKET_STATUSES = ['idle', 'connecting', 'open', 'reconnecting', 'closed-terminal'] as const;
const TERMINAL_REASONS = ['replaced', 'signed-out'] as const;
const INVALID_MESSAGE_REASONS = ['oversize', 'invalid-json', 'schema', 'unsupported-version', 'unsupported-frame'] as const;
const CHAT_STATES = ['idle', 'searching', 'connecting', 'connected', 'reconnecting', 'ended', 'replaced', 'error'] as const;

export type DiagnosticsRole = (typeof ROLES)[number];
export type SdpStep = (typeof SDP_STEPS)[number];
export type StateMachine = keyof typeof STATE_VALUES;
export type CandidateType = (typeof CANDIDATE_TYPES)[number] | 'unknown';
export type CandidateProtocol = (typeof CANDIDATE_PROTOCOLS)[number] | 'unknown';
export type SignalType = (typeof SIGNAL_TYPES)[number];
export type DiagnosticsFailureReason = (typeof FAILURE_REASONS)[number];
export type SocketStatus = (typeof SOCKET_STATUSES)[number];
export type InvalidMessageReason = (typeof INVALID_MESSAGE_REASONS)[number];
export type DiagnosticsChatState = (typeof CHAT_STATES)[number];

// Compile-time checks that the allowlists cover the shared protocol.
type MissingSignalTypes = Exclude<ClientMessage['type'] | ServerMessage['type'], SignalType>;
type MissingInvalidReasons = Exclude<ParseErrorReason, InvalidMessageReason>;
const signalTypesComplete: [MissingSignalTypes, MissingInvalidReasons] extends [never, never] ? true : false = true;
void signalTypesComplete;

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type DiagnosticsEvent =
  | { readonly kind: 'peer-created'; readonly role: DiagnosticsRole; readonly gen: number; readonly matchRef: string }
  | { readonly kind: 'sdp'; readonly step: SdpStep; readonly ok: boolean; readonly errorName?: string }
  | { readonly kind: 'state'; readonly machine: StateMachine; readonly value: string }
  | {
      readonly kind: 'candidate';
      readonly side: 'local' | 'remote';
      readonly type: CandidateType;
      readonly protocol: CandidateProtocol;
    }
  | {
      readonly kind: 'selected-pair';
      readonly localType: CandidateType;
      readonly remoteType: CandidateType;
      readonly protocol: CandidateProtocol;
    }
  | { readonly kind: 'selected-pair'; readonly none: true }
  | { readonly kind: 'signal'; readonly dir: 'sent' | 'received'; readonly type: SignalType; readonly code?: ErrorCode }
  | { readonly kind: 'failure'; readonly reason: DiagnosticsFailureReason }
  | {
      readonly kind: 'socket';
      readonly status: SocketStatus;
      readonly closeCode?: number;
      readonly terminal?: (typeof TERMINAL_REASONS)[number];
    }
  | { readonly kind: 'invalid-message'; readonly reason: InvalidMessageReason }
  | { readonly kind: 'chat-state'; readonly value: DiagnosticsChatState };

/** The narrow interface the engines receive. Optional and `undefined` by default. */
export interface DiagnosticsSink {
  record(event: DiagnosticsEvent): void;
}

export interface DiagnosticsHeader {
  /** Short build commit, or `'unknown'`. */
  readonly commit: string;
  /** Output of `browserFamily`, never the full user agent. */
  readonly browser: string;
  readonly privacyMode: boolean;
  readonly disableDataChannel: boolean;
}

export type TimedDiagnosticsEvent = DiagnosticsEvent & { readonly t: number };

type CountsByProtocol = Record<CandidateProtocol, number>;
export type CandidateCounts = Readonly<Record<CandidateType, Readonly<CountsByProtocol>>>;

export interface DiagnosticsSnapshot {
  readonly header: DiagnosticsHeader;
  readonly events: readonly TimedDiagnosticsEvent[];
  /** Number of events dropped from the ring buffer because it was full. */
  readonly dropped: number;
  /** Counted outside the ring buffer, so they survive overflow. */
  readonly candidates: { readonly local: CandidateCounts; readonly remote: CandidateCounts };
  readonly selectedPair: Extract<DiagnosticsEvent, { kind: 'selected-pair' }> | null;
  readonly lastFailure: DiagnosticsFailureReason | null;
}

export interface RtcDiagnostics extends DiagnosticsSink {
  /** Called after every stored event. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void;
  snapshot(): DiagnosticsSnapshot;
  toText(): string;
}

export const MAX_DIAGNOSTICS_EVENTS = 500;

export interface RtcDiagnosticsOptions {
  /** Monotonic clock in milliseconds. Defaults to `performance.now`. */
  readonly now?: () => number;
  readonly header: DiagnosticsHeader;
}

// ---------------------------------------------------------------------------
// Sanitizers
// ---------------------------------------------------------------------------

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function candidateType(value: unknown): CandidateType {
  return oneOf(CANDIDATE_TYPES, value) ? value : 'unknown';
}

function candidateProtocol(value: unknown): CandidateProtocol {
  return oneOf(CANDIDATE_PROTOCOLS, value) ? value : 'unknown';
}

/**
 * Reduces an ICE candidate string to its type and transport protocol. Address, port,
 * foundation, priority, ufrag and related address are discarded.
 */
export function summarizeCandidate(candidate: string | null | undefined): {
  readonly type: CandidateType;
  readonly protocol: CandidateProtocol;
} {
  if (typeof candidate !== 'string') return { type: 'unknown', protocol: 'unknown' };
  const tokens = candidate.trim().split(/\s+/);
  const typIndex = tokens.indexOf('typ');
  return {
    type: candidateType(typIndex >= 0 ? tokens[typIndex + 1]?.toLowerCase() : undefined),
    protocol: candidateProtocol(tokens[2]?.toLowerCase()),
  };
}

const ERROR_NAME_PATTERN = /^[A-Za-z]{1,40}$/;

/** Returns the error's `name` only when it is a short plain word; never the message. */
export function errorName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name: unknown }).name;
    if (typeof name === 'string' && ERROR_NAME_PATTERN.test(name)) return name;
  }
  return 'Error';
}

const MATCH_REF_PATTERN = /^[0-9a-f]{6}$/;

/** Short non-reversible reference: first 6 hex digits of the FNV-1a 32-bit hash. */
export function matchRef(matchId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < matchId.length; i += 1) {
    hash ^= matchId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0').slice(0, 6);
}

const BROWSER_PATTERN = /^Chrome (Android|Desktop) (\d{0,2}x)$/;

/**
 * Browser family and major version with the last digit masked, for example
 * `"Chrome Android 13x"`. Anything other than Chrome returns `"Other"`.
 */
export function browserFamily(userAgent: string): string {
  if (/\b(Edg|EdgA|OPR|SamsungBrowser|CriOS|YaBrowser)\//.test(userAgent)) return 'Other';
  const match = /\bChrome\/(\d{1,3})\./.exec(userAgent);
  if (!match) return 'Other';
  const major = match[1] ?? '';
  const platform = /\bAndroid\b/.test(userAgent) ? 'Android' : 'Desktop';
  return `Chrome ${platform} ${major.slice(0, -1)}x`;
}

const COMMIT_PATTERN = /^[0-9a-f]{7,40}$/;

function sanitizeHeader(header: DiagnosticsHeader): DiagnosticsHeader {
  return {
    commit: typeof header.commit === 'string' && COMMIT_PATTERN.test(header.commit) ? header.commit : 'unknown',
    browser: typeof header.browser === 'string' && BROWSER_PATTERN.test(header.browser) ? header.browser : 'Other',
    privacyMode: header.privacyMode === true,
    disableDataChannel: header.disableDataChannel === true,
  };
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}

function isCloseCode(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1000 && value <= 4999;
}

/** Rebuilds the event from allowlisted fields only. Returns `null` for unknown kinds. */
function sanitizeEvent(raw: DiagnosticsEvent): DiagnosticsEvent | null {
  const e = raw as unknown as Record<string, unknown>;
  switch (e['kind']) {
    case 'peer-created':
      if (!oneOf(ROLES, e['role'])) return null;
      return {
        kind: 'peer-created',
        role: e['role'],
        gen: isGeneration(e['gen']) ? e['gen'] : -1,
        matchRef: typeof e['matchRef'] === 'string' && MATCH_REF_PATTERN.test(e['matchRef']) ? e['matchRef'] : 'unknown',
      };
    case 'sdp': {
      if (!oneOf(SDP_STEPS, e['step'])) return null;
      const ok = e['ok'] === true;
      if (ok) return { kind: 'sdp', step: e['step'], ok };
      const name = e['errorName'];
      return {
        kind: 'sdp',
        step: e['step'],
        ok,
        errorName: typeof name === 'string' && ERROR_NAME_PATTERN.test(name) ? name : 'Error',
      };
    }
    case 'state': {
      const machine = e['machine'];
      if (typeof machine !== 'string' || !Object.hasOwn(STATE_VALUES, machine)) return null;
      const values: readonly string[] = STATE_VALUES[machine as StateMachine];
      return { kind: 'state', machine: machine as StateMachine, value: oneOf(values, e['value']) ? e['value'] : 'unknown' };
    }
    case 'candidate':
      if (e['side'] !== 'local' && e['side'] !== 'remote') return null;
      return { kind: 'candidate', side: e['side'], type: candidateType(e['type']), protocol: candidateProtocol(e['protocol']) };
    case 'selected-pair':
      if (e['none'] === true) return { kind: 'selected-pair', none: true };
      return {
        kind: 'selected-pair',
        localType: candidateType(e['localType']),
        remoteType: candidateType(e['remoteType']),
        protocol: candidateProtocol(e['protocol']),
      };
    case 'signal': {
      if ((e['dir'] !== 'sent' && e['dir'] !== 'received') || !oneOf(SIGNAL_TYPES, e['type'])) return null;
      const code = e['code'];
      return oneOf(ERROR_CODES, code)
        ? { kind: 'signal', dir: e['dir'], type: e['type'], code }
        : { kind: 'signal', dir: e['dir'], type: e['type'] };
    }
    case 'failure':
      return oneOf(FAILURE_REASONS, e['reason']) ? { kind: 'failure', reason: e['reason'] } : null;
    case 'socket': {
      if (!oneOf(SOCKET_STATUSES, e['status'])) return null;
      const closeCode = e['closeCode'];
      const terminal = e['terminal'];
      return {
        kind: 'socket',
        status: e['status'],
        ...(isCloseCode(closeCode) ? { closeCode } : {}),
        ...(oneOf(TERMINAL_REASONS, terminal) ? { terminal } : {}),
      };
    }
    case 'invalid-message':
      return oneOf(INVALID_MESSAGE_REASONS, e['reason']) ? { kind: 'invalid-message', reason: e['reason'] } : null;
    case 'chat-state':
      return oneOf(CHAT_STATES, e['value']) ? { kind: 'chat-state', value: e['value'] } : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

function emptyCounts(): Record<CandidateType, CountsByProtocol> {
  const counts = {} as Record<CandidateType, CountsByProtocol>;
  for (const type of [...CANDIDATE_TYPES, 'unknown'] as const) counts[type] = { udp: 0, tcp: 0, unknown: 0 };
  return counts;
}

function copyCounts(counts: Record<CandidateType, CountsByProtocol>): CandidateCounts {
  const copy = {} as Record<CandidateType, CountsByProtocol>;
  for (const type of Object.keys(counts) as CandidateType[]) copy[type] = { ...counts[type] };
  return copy;
}

export function createRtcDiagnostics(options: RtcDiagnosticsOptions): RtcDiagnostics {
  const now = options.now ?? (() => performance.now());
  const header = sanitizeHeader(options.header);
  const startedAt = now();
  const buffer: TimedDiagnosticsEvent[] = [];
  let dropped = 0;
  const counts = { local: emptyCounts(), remote: emptyCounts() };
  let selectedPair: DiagnosticsSnapshot['selectedPair'] = null;
  let lastFailure: DiagnosticsFailureReason | null = null;
  const listeners = new Set<() => void>();

  function record(event: DiagnosticsEvent): void {
    const clean = sanitizeEvent(event);
    if (clean === null) return;
    const t = Math.max(0, Math.round(now() - startedAt));
    if (clean.kind === 'candidate') counts[clean.side][clean.type][clean.protocol] += 1;
    else if (clean.kind === 'selected-pair') selectedPair = clean;
    else if (clean.kind === 'failure') lastFailure = clean.reason;
    buffer.push({ ...clean, t });
    if (buffer.length > MAX_DIAGNOSTICS_EVENTS) {
      buffer.splice(0, buffer.length - MAX_DIAGNOSTICS_EVENTS);
      dropped += 1;
    }
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A failing listener must not break recording. Nothing is logged (R2.8).
      }
    }
  }

  function snapshot(): DiagnosticsSnapshot {
    return {
      header,
      events: buffer.slice(),
      dropped,
      candidates: { local: copyCounts(counts.local), remote: copyCounts(counts.remote) },
      selectedPair,
      lastFailure,
    };
  }

  return {
    record,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot,
    toText: () => formatDiagnostics(snapshot()),
  };
}

// ---------------------------------------------------------------------------
// Text output
// ---------------------------------------------------------------------------

/** `type/protocol=n` pairs with a non-zero count, or `none`. */
export function formatCandidateCounts(counts: CandidateCounts): string {
  const parts: string[] = [];
  for (const type of Object.keys(counts) as CandidateType[]) {
    for (const protocol of Object.keys(counts[type]) as CandidateProtocol[]) {
      const n = counts[type][protocol];
      if (n > 0) parts.push(`${type}/${protocol}=${n}`);
    }
  }
  return parts.length > 0 ? parts.join(' ') : 'none';
}

export function formatSelectedPair(pair: DiagnosticsSnapshot['selectedPair']): string {
  if (pair === null) return 'not read';
  if ('none' in pair) return 'none';
  return `${pair.localType} -> ${pair.remoteType} (${pair.protocol})`;
}

/** One line per event: relative time, kind, then the allowlisted fields. */
export function formatEvent(event: TimedDiagnosticsEvent): string {
  const fields = Object.entries(event)
    .filter(([key]) => key !== 't' && key !== 'kind')
    .map(([key, value]) => `${key}=${String(value)}`);
  return [`+${event.t}ms`, event.kind, ...fields].join(' ');
}

function formatDiagnostics(s: DiagnosticsSnapshot): string {
  return [
    'JossChat RTC diagnostics',
    `commit: ${s.header.commit}`,
    `browser: ${s.header.browser}`,
    `privacyMode: ${s.header.privacyMode}`,
    `disableDataChannel: ${s.header.disableDataChannel}`,
    `events: ${s.events.length} (dropped ${s.dropped})`,
    `local candidates: ${formatCandidateCounts(s.candidates.local)}`,
    `remote candidates: ${formatCandidateCounts(s.candidates.remote)}`,
    `selected pair: ${formatSelectedPair(s.selectedPair)}`,
    `last failure: ${s.lastFailure ?? 'none'}`,
    '--- events',
    ...s.events.map(formatEvent),
  ].join('\n');
}
