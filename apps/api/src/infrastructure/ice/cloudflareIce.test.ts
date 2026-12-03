/**
 * Cloudflare TURN credential issuance (M4.5). Every test injects `fetch`; no network is used.
 * The request/response shapes follow https://developers.cloudflare.com/realtime/turn/generate-credentials/.
 */
import { iceConfigSchema, TURN_CREDENTIAL_TTL_MS } from '@josschat/shared';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../logger';
import {
  CLOUDFLARE_MAX_RESPONSE_BYTES,
  CLOUDFLARE_MAX_TTL_SECONDS,
  createIceCredentialProvider,
  IceConfigurationError,
} from './iceCredentialProvider';

const KEY_ID = 'key-id-0123456789abcdef';
const TOKEN = 'cf-token-SECRET-0123456789';
const STUN = ['stun:stun.example.org:3478'];
const NOW = 1_700_000_000_000;

const CF_BODY = {
  iceServers: [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] },
    {
      urls: [
        'turn:turn.cloudflare.com:3478?transport=udp',
        'turn:turn.cloudflare.com:3478?transport=tcp',
        'turns:turn.cloudflare.com:5349?transport=tcp',
        'turn:turn.cloudflare.com:443?transport=udp',
        'turn:turn.cloudflare.com:80?transport=tcp',
        'turns:turn.cloudflare.com:443?transport=tcp',
      ],
      username: 'user-abc',
      credential: 'cred-xyz',
    },
  ],
};

interface Call {
  url: string;
  init: RequestInit;
}

function setup(respond: (call: Call) => Response | Promise<Response>, options: { timeoutMs?: number } = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return Promise.resolve(respond(call));
  }) as unknown as typeof fetch;
  const provider = createIceCredentialProvider(
    { stunUrls: STUN, turn: null, cloudflareTurn: { keyId: KEY_ID, apiToken: TOKEN } },
    undefined,
    {
      fetch: fetchFn,
      logger: createLogger({ sink: (_level, line) => logs.push(line) }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    },
  );
  return { provider, calls, logs };
}

const json = (body: unknown, status = 201) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function expectStunOnlyAndLogged(
  respond: (call: Call) => Response | Promise<Response>,
  code: string,
  options: { timeoutMs?: number } = {},
) {
  const { provider, logs } = setup(respond, options);
  const config = await provider.issue(NOW);
  expect(config).toEqual({ iceServers: [{ urls: STUN }] });
  expect(logs).toHaveLength(1);
  expect(JSON.parse(logs[0]!)).toMatchObject({ event: 'ice.cloudflare-failed', code });
  for (const secret of [TOKEN, KEY_ID]) expect(logs.join('\n')).not.toContain(secret);
}

describe('Cloudflare ICE provider', () => {
  it('reports relayAvailable without any network call', () => {
    const { provider, calls } = setup(() => json(CF_BODY));
    expect(provider.relayAvailable).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('sends the documented request and never exposes the secrets', async () => {
    const { provider, calls } = setup(() => json(CF_BODY));
    const config = await provider.issue(NOW);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(`https://rtc.live.cloudflare.com/v1/turn/keys/${KEY_ID}/credentials/generate-ice-servers`);
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual({ ttl: TURN_CREDENTIAL_TTL_MS / 1000 });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.redirect).toBe('error');
    for (const secret of [TOKEN, KEY_ID]) {
      expect(JSON.stringify(config)).not.toContain(secret);
      expect(JSON.stringify(provider)).not.toContain(secret);
    }
  });

  it('keeps configured STUN first, drops Cloudflare STUN and splits TURN URLs into valid servers', async () => {
    const { provider } = setup(() => json(CF_BODY));
    const config = await provider.issue(NOW);
    expect(iceConfigSchema.safeParse(config).success).toBe(true);
    expect(config.iceServers).toEqual([
      { urls: STUN },
      { urls: CF_BODY.iceServers[1]!.urls!.slice(0, 4), username: 'user-abc', credential: 'cred-xyz' },
      { urls: CF_BODY.iceServers[1]!.urls!.slice(4), username: 'user-abc', credential: 'cred-xyz' },
    ]);
  });

  it.each([
    [3_600_000, 3600],
    [1, 1],
    [1_500, 2],
    [1_000_000_000_000, CLOUDFLARE_MAX_TTL_SECONDS],
  ])('requests ttl for %i ms as %i seconds (max 48 h)', async (ttlMs, seconds) => {
    let body = '';
    const provider = createIceCredentialProvider(
      { stunUrls: STUN, turn: null, cloudflareTurn: { keyId: KEY_ID, apiToken: TOKEN } },
      ttlMs,
      {
        fetch: ((_url: string, init: RequestInit) => {
          body = init.body as string;
          return Promise.resolve(json(CF_BODY));
        }) as unknown as typeof fetch,
      },
    );
    await provider.issue(NOW);
    expect(JSON.parse(body)).toEqual({ ttl: seconds });
  });

  it('drops malformed entries and keeps valid ones', async () => {
    const { provider } = setup(() =>
      json({
        iceServers: [
          null,
          { urls: ['turn:bad.example.org'], username: 'u' },
          { urls: ['http://evil.example.org'], username: 'u', credential: 'c' },
          { urls: 'turns:good.example.org:443', username: 'u2', credential: 'c2' },
        ],
      }),
    );
    expect((await provider.issue(NOW)).iceServers).toEqual([
      { urls: STUN },
      { urls: ['turns:good.example.org:443'], username: 'u2', credential: 'c2' },
    ]);
  });

  it.each([
    ['no TURN entry', () => json({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] }), 'no-relay'],
    ['empty iceServers', () => json({ iceServers: [] }), 'no-relay'],
    ['missing iceServers', () => json({}), 'invalid-response'],
    ['non-JSON body', () => new Response('<html>', { status: 200 }), 'invalid-response'],
    ['HTTP 500', () => new Response('{}', { status: 500 }), 'http-error'],
    ['HTTP 401', () => new Response('{}', { status: 401 }), 'http-error'],
    [
      'oversize body',
      () => new Response(JSON.stringify({ pad: 'x'.repeat(CLOUDFLARE_MAX_RESPONSE_BYTES) }), { status: 200 }),
      'oversize-response',
    ],
  ])('fails closed to STUN only on %s', async (_name, respond, code) => {
    await expectStunOnlyAndLogged(respond, code);
  });

  it('fails with timeout when fetch does not answer in time', async () => {
    await expectStunOnlyAndLogged(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      'timeout',
      { timeoutMs: 20 },
    );
  });

  it('fails with network-error without logging the error text', async () => {
    const { provider, logs } = setup(() => {
      throw new Error(`connect failed to ${KEY_ID} with ${TOKEN}`);
    });
    expect(await provider.issue(NOW)).toEqual({ iceServers: [{ urls: STUN }] });
    expect(JSON.parse(logs[0]!)).toMatchObject({ code: 'network-error' });
    expect(logs.join('\n')).not.toContain(TOKEN);
  });
});

describe('Cloudflare ICE provider construction', () => {
  it('rejects Cloudflare combined with coturn', () => {
    expect(() =>
      createIceCredentialProvider({
        stunUrls: STUN,
        turn: { urls: ['turn:t.example.org'], sharedSecret: 'x'.repeat(20) },
        cloudflareTurn: { keyId: KEY_ID, apiToken: TOKEN },
      }),
    ).toThrow(IceConfigurationError);
  });

  it('rejects STUN lists that leave no room for TURN servers, without leaking secrets', () => {
    const stunUrls = Array.from({ length: 16 }, (_, i) => `stun:s${i}.example.org:3478`);
    try {
      createIceCredentialProvider({ stunUrls, turn: null, cloudflareTurn: { keyId: KEY_ID, apiToken: TOKEN } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(IceConfigurationError);
      expect(String(error)).not.toContain(TOKEN);
    }
  });
});
