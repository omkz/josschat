/**
 * Tester-account fixture for the M2 e2e project (Requirements 17.7, 3.3).
 *
 * Creates two Tester accounts through the real Operator_Script
 * (`apps/api/scripts/testers.ts create <email>`) against the e2e database.
 * Each password is random per run and goes to the script on standard input,
 * never on the command line, and is never printed: script output is
 * captured and only shown (without the password, which the script never
 * echoes) when the command fails. After the test the accounts are disabled,
 * which also revokes their sessions; the whole database is deleted with the
 * temp directory when the API webServer stops.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test as base } from '@playwright/test';
import { API_DIR, TSX_BIN, apiEnvironment } from './environment';

export interface TesterCredentials {
  readonly email: string;
  readonly password: string;
}

function runOperator(args: readonly string[], stdin = ''): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX_BIN, ['scripts/testers.ts', ...args], {
      cwd: API_DIR,
      env: { ...process.env, ...apiEnvironment() },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Operator_Script "${args[0]}" exited with ${code}:\n${output}`));
    });
    child.stdin.end(stdin);
  });
}

function randomTester(index: number): TesterCredentials {
  const id = randomBytes(6).toString('hex');
  return { email: `e2e-${index}-${id}@example.test`, password: randomBytes(24).toString('base64url') };
}

export const test = base.extend<{ testers: readonly [TesterCredentials, TesterCredentials] }>({
  testers: async ({}, use) => {
    const testers = [randomTester(1), randomTester(2)] as const;
    for (const tester of testers) await runOperator(['create', tester.email], tester.password);
    await use(testers);
    for (const tester of testers) await runOperator(['disable', tester.email]);
  },
});

export { expect } from '@playwright/test';
