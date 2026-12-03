/**
 * Ice_Credential_Provider (design "Ice_Credential_Provider", R9.1, R9.2, R9.3, R9.9).
 *
 * Core matchmaking and signaling depend only on the `IceCredentialProvider`
 * interface; the TURN-specific credential scheme lives here.
 *
 * The default implementation issues coturn TURN REST credentials, matching the
 * coturn settings `use-auth-secret` and `static-auth-secret=<shared secret>`:
 *   username   = "<unixExpirySeconds>:<opaqueId>"
 *   credential = base64(HMAC-SHA1(sharedSecret, username))
 * `opaqueId` is fresh crypto randomness per issue and carries no email, account
 * id or Match_ID, so TURN server logs cannot link a credential to an account.
 *
 * The shared secret never leaves this module: it is not part of any returned
 * value, error message or log line.
 *
 * Alternatively (M4.5) Cloudflare Realtime TURN is used. Verified against
 * https://developers.cloudflare.com/realtime/turn/generate-credentials/ and
 * https://developers.cloudflare.com/realtime/turn/faq/ :
 *   POST https://rtc.live.cloudflare.com/v1/turn/keys/<keyId>/credentials/generate-ice-servers
 *   Authorization: Bearer <key API token>, Content-Type: application/json
 *   body {"ttl": <seconds>}; the docs show a 201 response `{ "iceServers": [ {urls}, {urls, username, credential} ] }`
 *   with Cloudflare STUN first and TURN second; the maximum credential lifetime is 48 hours
 *   (FAQ); the docs state no minimum, so this module never requests less than 1 second.
 * That behavior is exercised here only through an injected fetch, not against the live service.
 * The key ID and token live in this module's closure only: never in a returned value,
 * error, log line or the provider object.
 *
 * Cloudflare decisions:
 * - Cloudflare's own STUN entries are ignored; the configured JOSSCHAT_STUN_URLS stay first,
 *   exactly as with coturn. Only valid turn:/turns: entries with credentials are kept.
 * - On any failure (timeout, network, non-2xx, non-JSON, oversize, malformed, no TURN entry)
 *   `issue` logs `ice.cloudflare-failed` with an allowlisted reason code and resolves with the
 *   STUN-only config. Relay-only callers (Privacy_Mode) filter that to nothing and end the match
 *   with `relay-unavailable`, so a failure never downgrades Privacy_Mode to a direct connection.
 */
import { createHmac, randomBytes } from 'node:crypto';
import {
  iceConfigSchema,
  iceServerSchema,
  TURN_CREDENTIAL_TTL_MS,
  type IceConfig,
  type IceServer,
} from '@josschat/shared';
import type { ApiConfig, CloudflareTurnConfig } from '../config';
import type { Logger } from '../logger';

export interface IceCredentialProvider {
  /** True when TURN is configured, so relay-only (Privacy_Mode) connections are possible. */
  readonly relayAvailable: boolean;
  /**
   * Returns a fresh ICE_Config: STUN always, TURN entries only when configured.
   * Synchronous for STUN-only and coturn; a promise (which never rejects) for Cloudflare.
   */
  issue(now: number): IceConfig | Promise<IceConfig>;
}

export const CLOUDFLARE_TURN_ENDPOINT = 'https://rtc.live.cloudflare.com/v1/turn/keys';
/** Documented maximum credential lifetime: 48 hours (Cloudflare Realtime TURN FAQ). */
export const CLOUDFLARE_MAX_TTL_SECONDS = 172_800;
export const CLOUDFLARE_TIMEOUT_MS = 5_000;
export const CLOUDFLARE_MAX_RESPONSE_BYTES = 16_384;

/** Allowlisted failure reasons; the only detail that is ever logged. */
export type CloudflareFailureReason =
  | 'timeout'
  | 'network-error'
  | 'http-error'
  | 'invalid-response'
  | 'oversize-response'
  | 'no-relay';

export interface IceProviderDeps {
  readonly fetch?: typeof fetch;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
}

/** Limits of `iceConfigSchema` in `@josschat/shared`. */
const MAX_ICE_SERVERS = 4;
const MAX_URLS_PER_SERVER = 4;
const OPAQUE_ID_BYTES = 16;

export class IceConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IceConfigurationError';
  }
}

function chunk(urls: readonly string[]): string[][] {
  const groups: string[][] = [];
  for (let index = 0; index < urls.length; index += MAX_URLS_PER_SERVER) {
    groups.push(urls.slice(index, index + MAX_URLS_PER_SERVER));
  }
  return groups;
}

/** Builds the coturn REST username and credential for a given expiry. */
export function createTurnRestCredential(
  sharedSecret: string,
  expiresAtMs: number,
  opaqueId: string,
): { readonly username: string; readonly credential: string } {
  const username = `${Math.floor(expiresAtMs / 1000)}:${opaqueId}`;
  const credential = createHmac('sha1', sharedSecret).update(username).digest('base64');
  return { username, credential };
}

function createOpaqueId(): string {
  // base64url: printable ASCII without ':' so the username stays unambiguous.
  return randomBytes(OPAQUE_ID_BYTES).toString('base64url');
}

class CloudflareFailure extends Error {
  constructor(readonly reason: CloudflareFailureReason) {
    super(reason);
    this.name = 'CloudflareFailure';
  }
}

const TURN_URL = /^turns?:/i;

/** Reads at most `max` bytes of the body; throws oversize-response beyond that. */
async function readBounded(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new CloudflareFailure('oversize-response');
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > max) {
      await reader.cancel().catch(() => undefined);
      throw new CloudflareFailure('oversize-response');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Keeps only well-formed TURN entries (turn:/turns: URLs with username and credential),
 * split into servers of at most 4 URLs, and prepends the configured STUN servers.
 */
function normalizeCloudflare(body: unknown, stunGroups: readonly string[][]): IceConfig {
  const raw = (body as { iceServers?: unknown } | null)?.iceServers;
  if (!Array.isArray(raw)) throw new CloudflareFailure('invalid-response');
  const room = MAX_ICE_SERVERS - stunGroups.length;
  const turnServers: IceServer[] = [];
  for (const entry of raw.slice(0, MAX_ICE_SERVERS * 2)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { urls, username, credential } = entry as Record<string, unknown>;
    const list = typeof urls === 'string' ? [urls] : Array.isArray(urls) ? urls : [];
    const turnUrls = list.filter((url): url is string => typeof url === 'string' && TURN_URL.test(url));
    for (const group of chunk(turnUrls)) {
      const candidate = iceServerSchema.safeParse({ urls: group, username, credential });
      if (candidate.success && candidate.data.username !== undefined && candidate.data.credential !== undefined) {
        turnServers.push(candidate.data);
      }
    }
  }
  if (turnServers.length === 0) throw new CloudflareFailure('no-relay');
  const config = iceConfigSchema.safeParse({
    iceServers: [...stunGroups.map((urls) => ({ urls: [...urls] })), ...turnServers.slice(0, room)],
  });
  if (!config.success) throw new CloudflareFailure('invalid-response');
  return config.data;
}

function createCloudflareProvider(
  stunGroups: readonly string[][],
  cloudflare: CloudflareTurnConfig,
  ttlMs: number,
  deps: IceProviderDeps,
): IceCredentialProvider {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? CLOUDFLARE_TIMEOUT_MS;
  const ttlSeconds = Math.min(CLOUDFLARE_MAX_TTL_SECONDS, Math.max(1, Math.ceil(ttlMs / 1000)));
  // Captured in the closure only; never exposed as a property.
  const { keyId, apiToken } = cloudflare;
  const url = `${CLOUDFLARE_TURN_ENDPOINT}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;

  async function request(): Promise<IceConfig> {
    let response: Response;
    try {
      response = await doFetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ ttl: ttlSeconds }),
        // The bearer token must never follow a redirect.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      throw new CloudflareFailure(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network-error');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new CloudflareFailure('http-error');
    }
    let text: string;
    try {
      text = await readBounded(response, CLOUDFLARE_MAX_RESPONSE_BYTES);
    } catch (error) {
      if (error instanceof CloudflareFailure) throw error;
      const name = (error as { name?: unknown } | null)?.name;
      throw new CloudflareFailure(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network-error');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CloudflareFailure('invalid-response');
    }
    return normalizeCloudflare(parsed, stunGroups);
  }

  return Object.freeze({
    relayAvailable: true,
    async issue(): Promise<IceConfig> {
      try {
        return await request();
      } catch (error) {
        const code = error instanceof CloudflareFailure ? error.reason : 'network-error';
        deps.logger?.warn('ice.cloudflare-failed', { code });
        // STUN only: relay-only callers reduce this to nothing and fail closed.
        return { iceServers: stunGroups.map((urls) => ({ urls: [...urls] })) };
      }
    },
  });
}

/** Provider of the STUN-only and coturn configurations: issuance stays synchronous. */
export interface SyncIceCredentialProvider extends IceCredentialProvider {
  issue(now: number): IceConfig;
}

type IceProviderConfig = Pick<ApiConfig, 'stunUrls' | 'turn'> & {
  readonly cloudflareTurn?: CloudflareTurnConfig | null;
};

export function createIceCredentialProvider(
  config: Pick<ApiConfig, 'stunUrls' | 'turn'> & { readonly cloudflareTurn?: null },
  ttlMs?: number,
  deps?: IceProviderDeps,
): SyncIceCredentialProvider;
export function createIceCredentialProvider(
  config: IceProviderConfig,
  ttlMs?: number,
  deps?: IceProviderDeps,
): IceCredentialProvider;
export function createIceCredentialProvider(
  config: IceProviderConfig,
  ttlMs: number = TURN_CREDENTIAL_TTL_MS,
  deps: IceProviderDeps = {},
): IceCredentialProvider {
  const stunGroups = chunk(config.stunUrls);
  if (config.cloudflareTurn != null) {
    if (config.turn !== null) {
      throw new IceConfigurationError('Cloudflare TURN and coturn TURN cannot be configured together');
    }
    if (stunGroups.length >= MAX_ICE_SERVERS) {
      throw new IceConfigurationError('Too many STUN URLs: no room is left for Cloudflare TURN servers');
    }
    if (!(Number.isSafeInteger(ttlMs) && ttlMs > 0)) {
      throw new IceConfigurationError('TURN credential lifetime must be a positive integer of milliseconds');
    }
    return createCloudflareProvider(stunGroups, config.cloudflareTurn, ttlMs, deps);
  }
  const turnGroups = config.turn === null ? [] : chunk(config.turn.urls);
  if (stunGroups.length + turnGroups.length > MAX_ICE_SERVERS) {
    throw new IceConfigurationError(
      `Too many ICE URLs: at most ${MAX_ICE_SERVERS * MAX_URLS_PER_SERVER} STUN and TURN URLs in total are supported`,
    );
  }
  if (!(Number.isSafeInteger(ttlMs) && ttlMs > 0)) {
    throw new IceConfigurationError('TURN credential lifetime must be a positive integer of milliseconds');
  }

  // Captured in the closure only; never exposed as a property.
  const sharedSecret = config.turn?.sharedSecret ?? null;

  return Object.freeze({
    relayAvailable: sharedSecret !== null && turnGroups.length > 0,
    issue(now: number): IceConfig {
      // Fresh arrays per issue so callers cannot mutate shared state.
      const iceServers: IceServer[] = stunGroups.map((urls) => ({ urls: [...urls] }));
      if (sharedSecret !== null && turnGroups.length > 0) {
        const { username, credential } = createTurnRestCredential(sharedSecret, now + ttlMs, createOpaqueId());
        for (const urls of turnGroups) iceServers.push({ urls: [...urls], username, credential });
      }
      return { iceServers };
    },
  });
}
