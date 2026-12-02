/**
 * Auth client result mapping and response validation (R3.6 to R3.8, R3.13,
 * R4.3). MOCK: `fetch` is a labelled test fake that records requests and
 * returns canned `Response` objects; no API_Server runs here. The real
 * endpoints are covered by the API integration tests and the e2e suite.
 */
import { describe, expect, it } from 'vitest';
import { AUTH_PATHS, createAuthClient, parseMe, type FetchFn } from './authClient';

interface RecordedRequest {
  readonly input: string;
  readonly init: RequestInit;
}

/** MOCK fetch: answers every request with `respond()` and records it. */
function mockFetch(respond: () => Response | Promise<Response>): { fetch: FetchFn; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  return {
    requests,
    fetch: async (input, init) => {
      requests.push({ input, init });
      return respond();
    },
  };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const failingFetch: FetchFn = async () => {
  throw new TypeError('Failed to fetch');
};

const ME = { user: { id: 'u1', email: 'tester@example.com', role: 'user' }, attestation: { current: false, termsVersion: 1 } };

describe('signIn', () => {
  it('posts the credentials as JSON to the same-origin sign-in path', async () => {
    const fake = mockFetch(() => json(200, { redirect: false, token: 't', user: { id: 'u1' } }));
    const result = await createAuthClient({ fetch: fake.fetch }).signIn({ email: 'a@example.com', password: 'pw' });

    expect(result).toEqual({ kind: 'ok' });
    expect(fake.requests).toHaveLength(1);
    const [request] = fake.requests;
    expect(request?.input).toBe(AUTH_PATHS.signIn);
    expect(request?.init.method).toBe('POST');
    expect(request?.init.credentials).toBe('same-origin');
    expect(request?.init.headers).toMatchObject({ 'content-type': 'application/json' });
    expect(JSON.parse(String(request?.init.body))).toEqual({ email: 'a@example.com', password: 'pw' });
  });

  it.each([
    ['401 invalid credentials', json(401, { code: 'INVALID_EMAIL_OR_PASSWORD' }), 'invalid-credentials'],
    ['400 malformed email', json(400, { code: 'INVALID_EMAIL' }), 'invalid-credentials'],
    ['429 JossChat limit', json(429, { error: 'too-many-attempts' }), 'too-many-attempts'],
    ['429 Better Auth limit', new Response('', { status: 429 }), 'too-many-attempts'],
  ])('maps %s', async (_label, response, kind) => {
    const fake = mockFetch(() => response);
    expect(await createAuthClient({ fetch: fake.fetch }).signIn({ email: 'a@example.com', password: 'pw' })).toEqual({
      kind,
    });
  });

  it.each([
    ['403 forbidden origin', json(403, { error: 'forbidden-origin' }), 403],
    ['400 other validation error', json(400, { code: 'VALIDATION_ERROR' }), 400],
    ['502 proxy error', new Response('Bad Gateway', { status: 502 }), 502],
    ['200 HTML fallback page', new Response('<!doctype html>', { status: 200 }), 200],
  ])('reports %s as an unexpected response', async (_label, response, status) => {
    const fake = mockFetch(() => response);
    expect(await createAuthClient({ fetch: fake.fetch }).signIn({ email: 'a@example.com', password: 'pw' })).toEqual({
      kind: 'unexpected-response',
      status,
    });
  });

  it('reports a rejected fetch as a network error', async () => {
    expect(await createAuthClient({ fetch: failingFetch }).signIn({ email: 'a@example.com', password: 'pw' })).toEqual({
      kind: 'network-error',
    });
  });
});

describe('signOut', () => {
  it('posts to the sign-out path and accepts the Better Auth success body', async () => {
    const fake = mockFetch(() => json(200, { success: true }));
    expect(await createAuthClient({ fetch: fake.fetch }).signOut()).toEqual({ kind: 'ok' });
    expect(fake.requests[0]?.input).toBe(AUTH_PATHS.signOut);
    expect(fake.requests[0]?.init.method).toBe('POST');
    expect(fake.requests[0]?.init.credentials).toBe('same-origin');
  });

  it('reports a non-success body, an error status and a network error', async () => {
    expect(await createAuthClient({ fetch: mockFetch(() => json(200, {})).fetch }).signOut()).toEqual({
      kind: 'unexpected-response',
      status: 200,
    });
    expect(await createAuthClient({ fetch: mockFetch(() => json(403, {})).fetch }).signOut()).toEqual({
      kind: 'unexpected-response',
      status: 403,
    });
    expect(await createAuthClient({ fetch: failingFetch }).signOut()).toEqual({ kind: 'network-error' });
  });
});

describe('getMe', () => {
  it('returns the validated account and attestation status', async () => {
    const fake = mockFetch(() => json(200, { ...ME, extra: 'ignored' }));
    expect(await createAuthClient({ fetch: fake.fetch }).getMe()).toEqual({ kind: 'ok', me: ME });
    expect(fake.requests[0]?.input).toBe(AUTH_PATHS.me);
    expect(fake.requests[0]?.init.method).toBe('GET');
    expect(fake.requests[0]?.init.body).toBeUndefined();
  });

  it('maps 401 to unauthenticated', async () => {
    const fake = mockFetch(() => json(401, { error: 'unauthorized' }));
    expect(await createAuthClient({ fetch: fake.fetch }).getMe()).toEqual({ kind: 'unauthenticated' });
  });

  it('rejects a 200 body that does not match the expected shape', async () => {
    const fake = mockFetch(() => new Response('<!doctype html>', { status: 200 }));
    expect(await createAuthClient({ fetch: fake.fetch }).getMe()).toEqual({ kind: 'unexpected-response', status: 200 });
  });

  it('reports a network error', async () => {
    expect(await createAuthClient({ fetch: failingFetch }).getMe()).toEqual({ kind: 'network-error' });
  });
});

describe('parseMe', () => {
  it.each([
    ['null', null],
    ['missing user', { attestation: ME.attestation }],
    ['empty email', { ...ME, user: { id: 'u1', email: '' } }],
    ['missing attestation', { user: ME.user }],
    ['non-boolean current', { ...ME, attestation: { current: 'yes', termsVersion: 1 } }],
    ['fractional terms version', { ...ME, attestation: { current: true, termsVersion: 1.5 } }],
    ['zero terms version', { ...ME, attestation: { current: true, termsVersion: 0 } }],
  ])('rejects %s', (_label, body) => {
    expect(parseMe(body)).toBeNull();
  });
});

describe('confirmAttestation', () => {
  it('posts to the attestation path and returns the recorded status', async () => {
    const fake = mockFetch(() => json(200, { attestation: { current: true, termsVersion: 1 } }));
    expect(await createAuthClient({ fetch: fake.fetch }).confirmAttestation()).toEqual({
      kind: 'ok',
      attestation: { current: true, termsVersion: 1 },
    });
    expect(fake.requests[0]?.input).toBe(AUTH_PATHS.attestation);
    expect(fake.requests[0]?.init.method).toBe('POST');
  });

  it.each([
    ['401', json(401, { error: 'unauthorized' }), { kind: 'unauthenticated' }],
    ['403 not-eligible', json(403, { error: 'not-eligible' }), { kind: 'not-eligible' }],
    ['403 forbidden origin', json(403, { error: 'forbidden-origin' }), { kind: 'unexpected-response', status: 403 }],
    ['200 without attestation', json(200, {}), { kind: 'unexpected-response', status: 200 }],
  ])('maps %s', async (_label, response, expected) => {
    const fake = mockFetch(() => response);
    expect(await createAuthClient({ fetch: fake.fetch }).confirmAttestation()).toEqual(expected);
  });

  it('reports a network error', async () => {
    expect(await createAuthClient({ fetch: failingFetch }).confirmAttestation()).toEqual({ kind: 'network-error' });
  });
});
