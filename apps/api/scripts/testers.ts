/**
 * Operator_Script entry point (R3.3, R3.4, R3.5, R3.14, R12.8):
 *
 *   pnpm --filter @josschat/api testers <command> [arguments]
 *
 * Commands (tester accounts, sessions, `list-reports [--limit <n>]`,
 * `remove-block <emailA> <emailB>`) and their output live in `src/modules/auth/operatorCli.ts`. This
 * file owns the process concerns: it validates the command before reading any
 * configuration, loads the same configuration as the API server, refuses to
 * run while migrations are pending, and reads the password from a hidden
 * prompt (TTY) or from standard input (pipe). It never prints the password,
 * the auth secret or any other configuration value.
 *
 * Exit codes: 0 success, 1 failure, 2 usage error, 130 prompt cancelled.
 */
import { existsSync } from 'node:fs';
import { ConfigError, loadConfig, type ApiConfig } from '../src/infrastructure/config';
import { type DatabaseHandle } from '../src/infrastructure/database/client';
import { MIGRATIONS_FOLDER } from '../src/infrastructure/database/migrate';
import { checkDatabaseForStartup } from '../src/infrastructure/database/startupCheck';
import { acquireShared, LockRefusedError, type LockHandle } from '../src/infrastructure/lockFile';
import { lockDepsFromEnv } from '../src/infrastructure/lockEnv';
import { createLogger } from '../src/infrastructure/logger';
import { createAuth } from '../src/modules/auth/auth';
import {
  EXIT_FAILURE,
  EXIT_USAGE,
  OperatorCancelledError,
  OperatorInputError,
  resolveCommand,
  runOperatorCommand,
  usage,
  type OperatorIo,
} from '../src/modules/auth/operatorCli';
import { createTesterAccounts } from '../src/modules/auth/testerAccounts';

const PROGRAM = 'pnpm --filter @josschat/api testers';

/** Reads one line from a TTY without echoing it. Backspace edits; Ctrl-C cancels. */
function promptHidden(label: string): Promise<string> {
  const { stdin, stderr } = process;
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (result: { ok: true } | { ok: false; error: Error }): void => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write('\n');
      if (result.ok) resolve(value);
      else reject(result.error);
    };
    const onData = (chunk: Buffer): void => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n' || char === '\u0004') return finish({ ok: true });
        if (char === '\u0003') return finish({ ok: false, error: new OperatorCancelledError() });
        if (char === '\u007f' || char === '\b') value = [...value].slice(0, -1).join('');
        else value += char;
      }
    };
    stderr.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  // One trailing line break (from `echo` or a file) is not part of the password.
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    const password = await readStdin();
    if (password === '') throw new OperatorInputError('No password on standard input.');
    return password;
  }
  const password = await promptHidden('Password: ');
  const confirmation = await promptHidden('Repeat password: ');
  if (password !== confirmation) throw new OperatorInputError('The passwords do not match.');
  return password;
}

const io: OperatorIo = {
  readPassword,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

function loadConfigOrNull(): ApiConfig | null {
  try {
    return loadConfig(process.env);
  } catch (error) {
    // ConfigError names variables and problems only, never values.
    io.err(error instanceof ConfigError ? error.message : 'Invalid API configuration.');
    return null;
  }
}

/** Opens the database only when it exists and every migration is applied (R2.3, R2.4). */
function openMigratedDatabase(file: string): DatabaseHandle | null {
  const result = checkDatabaseForStartup(file, MIGRATIONS_FOLDER);
  if (result.ok) return result.handle;
  io.err(result.message);
  return null;
}
async function main(argv: readonly string[]): Promise<number> {
  if (resolveCommand(argv) === null) {
    io.err(usage(PROGRAM));
    return EXIT_USAGE;
  }
  const config = loadConfigOrNull();
  if (config === null) return EXIT_FAILURE;
  // Shared Database_Lock, taken only for an existing file so that a missing
  // file is reported by the startup check without creating lock directories.
  let lock: LockHandle | undefined;
  if (existsSync(config.databaseFile)) {
    try {
      lock = acquireShared(config.databaseFile, 'operator', lockDepsFromEnv(process.env));
    } catch (error) {
      io.err(error instanceof LockRefusedError ? error.message : 'Cannot acquire the database lock.');
      return EXIT_FAILURE;
    }
  }
  const database = openMigratedDatabase(config.databaseFile);
  if (database === null) {
    lock?.release();
    return EXIT_FAILURE;
  }
  try {
    // Better Auth warnings go to stderr as fixed `auth.library-log` events.
    const logger = createLogger({ sink: (_level, line) => process.stderr.write(`${line}\n`) });
    const auth = createAuth({ db: database.db, config, logger });
    return await runOperatorCommand(argv, { testers: createTesterAccounts(auth, database.db), db: database.db }, io);
  } catch (error) {
    io.err(`Error: unexpected failure (${error instanceof Error ? error.name : 'unknown'}).`);
    return EXIT_FAILURE;
  } finally {
    database.close();
    lock?.release();
  }
}

process.exitCode = await main(process.argv.slice(2));
