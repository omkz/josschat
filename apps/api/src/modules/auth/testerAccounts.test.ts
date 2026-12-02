/**
 * Tester account operations against a real Better Auth instance and a
 * temporary migrated SQLite database (R3.3, R3.4, R3.5, R3.14).
 * Script-level integration tests follow in task 4.4.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createLogger } from '../../infrastructure/logger';
import { createAuth, TESTER_ROLE, type Auth } from './auth';
import {
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  OperatorCancelledError,
  runOperatorCommand,
  usage,
  type OperatorIo,
} from './operatorCli';
import {
  assertValidTesterPassword,
  createTesterAccounts,
  normalizeTesterEmail,
  TesterAccountError,
  type TesterAccounts,
} from './testerAccounts';

const ORIGIN = 'http://localhost:5173';
const EMAIL = 'tester@example.com';
const PASSWORD = 'correct-horse-battery';

function expectCode(promise: Promise<unknown>, code: TesterAccountError['code']) {
  return expect(promise).rejects.toMatchObject({ name: 'TesterAccountError', code });
}

describe('password and email validation', () => {
  it('rejects passwords shorter than 12 characters and accepts 12', () => {
    expect(() => assertValidTesterPassword('a'.repeat(11))).toThrow(TesterAccountError);
    expect(() => assertValidTesterPassword('a'.repeat(12))).not.toThrow();
  });

  it('counts code points, rejects over 128 and control characters', () => {
    expect(() => assertValidTesterPassword('🔥'.repeat(12))).not.toThrow();
    expect(() => assertValidTesterPassword('a'.repeat(129))).toThrow(TesterAccountError);
    expect(() => assertValidTesterPassword(`${'a'.repeat(12)}\n`)).toThrow(TesterAccountError);
  });

  it('never includes the password in the error message', () => {
    const secret = 'short-pw';
    try {
      assertValidTesterPassword(secret);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it('normalizes emails and rejects malformed ones', () => {
    expect(normalizeTesterEmail('  Tester@Example.COM ')).toBe(EMAIL);
    expect(() => normalizeTesterEmail('not-an-email')).toThrow(TesterAccountError);
    expect(() => normalizeTesterEmail('')).toThrow(TesterAccountError);
  });
});

describe('tester accounts (temporary database)', () => {
  let dir: string;
  let handle: DatabaseHandle;
  let auth: Auth;
  let testers: TesterAccounts;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-testers-'));
    handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
    runMigrations(handle.db);
    const config = loadConfig({
      NODE_ENV: 'test',
      JOSSCHAT_DATABASE_FILE: join(dir, 'test.db'),
      BETTER_AUTH_SECRET: 'a'.repeat(40),
      JOSSCHAT_ALLOWED_ORIGINS: ORIGIN,
      JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
    });
    auth = createAuth({ db: handle.db, config, logger: createLogger({ sink: () => undefined }) });
    testers = createTesterAccounts(auth, handle.db);
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const count = (sql: string, ...params: unknown[]) =>
    (handle.sqlite.prepare(sql).get(...params) as { n: number }).n;
  const sessionCount = (userId: string) => count('select count(*) as n from session where user_id = ?', userId);
  const signIn = (password = PASSWORD) => auth.api.signInEmail({ body: { email: EMAIL, password } });

  it('creates a tester with role "user" who can sign in', async () => {
    const tester = await testers.create(' Tester@Example.com ', PASSWORD);
    expect(tester).toMatchObject({ email: EMAIL, role: TESTER_ROLE, banned: false });
    expect(handle.sqlite.prepare('select role from user where id = ?').get(tester.userId)).toEqual({
      role: TESTER_ROLE,
    });
    // The stored credential is a hash, not the password.
    const stored = handle.sqlite.prepare('select password from account where user_id = ?').get(tester.userId) as {
      password: string;
    };
    expect(stored.password).not.toContain(PASSWORD);
    await expect(signIn()).resolves.toMatchObject({ user: { id: tester.userId } });
  });

  it('createAdmin stores role "admin" with a Better Auth hash and the admin can sign in', async () => {
    const admin = await testers.createAdmin(' Tester@Example.com ', PASSWORD);
    expect(admin).toMatchObject({ email: EMAIL, role: 'admin', banned: false });
    expect(handle.sqlite.prepare('select role from user where id = ?').get(admin.userId)).toEqual({ role: 'admin' });
    expect(count('select count(*) as n from account where user_id = ?', admin.userId)).toBe(1);
    await expect(signIn()).resolves.toMatchObject({ user: { id: admin.userId } });
    await expectCode(testers.createAdmin(EMAIL, `${PASSWORD}-2`), 'already-exists');
    await expectCode(testers.createAdmin('x@example.com', 'a'.repeat(11)), 'password-too-short');
    expect(count('select count(*) as n from user')).toBe(1);
  });
  it('createAdmin leaves no user row when the account insert fails', async () => {
    handle.sqlite.exec('create trigger fail_account before insert on account begin select raise(abort, \'boom\'); end');
    await expectCode(testers.createAdmin(EMAIL, PASSWORD), 'create-failed');
    expect(count('select count(*) as n from user')).toBe(0);
    expect(count('select count(*) as n from account')).toBe(0);
  });

  it.each([
    ['malformed email', 'not-an-email', PASSWORD, 'invalid-email'],
    ['empty email', '', PASSWORD, 'invalid-email'],
    ['11-character password', EMAIL, 'a'.repeat(11), 'password-too-short'],
    ['129-character password', EMAIL, 'a'.repeat(129), 'password-too-long'],
    ['control character', EMAIL, `${'a'.repeat(12)}\n`, 'password-invalid-characters'],
    ['valid input', EMAIL, PASSWORD, null],
    ['12 emoji', EMAIL, '🔥'.repeat(12), null],
  ] as const)('create and createAdmin agree on %s', async (_name, email, password, code) => {
    const settle = (p: Promise<{ role: string }>) =>
      p.then(
        (summary) => ({ code: null, role: summary.role }),
        (error: TesterAccountError) => ({ code: error.code, role: null }),
      );
    const viaCreate = await settle(testers.create(email, password));
    if (code === null) {
      // Same email again would be a duplicate, so remove the first account.
      handle.sqlite.exec('delete from account; delete from user;');
    }
    const viaAdmin = await settle(testers.createAdmin(email, password));
    expect(viaCreate.code).toBe(code);
    expect(viaAdmin.code).toBe(code);
    if (code === null) {
      expect(viaCreate.role).toBe(TESTER_ROLE);
      expect(viaAdmin.role).toBe('admin');
    }
  });

  it('disable, enable and revoke-sessions work on an admin account', async () => {
    const { userId } = await testers.createAdmin(EMAIL, PASSWORD);
    await signIn();
    await expect(testers.revokeSessions(EMAIL)).resolves.toEqual({ userId, revokedSessions: 1 });
    await signIn();
    await expect(testers.disable(EMAIL)).resolves.toEqual({ userId, revokedSessions: 1 });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 403 });
    await expect(testers.enable(EMAIL)).resolves.toMatchObject({ userId, banned: false, role: 'admin' });
    await expect(signIn()).resolves.toMatchObject({ user: { id: userId } });
  });

  it('rejects a short password and creates no account', async () => {
    await expectCode(testers.create(EMAIL, 'a'.repeat(11)), 'password-too-short');
    expect(count('select count(*) as n from user')).toBe(0);
  });

  it('rejects a duplicate email', async () => {
    await testers.create(EMAIL, PASSWORD);
    await expectCode(testers.create('TESTER@example.com', `${PASSWORD}-2`), 'already-exists');
    expect(count('select count(*) as n from user')).toBe(1);
  });

  it('disable bans the account, deletes every session and blocks sign-in', async () => {
    const { userId } = await testers.create(EMAIL, PASSWORD);
    await signIn();
    await signIn();
    expect(sessionCount(userId)).toBe(2);

    await expect(testers.disable(EMAIL)).resolves.toEqual({ userId, revokedSessions: 2 });
    expect(sessionCount(userId)).toBe(0);
    expect(handle.sqlite.prepare('select banned, ban_expires as e from user where id = ?').get(userId)).toEqual({
      banned: 1,
      e: null,
    });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 403 });
    expect(sessionCount(userId)).toBe(0);
  });

  it('enable lets a disabled tester sign in again', async () => {
    const { userId } = await testers.create(EMAIL, PASSWORD);
    await testers.disable(EMAIL);
    await expect(testers.enable(EMAIL)).resolves.toMatchObject({ userId, banned: false });
    await expect(signIn()).resolves.toMatchObject({ user: { id: userId } });
  });

  it('revoke-sessions deletes sessions without disabling the account', async () => {
    const { userId } = await testers.create(EMAIL, PASSWORD);
    await signIn();
    await expect(testers.revokeSessions(EMAIL)).resolves.toEqual({ userId, revokedSessions: 1 });
    expect(sessionCount(userId)).toBe(0);
    await expect(signIn()).resolves.toMatchObject({ user: { id: userId } });
  });

  it('reports unknown accounts as not found', async () => {
    await expectCode(testers.disable(EMAIL), 'not-found');
    await expectCode(testers.enable(EMAIL), 'not-found');
    await expectCode(testers.revokeSessions(EMAIL), 'not-found');
  });

  describe('runOperatorCommand', () => {
    function recordingIo(password: string | Error = PASSWORD) {
      const out: string[] = [];
      const err: string[] = [];
      const io: OperatorIo = {
        readPassword: () => (password instanceof Error ? Promise.reject(password) : Promise.resolve(password)),
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      };
      return { io, out, err, all: () => [...out, ...err].join('\n') };
    }
    const run = (argv: string[], io: OperatorIo) => runOperatorCommand(argv, { testers, db: handle.db }, io);

    it.each([[[]], [['unknown', EMAIL]], [['create']], [['disable', EMAIL, 'extra']], [['__proto__', EMAIL]]])(
      'prints usage and exits 2 for %j',
      async (argv) => {
        const rec = recordingIo();
        expect(await run(argv, rec.io)).toBe(EXIT_USAGE);
        expect(rec.err).toEqual([usage()]);
      },
    );

    it('creates, disables, enables and revokes without printing the password', async () => {
      const rec = recordingIo();
      expect(await run(['create', EMAIL], rec.io)).toBe(EXIT_OK);
      expect(await run(['revoke-sessions', EMAIL], rec.io)).toBe(EXIT_OK);
      expect(await run(['disable', EMAIL], rec.io)).toBe(EXIT_OK);
      expect(await run(['enable', EMAIL], rec.io)).toBe(EXIT_OK);
      expect(rec.err).toEqual([]);
      expect(rec.out[0]).toContain(`role "${TESTER_ROLE}"`);
      expect(rec.all()).not.toContain(PASSWORD);
    });

    it('exits 1 with a fixed message for a short password', async () => {
      const short = 'only-11-chr';
      const rec = recordingIo(short);
      expect(await run(['create', EMAIL], rec.io)).toBe(EXIT_FAILURE);
      expect(rec.err).toEqual(['Error: The password must be at least 12 characters.']);
      expect(rec.all()).not.toContain(short);
    });

    it('create-admin creates an admin and prints no password', async () => {
      const rec = recordingIo(PASSWORD);
      expect(await run(['create-admin', EMAIL], rec.io)).toBe(EXIT_OK);
      expect(rec.out.join('\n')).toContain('with role "admin"');
      expect(rec.all()).not.toContain(PASSWORD);
    });
    it('create-admin on an existing email exits 1, leaves the account unchanged and prints no password', async () => {
      await testers.createAdmin(EMAIL, PASSWORD);
      const snapshot = () => ({
        users: handle.sqlite.prepare('select * from user').all(),
        accounts: handle.sqlite.prepare('select * from account').all(),
      });
      const before = snapshot();
      const newPassword = 'another-long-password';
      const rec = recordingIo(newPassword);
      expect(await run(['create-admin', EMAIL], rec.io)).toBe(EXIT_FAILURE);
      expect(rec.out).toEqual([]);
      expect(rec.err).toEqual(['Error: An account with this email already exists.']);
      expect(rec.all()).not.toContain(newPassword);
      expect(rec.all()).not.toContain(PASSWORD);
      expect(snapshot()).toEqual(before);
    });

    it('exits 130 when the prompt is cancelled', async () => {
      const rec = recordingIo(new OperatorCancelledError());
      expect(await run(['create', EMAIL], rec.io)).toBe(EXIT_CANCELLED);
      expect(count('select count(*) as n from user')).toBe(0);
    });
  });
});
