/**
 * Privacy-preserving structured logger (R15.1, R15.2).
 *
 * A log record is an event type plus a fixed allowlist of fields: internal
 * identifiers, numeric codes or short code strings, and durations. Any other
 * field, and any allowlisted field whose value does not have the expected shape,
 * is dropped before formatting. The logger never accepts free-form messages or
 * Error objects, so passwords, tokens, cookies, TURN credentials, SDP, ICE
 * candidates, IP addresses, emails and media data cannot reach the log through it.
 */

export type LogLevel = 'info' | 'warn' | 'error';

/** Allowed fields. Anything else passed at runtime is discarded. */
export interface LogFields {
  /** Internal account id of a Tester (never an email). */
  readonly testerId?: string;
  /** Internal account id of an action's target (admin actions; never an email). */
  readonly targetId?: string;
  readonly matchId?: string;
  /** Per-tester Signaling_Socket generation. */
  readonly socketGeneration?: number;
  /** Negotiation_Generation of a Match. */
  readonly negotiationGeneration?: number;
  readonly durationMs?: number;
  /** HTTP status or WebSocket close code. */
  readonly statusCode?: number;
  /** Typed error or reason code such as `rate-limited` or `connect-failed`. */
  readonly code?: string;
}

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export type LogSink = (level: LogLevel, line: string) => void;

export interface LoggerOptions {
  readonly sink?: LogSink;
  readonly now?: () => number;
}

/** Event types are dotted lowercase names, e.g. `ws.open` or `match.ended`. */
const EVENT_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
const MAX_EVENT_LENGTH = 64;
/** Internal ids are opaque URL-safe tokens; this rejects emails, IPs with colons, SDP and JSON. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Codes are short kebab-case tokens. */
const CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

type FieldKind = 'id' | 'count' | 'duration' | 'status' | 'code';

const FIELD_KINDS: Readonly<Record<keyof LogFields, FieldKind>> = {
  testerId: 'id',
  targetId: 'id',
  matchId: 'id',
  socketGeneration: 'count',
  negotiationGeneration: 'count',
  durationMs: 'duration',
  statusCode: 'status',
  code: 'code',
};

const FIELD_NAMES = Object.keys(FIELD_KINDS) as (keyof LogFields)[];

function acceptValue(kind: FieldKind, value: unknown): string | number | undefined {
  switch (kind) {
    case 'id':
      return typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined;
    case 'code':
      return typeof value === 'string' && CODE_PATTERN.test(value) ? value : undefined;
    case 'count':
      return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
    case 'status':
      return Number.isInteger(value) && (value as number) >= 100 && (value as number) <= 4999
        ? (value as number)
        : undefined;
    case 'duration':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.round(value)
        : undefined;
  }
}

/** Returns only the allowlisted fields whose values have the expected shape. */
export function sanitizeLogFields(fields: unknown): Partial<Record<keyof LogFields, string | number>> {
  const result: Partial<Record<keyof LogFields, string | number>> = {};
  if (typeof fields !== 'object' || fields === null) return result;
  const source = fields as Record<string, unknown>;
  for (const name of FIELD_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(source, name)) continue;
    const accepted = acceptValue(FIELD_KINDS[name], source[name]);
    if (accepted !== undefined) result[name] = accepted;
  }
  return result;
}

export function isValidLogEvent(event: unknown): event is string {
  return typeof event === 'string' && event.length <= MAX_EVENT_LENGTH && EVENT_PATTERN.test(event);
}

const defaultSink: LogSink = (level, line) => {
  const stream = level === 'info' ? process.stdout : process.stderr;
  stream.write(line + '\n');
};

/** Formats one JSON line per record. Invalid event names are replaced, never echoed. */
export function createLogger(options: LoggerOptions = {}): Logger {
  const sink = options.sink ?? defaultSink;
  const now = options.now ?? Date.now;

  const write = (level: LogLevel, event: unknown, fields: unknown): void => {
    const record = {
      ts: new Date(now()).toISOString(),
      level,
      event: isValidLogEvent(event) ? event : 'log.invalid-event',
      ...sanitizeLogFields(fields),
    };
    sink(level, JSON.stringify(record));
  };

  return {
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}
