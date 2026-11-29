/**
 * Unit tests for the Ice_Credential_Provider (R17.5, R9.2, R9.3).
 */
import { createHmac } from 'node:crypto';
import { iceConfigSchema, TURN_CREDENTIAL_TTL_MS } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import {
  createIceCredentialProvider,
  createTurnRestCredential,
  IceConfigurationError,
} from './iceCredentialProvider';

const SECRET = 'test-turn-shared-secret-0123456789';
const STUN = ['stun:stun.example.org:3478'];
const TURN = ['turn:turn.example.org:3478?transport=udp', 'turns:turn.example.org:5349?transport=tcp'];
const NOW = 1_700_000_000_000;
const OPAQUE_ID = /^[A-Za-z0-9_-]{22}$/;

function turnProvider(ttlMs?: number) {
  return createIceCredentialProvider({ stunUrls: STUN, turn: { urls: TURN, sharedSecret: SECRET } }, ttlMs);
}

function urls(scheme: 'stun' | 'turn', count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${scheme}:host${index}.example.org:3478`);
}

function splitUsername(username: string | undefined): string[] {
  return (username ?? '').split(':');
}

describe('createTurnRestCredential', () => {
  it('matches a fixed, independently computed HMAC-SHA1 vector', () => {
    // Expected value computed once with OpenSSL, independent of node:crypto:
    //   printf '%s' '1700000600:fixedOpaqueId' \
    //     | openssl dgst -sha1 -hmac 'test-turn-shared-secret-0123456789' -binary | base64
    const credential = createTurnRestCredential(SECRET, 1_700_000_600_000, 'fixedOpaqueId');
    expect(credential).toEqual({
      username: '1700000600:fixedOpaqueId',
      credential: 'WOvOWqCXZxRImDomDibMwfCst9Y=',
    });
  });

  it('floors the expiry to whole unix seconds', () => {
    expect(createTurnRestCredential(SECRET, 1_700_000_600_999, 'id').username).toBe('1700000600:id');
  });
});

describe('createIceCredentialProvider', () => {
  it('issues STUN only and no relay when TURN is unconfigured', () => {
    const provider = createIceCredentialProvider({ stunUrls: STUN, turn: null });
    expect(provider.relayAvailable).toBe(false);
    const config = provider.issue(NOW);
    expect(config).toEqual({ iceServers: [{ urls: STUN }] });
    expect(iceConfigSchema.safeParse(config).success).toBe(true);
  });

  it('issues TURN credentials that validate against iceConfigSchema', () => {
    const provider = turnProvider();
    expect(provider.relayAvailable).toBe(true);
    const config = provider.issue(NOW);
    expect(iceConfigSchema.safeParse(config).success).toBe(true);
    expect(config.iceServers[0]).toEqual({ urls: STUN });
    const turn = config.iceServers[1];
    expect(turn?.urls).toEqual(TURN);
    expect(turn?.credential).toBe(createHmac('sha1', SECRET).update(turn?.username ?? '').digest('base64'));
  });

  it('sets the expiry to now + default TTL in unix seconds, floored', () => {
    const now = NOW + 999;
    const [expiry] = splitUsername(turnProvider().issue(now).iceServers[1]?.username);
    expect(Number(expiry)).toBe(Math.floor((now + TURN_CREDENTIAL_TTL_MS) / 1000));
    expect(Number(expiry)).toBe(1_700_003_600);
  });

  it('honours a configured TTL', () => {
    const [expiry] = splitUsername(turnProvider(60_000).issue(NOW).iceServers[1]?.username);
    expect(Number(expiry)).toBe(NOW / 1000 + 60);
  });

  it('uses a fresh opaque id with no account data on every issue', () => {
    const provider = turnProvider();
    const ids = new Set<string>();
    for (let index = 0; index < 50; index += 1) {
      const parts = splitUsername(provider.issue(NOW).iceServers[1]?.username);
      // Exactly "<expiry>:<opaqueId>": nothing else is encoded in the username.
      expect(parts).toHaveLength(2);
      const opaqueId = parts[1] ?? '';
      // The provider receives no account, email or Match_ID input; the id is
      // 16 random bytes as base64url and cannot contain '@' or ':'.
      expect(opaqueId).toMatch(OPAQUE_ID);
      ids.add(opaqueId);
    }
    expect(ids.size).toBe(50);
  });

  it('shares one credential across all TURN entries of one issue', () => {
    const provider = createIceCredentialProvider({
      stunUrls: STUN,
      turn: { urls: urls('turn', 6), sharedSecret: SECRET },
    });
    const [, first, second] = provider.issue(NOW).iceServers;
    expect(first?.username).toBeDefined();
    expect(second?.username).toBe(first?.username);
    expect(second?.credential).toBe(first?.credential);
  });

  it('never exposes the shared secret in issued config or the provider object', () => {
    const provider = turnProvider();
    const config = provider.issue(NOW);
    expect(JSON.stringify(config)).not.toContain(SECRET);
    expect(JSON.stringify(provider)).not.toContain(SECRET);
    expect(Object.values(provider)).not.toContain(SECRET);
  });

  it('returns fresh arrays so callers cannot mutate later issues', () => {
    const provider = turnProvider();
    const first = provider.issue(NOW);
    first.iceServers[0]?.urls.push('stun:evil.example.org');
    expect(provider.issue(NOW).iceServers[0]?.urls).toEqual(STUN);
  });
});

describe('createIceCredentialProvider URL limits', () => {
  it('chunks URLs into servers of at most 4 URLs', () => {
    const provider = createIceCredentialProvider({
      stunUrls: urls('stun', 5),
      turn: { urls: urls('turn', 4), sharedSecret: SECRET },
    });
    const config = provider.issue(NOW);
    expect(config.iceServers.map((server) => server.urls.length)).toEqual([4, 1, 4]);
    expect(config.iceServers[2]?.username).toBeDefined();
    expect(iceConfigSchema.safeParse(config).success).toBe(true);
  });

  it('accepts the maximum of 4 servers with 4 URLs each', () => {
    const provider = createIceCredentialProvider({
      stunUrls: urls('stun', 8),
      turn: { urls: urls('turn', 8), sharedSecret: SECRET },
    });
    const config = provider.issue(NOW);
    expect(config.iceServers).toHaveLength(4);
    expect(iceConfigSchema.safeParse(config).success).toBe(true);
  });

  it('rejects configurations that would need more than 4 servers', () => {
    expect(() => createIceCredentialProvider({ stunUrls: urls('stun', 17), turn: null })).toThrow(
      IceConfigurationError,
    );
    // 4 STUN URLs + 13 TURN URLs = 1 + 4 servers.
    expect(() =>
      createIceCredentialProvider({ stunUrls: urls('stun', 4), turn: { urls: urls('turn', 13), sharedSecret: SECRET } }),
    ).toThrow(IceConfigurationError);
    // Partially filled groups count as whole servers: 5 STUN -> 2, 9 TURN -> 3.
    expect(() =>
      createIceCredentialProvider({ stunUrls: urls('stun', 5), turn: { urls: urls('turn', 9), sharedSecret: SECRET } }),
    ).toThrow(IceConfigurationError);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects TTL %s', (ttlMs) => {
    expect(() => turnProvider(ttlMs)).toThrow(IceConfigurationError);
  });

  it('keeps the shared secret out of configuration error messages', () => {
    let error: unknown;
    try {
      createIceCredentialProvider({ stunUrls: STUN, turn: { urls: urls('turn', 16), sharedSecret: SECRET } });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(IceConfigurationError);
    expect((error as Error).name).toBe('IceConfigurationError');
    expect(String(error)).not.toContain(SECRET);
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });
});
