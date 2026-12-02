/**
 * Same-origin client for `/api/admin/*`. Every call takes an AbortSignal and
 * resolves to a typed result; it never throws. An aborted request resolves to
 * `network-error`; callers that aborted on purpose ignore the result.
 * No body, email or password is logged.
 */

export const ADMIN_PATHS = Object.freeze({
  stats: '/api/admin/stats',
  users: '/api/admin/users',
  reports: '/api/admin/reports',
  userAction: (userId: string, action: AdminUserAction): string =>
    `/api/admin/users/${encodeURIComponent(userId)}/${action}`,
});

export type AdminUserAction = 'disable' | 'enable' | 'revoke-sessions';

export interface DashboardStats {
  readonly totalTesters: number;
  readonly onlineTesters: number;
  readonly searchingTesters: number;
  readonly activeMatches: number;
  readonly disabledTesters: number;
  readonly totalReports: number;
}

export interface AdminUserRow {
  readonly id: string;
  readonly email: string;
  readonly createdAt: string;
  readonly status: 'enabled' | 'disabled';
  readonly online: boolean;
  readonly attestation: { readonly current: boolean };
}

export interface AdminReportRow {
  readonly id: string;
  readonly createdAt: string;
  readonly reporter: { readonly id: string; readonly email: string };
  readonly reported: {
    readonly id: string;
    readonly email: string;
    readonly role: string | null;
    readonly status: 'enabled' | 'disabled';
  };
  readonly matchId: string;
  readonly reason: string;
}

export interface UnexpectedResponse {
  readonly kind: 'unexpected-response';
  readonly status: number;
}
export interface NetworkError {
  readonly kind: 'network-error';
}

/** Failures every call can return. `unauthorized` and `forbidden` end the dashboard session view (R8.7). */
export type AdminFailure =
  | { readonly kind: 'unauthorized' }
  | { readonly kind: 'forbidden' }
  | NetworkError
  | UnexpectedResponse;

/** Action routes can also refuse the target (R8.13); shown inline, never ends the session. */
export type AdminActionFailure =
  | AdminFailure
  | { readonly kind: 'forbidden-target' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'already-exists' }
  | { readonly kind: 'invalid-request' }
  | { readonly kind: 'rate-limited' };

export type AdminResult<T> = ({ readonly kind: 'ok' } & T) | AdminFailure;
export type AdminActionResult<T> = ({ readonly kind: 'ok' } & T) | AdminActionFailure;

export interface ListUsersParams {
  readonly q?: string;
  readonly limit?: number;
}

export interface AdminClient {
  getStats(signal: AbortSignal): Promise<AdminResult<{ stats: DashboardStats }>>;
  listUsers(params: ListUsersParams, signal: AbortSignal): Promise<AdminResult<{ users: AdminUserRow[] }>>;
  createUser(
    body: { email: string; password: string },
    signal: AbortSignal,
  ): Promise<AdminActionResult<{ id: string; email: string }>>;
  runUserAction(
    userId: string,
    action: AdminUserAction,
    signal: AbortSignal,
  ): Promise<AdminActionResult<{ revokedSessions?: number }>>;
  listReports(params: { limit?: number }, signal: AbortSignal): Promise<AdminResult<{ reports: AdminReportRow[] }>>;
}

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;
export interface AdminClientOptions {
  /** Defaults to the global `fetch`. */
  readonly fetch?: FetchFn;
}

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isStatus = (v: unknown): v is 'enabled' | 'disabled' => v === 'enabled' || v === 'disabled';

export function parseStats(v: unknown): DashboardStats | null {
  if (!isObject(v)) return null;
  const { totalTesters, onlineTesters, searchingTesters, activeMatches, disabledTesters, totalReports } = v;
  if (
    !isCount(totalTesters) || !isCount(onlineTesters) || !isCount(searchingTesters) ||
    !isCount(activeMatches) || !isCount(disabledTesters) || !isCount(totalReports)
  ) {
    return null;
  }
  return { totalTesters, onlineTesters, searchingTesters, activeMatches, disabledTesters, totalReports };
}

function parseUserRow(v: unknown): AdminUserRow | null {
  if (!isObject(v) || !isObject(v['attestation'])) return null;
  const { id, email, createdAt, status, online } = v;
  const current = v['attestation']['current'];
  if (!isStr(id) || !isStr(email) || !isStr(createdAt) || !isStatus(status) || typeof online !== 'boolean') return null;
  if (typeof current !== 'boolean') return null;
  return { id, email, createdAt, status, online, attestation: { current } };
}

function parseReportRow(v: unknown): AdminReportRow | null {
  if (!isObject(v) || !isObject(v['reporter']) || !isObject(v['reported'])) return null;
  const { id, createdAt, matchId, reason } = v;
  const { reporter, reported } = v;
  if (!isStr(id) || !isStr(createdAt) || !isStr(matchId) || !isStr(reason)) return null;
  if (!isStr(reporter['id']) || !isStr(reporter['email'])) return null;
  const role = reported['role'];
  if (!isStr(reported['id']) || !isStr(reported['email']) || !isStatus(reported['status'])) return null;
  if (role !== null && !isStr(role)) return null;
  return {
    id,
    createdAt,
    matchId,
    reason,
    reporter: { id: reporter['id'], email: reporter['email'] },
    reported: { id: reported['id'], email: reported['email'], role, status: reported['status'] },
  };
}

function parseList<T>(v: unknown, field: string, parseItem: (i: unknown) => T | null): T[] | null {
  if (!isObject(v) || !Array.isArray(v[field])) return null;
  const items: T[] = [];
  for (const raw of v[field] as unknown[]) {
    const item = parseItem(raw);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

export function createAdminClient(options: AdminClientOptions = {}): AdminClient {
  const doFetch: FetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function call(
    path: string,
    method: 'GET' | 'POST',
    signal: AbortSignal,
    body?: unknown,
  ): Promise<{ response: Response; json: unknown } | null> {
    try {
      const response = await doFetch(path, {
        method,
        signal,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      let json: unknown = null;
      try {
        json = (await response.json()) as unknown;
      } catch {
        json = null;
      }
      return { response, json };
    } catch {
      return null;
    }
  }

  const NETWORK: NetworkError = { kind: 'network-error' };
  const errorCode = (json: unknown): unknown => (isObject(json) ? json['error'] : undefined);

  function failure(response: Response, json: unknown, actions: boolean): AdminActionFailure {
    const { status } = response;
    const code = errorCode(json);
    if (status === 401) return { kind: 'unauthorized' };
    if (status === 403) {
      if (actions && code === 'forbidden-target') return { kind: 'forbidden-target' };
      if (code === 'forbidden') return { kind: 'forbidden' };
      return { kind: 'unexpected-response', status };
    }
    if (actions) {
      if (status === 404 && code === 'not-found') return { kind: 'not-found' };
      if (status === 409 && code === 'already-exists') return { kind: 'already-exists' };
      if (status === 400 && code === 'invalid-request') return { kind: 'invalid-request' };
      if (status === 429 && code === 'rate-limited') return { kind: 'rate-limited' };
    }
    return { kind: 'unexpected-response', status };
  }

  function query(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') search.set(k, String(v));
    const text = search.toString();
    return text === '' ? '' : `?${text}`;
  }

  return {
    async getStats(signal) {
      const r = await call(ADMIN_PATHS.stats, 'GET', signal);
      if (r === null) return NETWORK;
      if (!r.response.ok) return failure(r.response, r.json, false) as AdminFailure;
      const stats = parseStats(r.json);
      return stats === null ? { kind: 'unexpected-response', status: r.response.status } : { kind: 'ok', stats };
    },

    async listUsers(params, signal) {
      const r = await call(ADMIN_PATHS.users + query({ q: params.q, limit: params.limit }), 'GET', signal);
      if (r === null) return NETWORK;
      if (!r.response.ok) return failure(r.response, r.json, false) as AdminFailure;
      const users = parseList(r.json, 'users', parseUserRow);
      return users === null ? { kind: 'unexpected-response', status: r.response.status } : { kind: 'ok', users };
    },

    async createUser(body, signal) {
      const r = await call(ADMIN_PATHS.users, 'POST', signal, { email: body.email, password: body.password });
      if (r === null) return NETWORK;
      if (r.response.status === 201 && isObject(r.json) && isStr(r.json['id']) && isStr(r.json['email'])) {
        return { kind: 'ok', id: r.json['id'], email: r.json['email'] };
      }
      return failure(r.response, r.json, true);
    },

    async runUserAction(userId, action, signal) {
      const r = await call(ADMIN_PATHS.userAction(userId, action), 'POST', signal, {});
      if (r === null) return NETWORK;
      if (r.response.ok && isObject(r.json)) {
        if (action === 'revoke-sessions') {
          return isCount(r.json['revokedSessions'])
            ? { kind: 'ok', revokedSessions: r.json['revokedSessions'] }
            : { kind: 'unexpected-response', status: r.response.status };
        }
        return r.json['ok'] === true ? { kind: 'ok' } : { kind: 'unexpected-response', status: r.response.status };
      }
      return failure(r.response, r.json, true);
    },

    async listReports(params, signal) {
      const r = await call(ADMIN_PATHS.reports + query({ limit: params.limit }), 'GET', signal);
      if (r === null) return NETWORK;
      if (!r.response.ok) return failure(r.response, r.json, false) as AdminFailure;
      const reports = parseList(r.json, 'reports', parseReportRow);
      return reports === null ? { kind: 'unexpected-response', status: r.response.status } : { kind: 'ok', reports };
    },
  };
}
