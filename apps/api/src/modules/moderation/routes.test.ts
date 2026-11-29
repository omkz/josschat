/**
 * Sanity tests for `POST /api/report` and `POST /api/block` through `createApp`
 * with a real Better Auth session, a temporary migrated SQLite database and a
 * real Matchmaker whose `isBlocked` reads the stored Blocks (R12.1, R12.2,
 * R12.4 to R12.6, R12.9 to R12.11, R6.3).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../app';
import { loadConfig } from '../../infrastructure/config';
import { createLogger } from '../../infrastructure/logger';
import { Matchmaker, type MatchmakerCommand } from '../matchmaking/matchmaker';
import { pairKey } from '../matchmaking/pairKey';
import { createUsersTestContext, TEST_ORIGIN, TEST_PASSWORD, type UsersTestContext } from '../users/testSupport';
import { isPairBlocked } from './repository';
import { createModerationService } from './service';

describe('moderation routes', () => {
  let ctx: UsersTestContext;
  let app: ReturnType<typeof createApp>;
  let matchmaker: Matchmaker;
  let executed: MatchmakerCommand[];
  let time: number;
  let ids: { a: string; b: string; c: string };
  let cookieA: string;

  beforeEach(async () => {
    ctx = createUsersTestContext();
    ids = {
      a: (await ctx.testers.create('a@example.com', TEST_PASSWORD)).userId,
      b: (await ctx.testers.create('b@example.com', TEST_PASSWORD)).userId,
      c: (await ctx.testers.create('c@example.com', TEST_PASSWORD)).userId,
    };
    cookieA = await ctx.signIn('a@example.com');
    time = 1_000_000;
    executed = [];
    matchmaker = new Matchmaker({
      clock: () => time,
      random: () => 0,
      isBlocked: (key) => isPairBlocked(ctx.handle.db, key),
    });
    const config = loadConfig({
      NODE_ENV: 'test',
      JOSSCHAT_DATABASE_FILE: ctx.handle.sqlite.name,
      BETTER_AUTH_SECRET: 'a'.repeat(40),
      JOSSCHAT_ALLOWED_ORIGINS: TEST_ORIGIN,
      JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
    });
    const moderation = createModerationService({
      db: ctx.handle.db,
      matchmaker,
      execute: (commands) => executed.push(...commands),
      now: () => time,
    });
    app = createApp({ config, logger: createLogger({ sink: () => undefined }), auth: ctx.auth, db: ctx.handle.db, moderation });
  });
  afterEach(() => ctx.dispose());

  const post = (path: string, body: unknown, headers: Record<string, string> = { cookie: cookieA, origin: TEST_ORIGIN }) =>
    app.request(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const blocks = () => ctx.handle.sqlite.prepare('select blocker_id, blocked_id, pair_key from block').all();
  const reports = () =>
    ctx.handle.sqlite.prepare('select reporter_id, reported_id, match_id, reason from report').all();
  /** Pairs `x` and `y` and returns the Match_ID. */
  const match = (x: string, y: string): string => {
    matchmaker.join(x, false);
    matchmaker.join(y, false);
    const current = matchmaker.currentMatch(x);
    if (current === undefined) throw new Error('not matched');
    return current.matchId;
  };

  it('requires a session and an allowed Origin', async () => {
    const matchId = match(ids.a, ids.b);
    expect((await post('/api/block', { matchId }, { origin: TEST_ORIGIN })).status).toBe(401);
    expect((await post('/api/block', { matchId }, { cookie: cookieA })).status).toBe(403);
    expect(blocks()).toEqual([]);
  });

  it('blocks the Current_Match partner, ends the match and requeues the requester', async () => {
    const matchId = match(ids.a, ids.b);
    const response = await post('/api/block', { matchId });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ended: true });
    expect(text).not.toContain(ids.b);
    expect(text).not.toContain('b@example.com');
    expect(blocks()).toEqual([{ blocker_id: ids.a, blocked_id: ids.b, pair_key: pairKey(ids.a, ids.b) }]);
    expect(executed).toContainEqual({ type: 'partner-left', testerId: ids.b, matchId });
    // Both wait in the queue but are never paired again (R6.3).
    expect(matchmaker.stateOf(ids.a).kind).toBe('searching');
    expect(matchmaker.stateOf(ids.b).kind).toBe('searching');
    // Repeating the block is idempotent.
    expect((await post('/api/block', { matchId })).status).toBe(200);
    expect(blocks()).toHaveLength(1);
  });

  it('resolves the report target from the Match_ID and ignores other body fields', async () => {
    const matchId = match(ids.a, ids.b);
    const response = await post('/api/report', { matchId, reason: 'harassment', reportedId: ids.c, testerId: ids.c });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ended: true });
    expect(reports()).toEqual([{ reporter_id: ids.a, reported_id: ids.b, match_id: matchId, reason: 'harassment' }]);
    expect(isPairBlocked(ctx.handle.db, pairKey(ids.b, ids.a))).toBe(true);
    expect(isPairBlocked(ctx.handle.db, pairKey(ids.a, ids.c))).toBe(false);
  });

  it('rejects an unknown or expired Match_ID and stores nothing', async () => {
    const unknown = await post('/api/report', { matchId: 'x'.repeat(24), reason: 'other' });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'unknown-match' });
    const matchId = match(ids.a, ids.b);
    matchmaker.stop(ids.a);
    time += 300_001;
    expect((await post('/api/block', { matchId })).status).toBe(404);
    expect(blocks()).toEqual([]);
    expect(reports()).toEqual([]);
  });

  it('keeps the Current_Match running when blocking the partner of an earlier match', async () => {
    const earlier = match(ids.a, ids.b);
    matchmaker.stop(ids.a); // b is requeued, a goes idle
    matchmaker.cancel(ids.b);
    const current = match(ids.a, ids.c);
    const response = await post('/api/block', { matchId: earlier });
    expect(await response.json()).toEqual({ ended: false });
    expect(matchmaker.currentMatch(ids.a)?.matchId).toBe(current);
    expect(executed).toEqual([]);
    expect(blocks()).toEqual([{ blocker_id: ids.a, blocked_id: ids.b, pair_key: pairKey(ids.a, ids.b) }]);
  });

  it('rejects invalid bodies', async () => {
    const matchId = match(ids.a, ids.b);
    expect((await post('/api/report', { matchId, reason: 'not-a-reason' })).status).toBe(400);
    expect((await post('/api/block', { matchId: 'short' })).status).toBe(400);
    expect((await post('/api/block', { matchId, pad: 'x'.repeat(2_000) })).status).toBe(400);
    expect(blocks()).toEqual([]);
  });

  it('limits reports to 10 per hour per tester', async () => {
    const matchId = match(ids.a, ids.b);
    for (let i = 0; i < 10; i += 1) {
      expect((await post('/api/report', { matchId, reason: 'spam-or-scam' })).status).toBe(200);
    }
    const limited = await post('/api/report', { matchId, reason: 'spam-or-scam' });
    expect(limited.status).toBe(429);
    expect(reports()).toHaveLength(10);
    // Blocks are not report-limited.
    expect((await post('/api/block', { matchId })).status).toBe(200);
  });
});
