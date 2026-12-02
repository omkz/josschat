/**
 * Command table and dispatch of the Operator_Script (`pnpm --filter
 * @josschat/api testers ...`, R3.3, R3.5, R3.14, R12.8): Tester accounts,
 * Sessions, Report listing and Block removal.
 *
 * Terminal I/O is injected, so this module has no `process` access and the
 * commands can be tested without a TTY. The entry point
 * (`apps/api/scripts/testers.ts`) owns the environment, the database and the
 * hidden password prompt.
 *
 * To add a command, add an entry to `COMMANDS`; usage text and dispatch
 * follow from it. Output never contains a password.
 */
import type { AppDatabase } from '../../infrastructure/database/client';
import {
  DEFAULT_REPORT_LIST_LIMIT,
  findUserIdByEmail,
  listReports,
  MAX_REPORT_LIST_LIMIT,
  removeBlock,
} from '../moderation/repository';
import { normalizeTesterEmail, TesterAccountError, type TesterAccounts } from './testerAccounts';

export interface OperatorIo {
  /** Reads the new password: hidden prompt on a TTY, otherwise standard input. */
  readPassword(): Promise<string>;
  out(line: string): void;
  err(line: string): void;
}

export interface OperatorServices {
  readonly testers: TesterAccounts;
  /** Migrated application database, for the moderation commands. */
  readonly db: AppDatabase;
}

/** Input problems raised by the I/O layer (e.g. empty stdin, mismatched confirmation). */
export class OperatorInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorInputError';
  }
}

/** A command failed for a known reason (e.g. no Block for the pair); the message is fixed text. */
export class OperatorCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorCommandError';
  }
}

/** Raised by the I/O layer when the Operator cancels a prompt (Ctrl-C). */
export class OperatorCancelledError extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'OperatorCancelledError';
  }
}

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
/** Conventional exit code for SIGINT (128 + 2). */
export const EXIT_CANCELLED = 130;

interface Command {
  /** Positional argument names, shown in usage. */
  readonly args: readonly string[];
  /** Optional `--name <value>` options, shown in usage. */
  readonly options?: readonly string[];
  readonly summary: string;
  run(
    args: readonly string[],
    services: OperatorServices,
    io: OperatorIo,
    options: Readonly<Record<string, string>>,
  ): Promise<void>;
}

/** Parses `--limit`: an integer from 1 to MAX_REPORT_LIST_LIMIT, default DEFAULT_REPORT_LIST_LIMIT. */
export function parseReportLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_REPORT_LIST_LIMIT;
  const limit = /^[0-9]{1,4}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REPORT_LIST_LIMIT) {
    throw new OperatorInputError(`--limit must be an integer from 1 to ${MAX_REPORT_LIST_LIMIT}.`);
  }
  return limit;
}

/** Tab-separated Report listing: header, then one line per Report (newest first). */
export const REPORT_LIST_HEADER = ['timestamp', 'reporter', 'reported', 'match_id', 'reason'].join('\t');

function sessionsLine(count: number): string {
  return `${count} session(s) revoked.`;
}

const COMMANDS: Readonly<Record<string, Command>> = {
  create: {
    args: ['email'],
    summary: 'Create a Tester account (role "user"). The password is read from a hidden prompt or stdin.',
    async run([email = ''], { testers }, io) {
      const password = await io.readPassword();
      const tester = await testers.create(email, password);
      io.out(`Created tester ${tester.userId} (${tester.email}) with role "${tester.role}".`);
    },
  },
  'create-admin': {
    args: ['email'],
    summary: 'Create an Administrator account (role "admin"). The password is read from a hidden prompt or stdin.',
    async run([email = ''], { testers }, io) {
      const password = await io.readPassword();
      const admin = await testers.createAdmin(email, password);
      io.out(`Created administrator ${admin.userId} (${admin.email}) with role "${admin.role}".`);
    },
  },
  disable: {
    args: ['email'],
    summary: 'Disable (ban) a Tester account and revoke all of its sessions.',
    async run([email = ''], { testers }, io) {
      const result = await testers.disable(email);
      io.out(`Disabled tester ${result.userId}. ${sessionsLine(result.revokedSessions)}`);
    },
  },
  enable: {
    args: ['email'],
    summary: 'Re-enable a disabled Tester account.',
    async run([email = ''], { testers }, io) {
      const tester = await testers.enable(email);
      io.out(`Enabled tester ${tester.userId}.`);
    },
  },
  'revoke-sessions': {
    args: ['email'],
    summary: 'Revoke all sessions of a Tester account without disabling it.',
    async run([email = ''], { testers }, io) {
      const result = await testers.revokeSessions(email);
      io.out(`Tester ${result.userId}: ${sessionsLine(result.revokedSessions)}`);
    },
  },
  'list-reports': {
    args: [],
    options: ['limit'],
    summary: `List Reports, newest first (default ${DEFAULT_REPORT_LIST_LIMIT}, max ${MAX_REPORT_LIST_LIMIT}): timestamp, reporter, reported, match ID, reason. Metadata only; operator-only output.`,
    async run(_args, { db }, io, options) {
      const reports = listReports(db, parseReportLimit(options['limit']));
      if (reports.length === 0) {
        io.out('No reports.');
        return;
      }
      io.out(REPORT_LIST_HEADER);
      for (const row of reports) {
        io.out([row.createdAt.toISOString(), row.reporterEmail, row.reportedEmail, row.matchId, row.reason].join('\t'));
      }
    },
  },
  'remove-block': {
    args: ['emailA', 'emailB'],
    summary: 'Remove the Block between two Tester accounts, whichever of them blocked the other.',
    async run([rawA = '', rawB = ''], { db }, io) {
      const emailA = normalizeTesterEmail(rawA);
      const emailB = normalizeTesterEmail(rawB);
      if (emailA === emailB) throw new OperatorInputError('The two email addresses must be different.');
      const idA = findUserIdByEmail(db, emailA);
      const idB = findUserIdByEmail(db, emailB);
      if (idA === null || idB === null) throw new TesterAccountError('not-found');
      if (!removeBlock(db, idA, idB)) throw new OperatorCommandError('No Block exists between these accounts.');
      io.out('Block removed.');
    },
  },
};

export const COMMAND_NAMES: readonly string[] = Object.keys(COMMANDS);

export function usage(program = 'testers'): string {
  const lines = [`Usage: ${program} <command> [arguments]`, '', 'Commands:'];
  for (const [name, command] of Object.entries(COMMANDS)) {
    const signature = [
      name,
      ...command.args.map((arg) => `<${arg}>`),
      ...(command.options ?? []).map((option) => `[--${option} <n>]`),
    ].join(' ');
    lines.push(`  ${signature.padEnd(36)} ${command.summary}`);
  }
  return lines.join('\n');
}

export interface ResolvedCommand {
  readonly name: string;
  readonly args: readonly string[];
  readonly options: Readonly<Record<string, string>>;
}

/**
 * Returns the command for `argv`, or null when the command, its arity or its
 * options are wrong. Options are `--name value` or `--name=value`, each at most once.
 */
export function resolveCommand(argv: readonly string[]): ResolvedCommand | null {
  const [name, ...rest] = argv;
  if (name === undefined || !Object.hasOwn(COMMANDS, name)) return null;
  const command = COMMANDS[name];
  if (command === undefined) return null;
  const allowed = command.options ?? [];
  const args: string[] = [];
  const options: Record<string, string> = Object.create(null) as Record<string, string>;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] ?? '';
    if (!token.startsWith('--')) {
      args.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const option = token.slice(2, eq === -1 ? undefined : eq);
    if (!allowed.includes(option) || Object.hasOwn(options, option)) return null;
    let value: string | undefined;
    if (eq !== -1) {
      value = token.slice(eq + 1);
    } else {
      i += 1;
      value = rest[i];
    }
    if (value === undefined || value === '') return null;
    options[option] = value;
  }
  if (args.length !== command.args.length) return null;
  return { name, args, options };
}

/**
 * Runs one command and returns the process exit code. Known failures print
 * their fixed message; unexpected errors print only the error class name.
 */
export async function runOperatorCommand(
  argv: readonly string[],
  services: OperatorServices,
  io: OperatorIo,
): Promise<number> {
  const resolved = resolveCommand(argv);
  const command = resolved === null ? undefined : COMMANDS[resolved.name];
  if (resolved === null || command === undefined) {
    io.err(usage());
    return EXIT_USAGE;
  }
  try {
    await command.run(resolved.args, services, io, resolved.options);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof OperatorCancelledError) {
      io.err(error.message);
      return EXIT_CANCELLED;
    }
    if (
      error instanceof TesterAccountError ||
      error instanceof OperatorInputError ||
      error instanceof OperatorCommandError
    ) {
      io.err(`Error: ${error.message}`);
    } else {
      io.err(`Error: unexpected failure (${error instanceof Error ? error.name : 'unknown'}).`);
    }
    return EXIT_FAILURE;
  }
}
