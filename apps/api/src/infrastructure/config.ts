/**
 * API_Server configuration (design "Configuration", R1.7, R1.8).
 *
 * `loadConfig(env)` is pure: it validates the environment and returns a typed,
 * frozen config, or throws a `ConfigError` that names every missing or invalid
 * variable. Messages are fixed strings per problem and never contain the value
 * that was read, so secrets cannot leak into logs or terminals.
 *
 * `loadConfigOrExit()` is the thin startup wrapper: the Node entry point calls
 * it once and passes the result down; nothing else reads `process.env`.
 */

import { isAbsolute } from 'node:path';

import { normalizeIp } from './ipAddress';

export type RuntimeMode = 'development' | 'test' | 'production';

export interface TurnConfig {
  readonly urls: readonly string[];
  /** Same value as coturn `static-auth-secret`. Server-only, never sent to clients. */
  readonly sharedSecret: string;
}

export interface CloudflareTurnConfig {
  /** Cloudflare TURN key ID (`uid`). Server-only; never logged or sent to clients. */
  readonly keyId: string;
  /** Cloudflare TURN key API token (`secret`). Server-only; never logged or sent to clients. */
  readonly apiToken: string;
}

export interface ApiConfig {
  readonly mode: RuntimeMode;
  readonly databaseFile: string;
  readonly betterAuthSecret: string;
  /** Exact origins from `JOSSCHAT_ALLOWED_ORIGINS`. Dev tunnel origins are derived from `devAllowedHosts`. */
  readonly allowedOrigins: readonly string[];
  /** Exact tunnel hostnames (lowercase); only honored in development (R16.2). */
  readonly devAllowedHosts: readonly string[];
  /**
   * Normalized IP addresses of reverse proxies whose `X-Forwarded-For` is
   * trusted for the client IP. From `JOSSCHAT_TRUSTED_PROXIES`; when unset in
   * development it defaults to loopback (the Vite Dev_Proxy), elsewhere to none.
   */
  readonly trustedProxies: readonly string[];
  readonly stunUrls: readonly string[];
  /** Null when no TURN server is configured. */
  readonly turn: TurnConfig | null;
  /** Null unless both CLOUDFLARE_TURN_* variables are set. Mutually exclusive with `turn`. */
  readonly cloudflareTurn: CloudflareTurnConfig | null;
  readonly host: string;
  readonly port: number;
}

export type EnvSource = Readonly<Record<string, string | undefined>>;

export interface ConfigIssue {
  readonly variable: string;
  /** Fixed description of the problem; never includes the value. */
  readonly problem: string;
}

export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(
      'Invalid API configuration:\n' +
        issues.map((issue) => `  - ${issue.variable}: ${issue.problem}`).join('\n'),
    );
    this.name = 'ConfigError';
    this.issues = issues;
  }

  /** Names of the missing or invalid variables, in report order. */
  get variables(): readonly string[] {
    return this.issues.map((issue) => issue.variable);
  }
}

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8787;
export const MIN_AUTH_SECRET_LENGTH = 32;
export const MIN_TURN_SECRET_LENGTH = 16;

/** Default trusted proxies in development: the Vite Dev_Proxy runs on loopback. */
const DEV_TRUSTED_PROXIES: readonly string[] = ['127.0.0.1', '::1'];
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_URL_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]', 'localhost']);

// Same rule as the Vite dev server (`apps/web/vite.config.ts`): exact hostnames,
// no scheme, port, path or wildcard.
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const ICE_HOST = String.raw`(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])`;
const ICE_PORT = String.raw`(?::(?<port>\d{1,5}))?`;
const STUN_URL_PATTERN = new RegExp(`^stuns?:${ICE_HOST}${ICE_PORT}$`, 'i');
const TURN_URL_PATTERN = new RegExp(`^turns?:${ICE_HOST}${ICE_PORT}(?:\\?transport=(?:udp|tcp))?$`, 'i');

/** Splits a comma-separated list, trimming entries and dropping empty ones. */
function splitList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

function isBlank(raw: string | undefined): raw is undefined {
  return raw === undefined || raw.trim() === '';
}

/**
 * Parses NODE_ENV. Unset or blank fails closed to production; an unknown value
 * returns null. Shared by the API and the database CLIs.
 */
export function parseRuntimeMode(raw: string | undefined): RuntimeMode | null {
  // Unset fails closed to production: Secure cookies, no dev tunnel origins.
  if (isBlank(raw)) return 'production';
  const value = raw.trim();
  return value === 'development' || value === 'test' || value === 'production' ? value : null;
}

/**
 * Production needs a stable absolute Database_File path; a relative path would
 * depend on the working directory. Returns a config issue naming only the
 * variable, or null. A blank path is reported elsewhere as missing.
 */
export function validateDatabaseFilePath(mode: RuntimeMode, path: string): ConfigIssue | null {
  const trimmed = path.trim();
  if (mode !== 'production' || trimmed === '' || isAbsolute(trimmed)) return null;
  return {
    variable: 'JOSSCHAT_DATABASE_FILE',
    problem: 'must be an absolute path in production',
  };
}

function parseOrigin(raw: string, mode: RuntimeMode): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  // Exact origin only: no path, query, fragment, credentials or trailing slash.
  if (url.origin !== raw) return false;
  // Production accepts plain http only for loopback origins.
  if (mode === 'production' && url.protocol === 'http:') {
    return LOOPBACK_URL_HOSTNAMES.has(url.hostname);
  }
  return true;
}

function matchesIceUrl(url: string, pattern: RegExp): boolean {
  const match = pattern.exec(url);
  if (match === null) return false;
  const port = match.groups?.['port'];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65535);
}

export function loadConfig(env: EnvSource): ApiConfig {
  const issues: ConfigIssue[] = [];
  const fail = (variable: string, problem: string): void => {
    issues.push({ variable, problem });
  };

  const mode = parseRuntimeMode(env['NODE_ENV']);
  if (mode === null) fail('NODE_ENV', 'must be one of development, test, production');
  const effectiveMode: RuntimeMode = mode ?? 'production';

  const databaseFileRaw = env['JOSSCHAT_DATABASE_FILE'];
  if (isBlank(databaseFileRaw)) fail('JOSSCHAT_DATABASE_FILE', 'missing (required)');
  const databaseFile = databaseFileRaw?.trim() ?? '';
  const databasePathIssue = validateDatabaseFilePath(effectiveMode, databaseFile);
  if (databasePathIssue !== null) fail(databasePathIssue.variable, databasePathIssue.problem);

  const authSecretRaw = env['BETTER_AUTH_SECRET'];
  if (isBlank(authSecretRaw)) {
    fail('BETTER_AUTH_SECRET', 'missing (required)');
  } else if (authSecretRaw.trim().length < MIN_AUTH_SECRET_LENGTH) {
    fail('BETTER_AUTH_SECRET', `must be at least ${MIN_AUTH_SECRET_LENGTH} characters`);
  }
  const betterAuthSecret = authSecretRaw?.trim() ?? '';

  const allowedOrigins = splitList(env['JOSSCHAT_ALLOWED_ORIGINS']);
  if (allowedOrigins.length === 0) {
    fail('JOSSCHAT_ALLOWED_ORIGINS', 'missing (required, comma-separated exact origins)');
  } else if (!allowedOrigins.every((origin) => parseOrigin(origin, effectiveMode))) {
    fail(
      'JOSSCHAT_ALLOWED_ORIGINS',
      effectiveMode === 'production'
        ? 'every entry must be an exact https:// origin (http:// only for loopback), without path or trailing slash'
        : 'every entry must be an exact http(s):// origin, without path or trailing slash',
    );
  }

  const devAllowedHosts = splitList(env['JOSSCHAT_DEV_ALLOWED_HOSTS']).map((host) => host.toLowerCase());
  if (!devAllowedHosts.every((host) => HOSTNAME_PATTERN.test(host))) {
    fail('JOSSCHAT_DEV_ALLOWED_HOSTS', 'every entry must be an exact hostname without scheme, port or wildcard');
  }

  const trustedProxiesRaw = splitList(env['JOSSCHAT_TRUSTED_PROXIES']);
  const trustedProxies: string[] = [];
  for (const entry of trustedProxiesRaw) {
    const address = normalizeIp(entry);
    if (address !== null) trustedProxies.push(address);
  }
  if (trustedProxies.length !== trustedProxiesRaw.length) {
    fail('JOSSCHAT_TRUSTED_PROXIES', 'every entry must be an exact IPv4 or IPv6 address');
  }
  if (trustedProxiesRaw.length === 0 && effectiveMode === 'development') {
    trustedProxies.push(...DEV_TRUSTED_PROXIES);
  }

  const stunUrls = splitList(env['JOSSCHAT_STUN_URLS']);
  if (stunUrls.length === 0) {
    fail('JOSSCHAT_STUN_URLS', 'missing (required, comma-separated stun: or stuns: URLs)');
  } else if (!stunUrls.every((url) => matchesIceUrl(url, STUN_URL_PATTERN))) {
    fail('JOSSCHAT_STUN_URLS', 'every entry must be a stun: or stuns: URL with host and optional port');
  }

  const turnUrls = splitList(env['JOSSCHAT_TURN_URLS']);
  const turnSecretRaw = env['JOSSCHAT_TURN_SHARED_SECRET'];
  if (!turnUrls.every((url) => matchesIceUrl(url, TURN_URL_PATTERN))) {
    fail(
      'JOSSCHAT_TURN_URLS',
      'every entry must be a turn: or turns: URL with host, optional port and optional ?transport=udp|tcp',
    );
  }
  if (turnUrls.length > 0) {
    if (isBlank(turnSecretRaw)) {
      fail('JOSSCHAT_TURN_SHARED_SECRET', 'missing (required when JOSSCHAT_TURN_URLS is set)');
    } else if (turnSecretRaw.trim().length < MIN_TURN_SECRET_LENGTH) {
      fail('JOSSCHAT_TURN_SHARED_SECRET', `must be at least ${MIN_TURN_SECRET_LENGTH} characters`);
    }
  } else if (!isBlank(turnSecretRaw)) {
    fail('JOSSCHAT_TURN_URLS', 'missing (required when JOSSCHAT_TURN_SHARED_SECRET is set)');
  }

  // Cloudflare TURN: both variables or neither. Combining it with coturn is ambiguous, so it fails closed.
  const cfKeyIdRaw = env['CLOUDFLARE_TURN_KEY_ID'];
  const cfTokenRaw = env['CLOUDFLARE_TURN_KEY_API_TOKEN'];
  const cfKeyId = cfKeyIdRaw?.trim() ?? '';
  const cfToken = cfTokenRaw?.trim() ?? '';
  const cloudflareRequested = !isBlank(cfKeyIdRaw) || !isBlank(cfTokenRaw);
  if (cloudflareRequested) {
    if (isBlank(cfKeyIdRaw)) {
      fail('CLOUDFLARE_TURN_KEY_ID', 'missing (required when CLOUDFLARE_TURN_KEY_API_TOKEN is set)');
    } else if (!/^[A-Za-z0-9_-]{1,128}$/.test(cfKeyId)) {
      fail('CLOUDFLARE_TURN_KEY_ID', 'must be 1 to 128 letters, digits, hyphens or underscores');
    }
    if (isBlank(cfTokenRaw)) {
      fail('CLOUDFLARE_TURN_KEY_API_TOKEN', 'missing (required when CLOUDFLARE_TURN_KEY_ID is set)');
    } else if (!/^[\x21-\x7E]{1,512}$/.test(cfToken)) {
      fail('CLOUDFLARE_TURN_KEY_API_TOKEN', 'must be 1 to 512 printable characters without spaces');
    }
    if (turnUrls.length > 0) {
      fail('JOSSCHAT_TURN_URLS', 'must not be set together with CLOUDFLARE_TURN_KEY_ID (choose one TURN provider)');
    }
    if (!isBlank(turnSecretRaw)) {
      fail(
        'JOSSCHAT_TURN_SHARED_SECRET',
        'must not be set together with CLOUDFLARE_TURN_KEY_API_TOKEN (choose one TURN provider)',
      );
    }
  }

  const hostRaw = env['HOST'];
  const host = isBlank(hostRaw) ? DEFAULT_HOST : hostRaw.trim();
  if (/\s/.test(host)) {
    fail('HOST', 'must be a hostname or IP address');
  } else if (effectiveMode !== 'production' && !LOOPBACK_HOSTS.has(host)) {
    fail('HOST', 'must be a loopback address (127.0.0.1, ::1 or localhost) outside production');
  }

  const portRaw = env['PORT'];
  let port = DEFAULT_PORT;
  if (!isBlank(portRaw)) {
    const trimmed = portRaw.trim();
    port = /^\d{1,5}$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!(port >= 1 && port <= 65535)) fail('PORT', 'must be an integer between 1 and 65535');
  }

  if (issues.length > 0) throw new ConfigError(issues);

  return Object.freeze({
    mode: effectiveMode,
    databaseFile,
    betterAuthSecret,
    allowedOrigins: Object.freeze(allowedOrigins),
    devAllowedHosts: Object.freeze(devAllowedHosts),
    trustedProxies: Object.freeze([...new Set(trustedProxies)]),
    stunUrls: Object.freeze(stunUrls),
    turn:
      turnUrls.length > 0
        ? Object.freeze({ urls: Object.freeze(turnUrls), sharedSecret: turnSecretRaw?.trim() ?? '' })
        : null,
    cloudflareTurn: cloudflareRequested ? Object.freeze({ keyId: cfKeyId, apiToken: cfToken }) : null,
    host,
    port,
  });
}

/**
 * Startup wrapper: returns the config or prints the variable names and problems
 * (never values) to stderr and exits with code 1.
 */
export function loadConfigOrExit(env: EnvSource = process.env): ApiConfig {
  try {
    return loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}
