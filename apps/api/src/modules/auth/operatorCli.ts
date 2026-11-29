/**
 * Command table and dispatch of the Operator_Script (`pnpm --filter
 * @josschat/api testers ...`, R3.3, R3.5, R3.14).
 *
 * Terminal I/O is injected, so this module has no `process` access and the
 * commands can be tested without a TTY. The entry point
 * (`apps/api/scripts/testers.ts`) owns the environment, the database and the
 * hidden password prompt.
 *
 * To add a command, add an entry to `COMMANDS`; usage text and dispatch
 * follow from it. Output never contains a password.
 */
import { TesterAccountError, type TesterAccounts } from './testerAccounts';

export interface OperatorIo {
  /** Reads the new password: hidden prompt on a TTY, otherwise standard input. */
  readPassword(): Promise<string>;
  out(line: string): void;
  err(line: string): void;
}

export interface OperatorServices {
  readonly testers: TesterAccounts;
}

/** Input problems raised by the I/O layer (e.g. empty stdin, mismatched confirmation). */
export class OperatorInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorInputError';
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
  readonly summary: string;
  run(args: readonly string[], services: OperatorServices, io: OperatorIo): Promise<void>;
}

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
};

export const COMMAND_NAMES: readonly string[] = Object.keys(COMMANDS);

export function usage(program = 'testers'): string {
  const lines = [`Usage: ${program} <command> [arguments]`, '', 'Commands:'];
  for (const [name, command] of Object.entries(COMMANDS)) {
    const signature = [name, ...command.args.map((arg) => `<${arg}>`)].join(' ');
    lines.push(`  ${signature.padEnd(30)} ${command.summary}`);
  }
  return lines.join('\n');
}

/** Returns the command for `argv` or null when the command or its arity is wrong. */
export function resolveCommand(argv: readonly string[]): { name: string; args: readonly string[] } | null {
  const [name, ...args] = argv;
  if (name === undefined || !Object.hasOwn(COMMANDS, name)) return null;
  const command = COMMANDS[name];
  if (command === undefined || args.length !== command.args.length) return null;
  return { name, args };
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
    await command.run(resolved.args, services, io);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof OperatorCancelledError) {
      io.err(error.message);
      return EXIT_CANCELLED;
    }
    if (error instanceof TesterAccountError || error instanceof OperatorInputError) {
      io.err(`Error: ${error.message}`);
    } else {
      io.err(`Error: unexpected failure (${error instanceof Error ? error.name : 'unknown'}).`);
    }
    return EXIT_FAILURE;
  }
}
