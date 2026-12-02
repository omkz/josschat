import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createUsersTestContext, type UsersTestContext } from '../../modules/users/testSupport';
import { attestation, block, report, session, user, verification } from './schema';
import { pruneExpired, SESSION_RETENTION_MS } from './tools';

const NOW = new Date('2025-06-15T12:00:00.000Z');
const DAY = SESSION_RETENTION_MS;

let ctx: UsersTestContext;
let userId: string;
let otherId: string;

beforeAll(async () => {
  ctx = createUsersTestContext();
  userId = (await ctx.testers.create('prune-a@example.com', 'correct-horse-battery')).userId;
  otherId = (await ctx.testers.create('prune-b@example.com', 'correct-horse-battery')).userId;
});

afterAll(() => ctx.dispose());

beforeEach(() => {
  const { db, sqlite } = ctx.handle;
  sqlite.exec('DROP TRIGGER IF EXISTS fail_verification_delete');
  db.delete(session).run();
  db.delete(verification).run();
  db.delete(report).run();
  db.delete(block).run();
});

function addSession(id: string, expiresAt: Date): void {
  ctx.handle.db
    .insert(session)
    .values({ id, token: `token-${id}`, expiresAt, updatedAt: NOW, userId })
    .run();
}

function addVerification(id: string, expiresAt: Date): void {
  ctx.handle.db
    .insert(verification)
    .values({ id, identifier: `ident-${id}`, value: 'v', expiresAt })
    .run();
}

const sessionIds = () => ctx.handle.db.select({ id: session.id }).from(session).all().map((r) => r.id).sort();
const verificationIds = () =>
  ctx.handle.db.select({ id: verification.id }).from(verification).all().map((r) => r.id).sort();

describe('pruneExpired', () => {
  it('keeps a Session expired exactly 7 days ago, deletes 7 days + 1 ms, keeps unexpired', () => {
    addSession('exact', new Date(NOW.getTime() - DAY));
    addSession('older', new Date(NOW.getTime() - DAY - 1));
    addSession('live', new Date(NOW.getTime() + 1000));

    const result = pruneExpired(ctx.handle.db, NOW);

    expect(result.sessions).toBe(1);
    expect(sessionIds()).toEqual(['exact', 'live']);
  });

  it('keeps a Verification expiring at now and deletes now - 1 ms', () => {
    addVerification('at-now', NOW);
    addVerification('past', new Date(NOW.getTime() - 1));
    addVerification('future', new Date(NOW.getTime() + 1));

    const result = pruneExpired(ctx.handle.db, NOW);

    expect(result.verifications).toBe(1);
    expect(verificationIds()).toEqual(['at-now', 'future']);
  });

  it('leaves Reports, Blocks and attestations untouched', () => {
    const { db } = ctx.handle;
    const old = new Date(NOW.getTime() - 400 * DAY);
    db.insert(report).values({ id: 'r1', reporterId: userId, reportedId: otherId, matchId: 'm', reason: 'other', createdAt: old }).run();
    db.insert(block).values({ id: 'b1', blockerId: userId, blockedId: otherId, pairKey: 'a:b', createdAt: old }).run();
    db.insert(attestation).values({ id: 'a1', userId, termsVersion: 1, attestedAt: old }).run();
    addSession('old', old);

    expect(pruneExpired(ctx.handle.db, NOW)).toEqual({ sessions: 1, verifications: 0 });

    expect(db.select().from(report).all()).toHaveLength(1);
    expect(db.select().from(block).all()).toHaveLength(1);
    expect(db.select().from(attestation).where(eq(attestation.userId, userId)).all()).toHaveLength(1);
    expect(db.select().from(user).all().length).toBeGreaterThanOrEqual(2);
  });

  it('rolls back the Session delete when the Verification delete fails', () => {
    addSession('old', new Date(NOW.getTime() - DAY - 1));
    addVerification('past', new Date(NOW.getTime() - 1));
    ctx.handle.sqlite.exec(
      `CREATE TRIGGER fail_verification_delete BEFORE DELETE ON verification
       BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
    );

    expect(() => pruneExpired(ctx.handle.db, NOW)).toThrow();

    expect(sessionIds()).toEqual(['old']);
    expect(verificationIds()).toEqual(['past']);
  });
});
