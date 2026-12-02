/**
 * Same-origin client for the auth and account endpoints of the API_Server
 * (R3.6 to R3.10, R3.13, R4.3). Every call resolves to a typed result and never
 * throws: network failures, unexpected status codes and response bodies that
 * do not match the expected shape all become explicit result kinds, so views
 * can render a defined state for each one.
 *
 * Requests go to relative `/api` paths with `credentials: 'same-origin'`; the
 * session cookie is HTTP-only and never read here. No credential or response
 * body is logged.
 */

export const AUTH_PATHS = Object.freeze({
  signIn: '/api/auth/sign-in/email',
  signOut: '/api/auth/sign-out',
  me: '/api/me',
  attestation: '/api/attestation',
});

/** The signed-in Tester's own account. Partner data is never part of it. */
export interface AuthUser {
  readonly id: string;
  readonly email: string;
  /** `admin` for an Administrator, `user` for a Tester; null when unset. */
  readonly role: string | null;
}

/** Whether the Tester has confirmed the current terms version (R4.3). */
export interface AttestationStatus {
  readonly current: boolean;
  readonly termsVersion: number;
}

/** Body of `GET /api/me`. */
export interface Me {
  readonly user: AuthUser;
  readonly attestation: AttestationStatus;
}

/** Any status or body the client does not expect (including an HTML fallback page). */
export interface UnexpectedResponse {
  readonly kind: 'unexpected-response';
  readonly status: number;
}

export interface NetworkError {
  readonly kind: 'network-error';
}

export type SignInResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'invalid-credentials' }
  | { readonly kind: 'too-many-attempts' }
  | NetworkError
  | UnexpectedResponse;

export type SignOutResult = { readonly kind: 'ok' } | NetworkError | UnexpectedResponse;

export type MeResult =
  | { readonly kind: 'ok'; readonly me: Me }
  | { readonly kind: 'unauthenticated' }
  | NetworkError
  | UnexpectedResponse;

export type AttestationResult =
  | { readonly kind: 'ok'; readonly attestation: AttestationStatus }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'not-eligible' }
  | NetworkError
  | UnexpectedResponse;

export interface SignInCredentials {
  readonly email: string;
  readonly password: string;
}

export interface AuthClient {
  signIn(credentials: SignInCredentials): Promise<SignInResult>;
  signOut(): Promise<SignOutResult>;
  getMe(): Promise<MeResult>;
  confirmAttestation(): Promise<AttestationResult>;
}

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface AuthClientOptions {
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchFn;
}

// --- response shape guards ---

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function parseAttestationStatus(value: unknown): AttestationStatus | null {
  if (!isObject(value)) return null;
  const { current, termsVersion } = value;
  if (typeof current !== 'boolean') return null;
  if (typeof termsVersion !== 'number' || !Number.isSafeInteger(termsVersion) || termsVersion < 1) return null;
  return { current, termsVersion };
}

export function parseMe(value: unknown): Me | null {
  if (!isObject(value) || !isObject(value['user'])) return null;
  const { id, email, role } = value['user'];
  if (!isNonEmptyString(id) || !isNonEmptyString(email)) return null;
  if (role !== undefined && role !== null && typeof role !== 'string') return null;
  const attestation = parseAttestationStatus(value['attestation']);
  if (attestation === null) return null;
  return { user: { id, email, role: role ?? null }, attestation };
}

/** Reads a JSON body; null when the body is missing or not JSON. */
async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function errorField(body: unknown, field: 'error' | 'code'): unknown {
  return isObject(body) ? body[field] : undefined;
}

const unexpected = (response: Response): UnexpectedResponse => ({
  kind: 'unexpected-response',
  status: response.status,
});

const NETWORK_ERROR: NetworkError = Object.freeze({ kind: 'network-error' });

/** Better Auth's code for a malformed email address (status 400): shown as invalid credentials. */
const INVALID_EMAIL_CODE = 'INVALID_EMAIL';

export function createAuthClient(options: AuthClientOptions = {}): AuthClient {
  const doFetch: FetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function request(path: string, init: RequestInit): Promise<Response | null> {
    try {
      return await doFetch(path, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      });
    } catch {
      return null;
    }
  }

  return {
    async signIn({ email, password }) {
      const response = await request(AUTH_PATHS.signIn, {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      if (response === null) return NETWORK_ERROR;
      const body = await readJson(response);
      if (response.ok) return isObject(body) && isObject(body['user']) ? { kind: 'ok' } : unexpected(response);
      // 401 covers wrong passwords, unknown accounts and disabled accounts (R3.7).
      if (response.status === 401) return { kind: 'invalid-credentials' };
      if (response.status === 400 && errorField(body, 'code') === INVALID_EMAIL_CODE) {
        return { kind: 'invalid-credentials' };
      }
      // Both the JossChat limit and Better Auth's own limiter answer 429 (R3.8).
      if (response.status === 429) return { kind: 'too-many-attempts' };
      return unexpected(response);
    },

    async signOut() {
      const response = await request(AUTH_PATHS.signOut, { method: 'POST', body: '{}' });
      if (response === null) return NETWORK_ERROR;
      const body = await readJson(response);
      return response.ok && isObject(body) && body['success'] === true ? { kind: 'ok' } : unexpected(response);
    },

    async getMe() {
      const response = await request(AUTH_PATHS.me, { method: 'GET' });
      if (response === null) return NETWORK_ERROR;
      if (response.status === 401) return { kind: 'unauthenticated' };
      if (!response.ok) return unexpected(response);
      const me = parseMe(await readJson(response));
      return me === null ? unexpected(response) : { kind: 'ok', me };
    },

    async confirmAttestation() {
      const response = await request(AUTH_PATHS.attestation, { method: 'POST', body: '{}' });
      if (response === null) return NETWORK_ERROR;
      const body = await readJson(response);
      if (response.status === 401) return { kind: 'unauthenticated' };
      if (response.status === 403 && errorField(body, 'error') === 'not-eligible') return { kind: 'not-eligible' };
      if (!response.ok || !isObject(body)) return unexpected(response);
      const attestation = parseAttestationStatus(body['attestation']);
      return attestation === null ? unexpected(response) : { kind: 'ok', attestation };
    },
  };
}
