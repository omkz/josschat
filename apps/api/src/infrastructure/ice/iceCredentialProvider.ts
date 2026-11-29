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
 */
import { createHmac, randomBytes } from 'node:crypto';
import { TURN_CREDENTIAL_TTL_MS, type IceConfig, type IceServer } from '@josschat/shared';
import type { ApiConfig } from '../config';

export interface IceCredentialProvider {
  /** True when TURN is configured, so relay-only (Privacy_Mode) connections are possible. */
  readonly relayAvailable: boolean;
  /** Returns a fresh ICE_Config: STUN always, TURN entries only when configured. */
  issue(now: number): IceConfig;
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

export function createIceCredentialProvider(
  config: Pick<ApiConfig, 'stunUrls' | 'turn'>,
  ttlMs: number = TURN_CREDENTIAL_TTL_MS,
): IceCredentialProvider {
  const stunGroups = chunk(config.stunUrls);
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
