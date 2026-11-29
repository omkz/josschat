/**
 * HTTP routes of the moderation module: `POST /api/report` and `POST /api/block`
 * (R12.1, R12.2, R12.4 to R12.6, R12.9 to R12.11). The `/api` Origin guard in
 * `app.ts` runs before these handlers.
 *
 * The body names the partner only by Match_ID. Unknown body fields are
 * stripped by the schema and never read, so a client-supplied Tester id has no
 * effect (R12.10). Responses carry only `{ ended }` or an error code, never a
 * partner email or id (R12.6, R15.4). Nothing from the body is logged.
 */
import { matchIdSchema, reportReasonSchema } from '@josschat/shared';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { SessionLookup } from '../auth/session';
import type { ModerationResult, ModerationService } from './service';

/** Largest accepted request body; a valid body is well under 200 bytes. */
export const MODERATION_BODY_MAX_BYTES = 1_024;

const reportBodySchema = z.object({ matchId: matchIdSchema, reason: reportReasonSchema });
const blockBodySchema = z.object({ matchId: matchIdSchema });

export interface ModerationRouteDependencies {
  readonly service: ModerationService;
  readonly getSession: SessionLookup;
  /** Account check after the session (banned accounts are refused). */
  readonly isAccountEnabled: (userId: string, now: Date) => boolean;
  readonly now?: () => number;
}

/** Reads a bounded JSON body. Returns `undefined` for an oversize, unreadable or non-JSON body. */
async function readJsonBody(c: Context): Promise<unknown> {
  const declared = c.req.header('content-length');
  if (declared !== undefined && Number(declared) > MODERATION_BODY_MAX_BYTES) return undefined;
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return undefined;
  }
  if (new TextEncoder().encode(text).byteLength > MODERATION_BODY_MAX_BYTES) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function respond(c: Context, result: ModerationResult): Response {
  if (result.ok) return c.json({ ended: result.ended });
  if (result.error === 'unknown-match') return c.json({ error: 'unknown-match' }, 404);
  return c.json({ error: 'rate-limited' }, 429);
}

export function mountModerationRoutes(app: Hono, deps: ModerationRouteDependencies): void {
  const { service, getSession, isAccountEnabled, now = Date.now } = deps;

  /** Session and account checks shared by both routes; returns the Tester id or an error response. */
  async function authorize(c: Context): Promise<string | Response> {
    c.header('Cache-Control', 'no-store');
    const session = await getSession(c.req.raw.headers);
    if (session === null) return c.json({ error: 'unauthorized' }, 401);
    if (!isAccountEnabled(session.userId, new Date(now()))) return c.json({ error: 'not-eligible' }, 403);
    return session.userId;
  }

  app.post('/api/report', async (c) => {
    const testerId = await authorize(c);
    if (typeof testerId !== 'string') return testerId;
    const body = reportBodySchema.safeParse(await readJsonBody(c));
    if (!body.success) return c.json({ error: 'invalid-request' }, 400);
    return respond(c, service.report(testerId, body.data.matchId, body.data.reason));
  });

  app.post('/api/block', async (c) => {
    const testerId = await authorize(c);
    if (typeof testerId !== 'string') return testerId;
    const body = blockBodySchema.safeParse(await readJsonBody(c));
    if (!body.success) return c.json({ error: 'invalid-request' }, 400);
    return respond(c, service.block(testerId, body.data.matchId));
  });
}
