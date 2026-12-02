/**
 * Tester account operations used by the Operator_Script (design "auth",
 * R3.3, R3.4, R3.5, R3.14). No HTTP route calls these functions.
 *
 * - `create` goes through `auth.api.createUser` (admin plugin) without request
 *   headers. That is the supported server-side path: with no session and no
 *   request the endpoint skips its permission checks, hashes the password and
 *   links the credential account in one transaction.
 * - The admin plugin's `banUser`, `unbanUser` and `revokeUserSessions`
 *   endpoints always require an admin session, even through `auth.api`, and no
 *   account holds an admin role. `disable`, `enable` and `revokeSessions`
 *   therefore make the same internal-adapter calls those endpoints make in
 *   better-auth 1.7.29 (`internalAdapter.updateUser` with the ban fields, then
 *   `internalAdapter.deleteUserSessions`), so database hooks and any session
 *   storage Better Auth manages stay consistent.
 * - A banned account cannot sign in: the admin plugin's
 *   `databaseHooks.session.create.before` rejects session creation for a user
 *   whose `banned` flag is set and whose `banExpires` is null or in the future.
 *
 * Error messages are fixed strings. They never contain a password, and they
 * never echo the email, so callers can print them as they are.
 */
import type { AppDatabase } from '../../infrastructure/database/client';
import { account, user } from '../../infrastructure/database/schema';
import type { Auth } from './auth';
import { TESTER_ROLE } from './auth';

/**
 * Role stored for Administrators. Only `createAdmin` (Operator_Script) writes
 * it. It must never be added to Better Auth's `adminRoles` or `roles`.
 */
export const ADMIN_ROLE = 'admin';

/** R3.4: the Operator_Script rejects shorter passwords. */
export const MIN_TESTER_PASSWORD_LENGTH = 12;
/** Better Auth's default `maxPasswordLength`; checked up front for a clear message. */
export const MAX_TESTER_PASSWORD_LENGTH = 128;
/** Display name stored for every Tester. Not derived from the email so nothing personal leaks into it. */
export const TESTER_DISPLAY_NAME = 'Tester';
/** Ban reason stored when the Operator disables an account. */
export const DISABLED_BAN_REASON = 'Disabled by operator';

export type TesterAccountErrorCode =
  | 'invalid-email'
  | 'password-too-short'
  | 'password-too-long'
  | 'password-invalid-characters'
  | 'already-exists'
  | 'not-found'
  | 'create-failed';

const ERROR_MESSAGES: Readonly<Record<TesterAccountErrorCode, string>> = {
  'invalid-email': 'The email address is not valid.',
  'password-too-short': `The password must be at least ${MIN_TESTER_PASSWORD_LENGTH} characters.`,
  'password-too-long': `The password must be at most ${MAX_TESTER_PASSWORD_LENGTH} characters.`,
  'password-invalid-characters': 'The password must not contain line breaks or other control characters.',
  'already-exists': 'An account with this email already exists.',
  'not-found': 'No account with this email exists.',
  'create-failed': 'The account could not be created.',
};

export class TesterAccountError extends Error {
  readonly code: TesterAccountErrorCode;
  constructor(code: TesterAccountErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'TesterAccountError';
    this.code = code;
  }
}

// Coarse shape check only; Better Auth applies its own stricter email validation.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Trims and lowercases an email, or throws `invalid-email`. */
export function normalizeTesterEmail(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) throw new TesterAccountError('invalid-email');
  return email;
}

/**
 * Throws unless the password is acceptable for a Tester account (R3.4).
 * Length counts Unicode code points, so a 12-character passphrase with emoji is not rejected.
 */
export function assertValidTesterPassword(password: string): void {
  if (CONTROL_CHARACTERS.test(password)) throw new TesterAccountError('password-invalid-characters');
  const length = [...password].length;
  if (length < MIN_TESTER_PASSWORD_LENGTH) throw new TesterAccountError('password-too-short');
  if (length > MAX_TESTER_PASSWORD_LENGTH) throw new TesterAccountError('password-too-long');
}

export interface TesterSummary {
  readonly userId: string;
  readonly email: string;
  readonly role: string;
  readonly banned: boolean;
}

export interface SessionRevocation {
  readonly userId: string;
  readonly revokedSessions: number;
}

export interface TesterAccounts {
  create(email: string, password: string): Promise<TesterSummary>;
  /**
   * Creates an Administrator (role "admin"). Bypasses `auth.api.createUser`,
   * which rejects roles missing from the plugin's `roles` map. Hashes with
   * Better Auth's hasher and writes user + credential account rows in one
   * synchronous database transaction.
   */
  createAdmin(email: string, password: string): Promise<TesterSummary>;
  /** Bans the account, then deletes every Session of it (R3.5). */
  disable(email: string): Promise<SessionRevocation>;
  /** Clears the ban. Sessions deleted by `disable` stay deleted. */
  enable(email: string): Promise<TesterSummary>;
  /** Deletes every Session of the account without disabling it. */
  revokeSessions(email: string): Promise<SessionRevocation>;
}

interface StoredUser {
  readonly id: string;
  readonly email: string;
  readonly role?: unknown;
  readonly banned?: unknown;
}

function summarize(user: StoredUser): TesterSummary {
  return {
    userId: user.id,
    email: user.email,
    role: typeof user.role === 'string' ? user.role : TESTER_ROLE,
    banned: user.banned === true,
  };
}

export function createTesterAccounts(auth: Auth, db: AppDatabase): TesterAccounts {
  const context = () => auth.$context;

  async function findUser(rawEmail: string): Promise<StoredUser> {
    const email = normalizeTesterEmail(rawEmail);
    const found = await (await context()).internalAdapter.findUserByEmail(email);
    if (found === null) throw new TesterAccountError('not-found');
    return found.user as StoredUser;
  }

  async function deleteAllSessions(userId: string): Promise<number> {
    const { internalAdapter } = await context();
    const active = await internalAdapter.listSessions(userId);
    await internalAdapter.deleteUserSessions(userId);
    return active.length;
  }

  return {
    async create(rawEmail, password) {
      const email = normalizeTesterEmail(rawEmail);
      assertValidTesterPassword(password);
      const { internalAdapter } = await context();
      if ((await internalAdapter.findUserByEmail(email)) !== null) throw new TesterAccountError('already-exists');
      let created: StoredUser;
      try {
        const result = await auth.api.createUser({
          body: { email, password, name: TESTER_DISPLAY_NAME, role: TESTER_ROLE },
        });
        created = result.user as StoredUser;
      } catch {
        // Better Auth's error could describe the input; report a fixed message instead.
        throw new TesterAccountError('create-failed');
      }
      return summarize(created);
    },

    async createAdmin(rawEmail, password) {
      const email = normalizeTesterEmail(rawEmail);
      assertValidTesterPassword(password);
      const ctx = await context();
      if ((await ctx.internalAdapter.findUserByEmail(email)) !== null) throw new TesterAccountError('already-exists');
      let userId: string;
      try {
        const passwordHash = await ctx.password.hash(password);
        userId = ctx.generateId({ model: 'user' }) || '';
        const accountId = ctx.generateId({ model: 'account' }) || '';
        if (userId === '' || accountId === '') throw new Error('id generation failed');
        const id = userId;
        db.transaction((tx) => {
          tx.insert(user).values({ id, email, name: TESTER_DISPLAY_NAME, role: ADMIN_ROLE }).run();
          tx.insert(account)
            .values({ id: accountId, providerId: 'credential', accountId: id, userId: id, password: passwordHash })
            .run();
        });
      } catch {
        // Fixed message; a unique-email race also lands here.
        throw new TesterAccountError('create-failed');
      }
      return { userId, email, role: ADMIN_ROLE, banned: false };
    },

    async disable(rawEmail) {
      const user = await findUser(rawEmail);
      const { internalAdapter } = await context();
      // Ban first so no new Session can be created between the two steps.
      await internalAdapter.updateUser(user.id, {
        banned: true,
        banReason: DISABLED_BAN_REASON,
        banExpires: null,
        updatedAt: new Date(),
      });
      return { userId: user.id, revokedSessions: await deleteAllSessions(user.id) };
    },

    async enable(rawEmail) {
      const user = await findUser(rawEmail);
      const { internalAdapter } = await context();
      const updated = await internalAdapter.updateUser(user.id, {
        banned: false,
        banReason: null,
        banExpires: null,
        updatedAt: new Date(),
      });
      return summarize((updated as StoredUser | null) ?? { ...user, banned: false });
    },

    async revokeSessions(rawEmail) {
      const user = await findUser(rawEmail);
      return { userId: user.id, revokedSessions: await deleteAllSessions(user.id) };
    },
  };
}
