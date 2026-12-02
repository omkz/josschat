/**
 * Test-only setup for the users module: a temporary migrated SQLite database,
 * a real Better Auth instance, the app from `createApp`, and Tester accounts
 * created through the Operator_Script helper. Imported only by `*.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../app';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createLogger } from '../../infrastructure/logger';
import { createAuth, type Auth } from '../auth/auth';
import { createTesterAccounts, type TesterAccounts } from '../auth/testerAccounts';

export const TEST_ORIGIN = 'http://localhost:5173';
export const TEST_PASSWORD = 'correct-horse-battery';

export interface UsersTestContext {
  readonly handle: DatabaseHandle;
  readonly auth: Auth;
  readonly testers: TesterAccounts;
  readonly app: ReturnType<typeof createApp>;
  /** Signs in through the HTTP route and returns the Cookie header for later requests. */
  signIn(email: string): Promise<string>;
  dispose(): void;
}

export function createUsersTestContext(): UsersTestContext {
  const dir = mkdtempSync(join(tmpdir(), 'josschat-users-'));
  const handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
  runMigrations(handle.db);
  const config = loadConfig({
    NODE_ENV: 'test',
    JOSSCHAT_DATABASE_FILE: join(dir, 'test.db'),
    BETTER_AUTH_SECRET: 'a'.repeat(40),
    JOSSCHAT_ALLOWED_ORIGINS: TEST_ORIGIN,
    JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
  });
  const logger = createLogger({ sink: () => undefined });
  const auth = createAuth({ db: handle.db, config, logger });
  const app = createApp({ config, logger, db: handle.db, auth });

  return {
    handle,
    auth,
    testers: createTesterAccounts(auth, handle.db),
    app,
    async signIn(email) {
      const response = await app.request('/api/auth/sign-in/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: TEST_ORIGIN },
        body: JSON.stringify({ email, password: TEST_PASSWORD }),
      });
      if (response.status !== 200) throw new Error(`sign-in failed with ${response.status}`);
      const cookies = response.headers.getSetCookie().map((line) => line.split(';')[0]);
      if (cookies.length === 0) throw new Error('sign-in returned no cookie');
      return cookies.join('; ');
    },
    dispose() {
      handle.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
