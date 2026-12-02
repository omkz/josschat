/**
 * Operator_Script moderation commands against a temporary migrated database
 * (R3.14, R12.8): `list-reports` prints metadata only and `remove-block`
 * deletes the pair's Block through the canonical pair key.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../infrastructure/config';
import { openDatabase, type DatabaseHandle } from '../../infrastructure/database/client';
import { runMigrations } from '../../infrastructure/database/migrate';
import { createLogger } from '../../infrastructure/logger';
import { createAuth } from '../auth/auth';
import {
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  parseReportLimit,
  REPORT_LIST_HEADER,
  resolveCommand,
  runOperatorCommand,
  usage,
  type OperatorIo,
  type OperatorServices,
} from '../auth/operatorCli';
import { createTesterAccounts } from '../auth/testerAccounts';
import {
  DEFAULT_REPORT_LIST_LIMIT,
  isPairBlocked,
  listReports,
  MAX_REPORT_LIST_LIMIT,
  removeBlock,
  storeModeration,
} from './repository';
import { pairKey } from '../matchmaking/pairKey';

const PASSWORD = 'correct-horse-battery';
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';
const CAROL = 'carol@example.com';

function recordingIo() {
  const out: string[] = [];
  const err: string[] = [];
  const io: OperatorIo = {
    readPassword: () => Promise.reject(new Error('no password expected')),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
  return { io, out, err };
}

describe('operator moderation commands (temporary database)', () => {
  let dir: string;
  let handle: DatabaseHandle;
  let services: OperatorServices;
  let ids: { alice: string; bob: string; carol: string };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'josschat-moderation-cli-'));
    handle = openDatabase(join(dir, 'test.db'), { mode: 'create' });
    runMigrations(handle.db);
    const config = loadConfig({
      NODE_ENV: 'test',
      JOSSCHAT_DATABASE_FILE: join(dir, 'test.db'),
      BETTER_AUTH_SECRET: 'a'.repeat(40),
      JOSSCHAT_ALLOWED_ORIGINS: 'http://localhost:5173',
      JOSSCHAT_STUN_URLS: 'stun:stun.example.com:3478',
    });
    const auth = createAuth({ db: handle.db, config, logger: createLogger({ sink: () => undefined }) });
    const testers = createTesterAccounts(auth, handle.db);
    services = { testers, db: handle.db };
    ids = {
      alice: (await testers.create(ALICE, PASSWORD)).userId,
      bob: (await testers.create(BOB, PASSWORD)).userId,
      carol: (await testers.create(CAROL, PASSWORD)).userId,
    };
  });

  afterEach(() => {
    handle.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (argv: string[], io: OperatorIo) => runOperatorCommand(argv, services, io);
  const blockCount = () => (handle.sqlite.prepare('select count(*) as n from block').get() as { n: number }).n;

  describe('repository', () => {
    it('lists Reports newest first with emails and metadata, bounded by the limit', () => {
      storeModeration(handle.db, { actorId: ids.alice, targetId: ids.bob, matchId: 'm-1', reason: 'spam-or-scam', now: new Date(1_000) });
      storeModeration(handle.db, { actorId: ids.carol, targetId: ids.bob, matchId: 'm-2', reason: 'hate', now: new Date(2_000) });
      // A block stores no Report.
      storeModeration(handle.db, { actorId: ids.alice, targetId: ids.carol, matchId: 'm-3', now: new Date(3_000) });

      // toMatchObject: listReports additionally returns ids and the reported account's role/ban state (M4.2).
      expect(listReports(handle.db)).toMatchObject([
        { createdAt: new Date(2_000), reporterEmail: CAROL, reportedEmail: BOB, matchId: 'm-2', reason: 'hate' },
        { createdAt: new Date(1_000), reporterEmail: ALICE, reportedEmail: BOB, matchId: 'm-1', reason: 'spam-or-scam' },
      ]);
      expect(listReports(handle.db, 1)).toHaveLength(1);
      expect(() => listReports(handle.db, 0)).toThrow(RangeError);
      expect(() => listReports(handle.db, MAX_REPORT_LIST_LIMIT + 1)).toThrow(RangeError);
    });

    it('removes a Block from either side through the canonical pair key', () => {
      storeModeration(handle.db, { actorId: ids.bob, targetId: ids.alice, matchId: 'm-1', now: new Date(1_000) });
      expect(removeBlock(handle.db, ids.carol, ids.alice)).toBe(false);
      expect(removeBlock(handle.db, ids.alice, ids.bob)).toBe(true);
      expect(isPairBlocked(handle.db, pairKey(ids.alice, ids.bob))).toBe(false);
      expect(removeBlock(handle.db, ids.bob, ids.alice)).toBe(false);
    });
  });

  describe('list-reports', () => {
    it('prints a header and one tab-separated metadata line per Report', async () => {
      storeModeration(handle.db, { actorId: ids.alice, targetId: ids.bob, matchId: 'm-1', reason: 'harassment', now: new Date(1_000) });
      storeModeration(handle.db, { actorId: ids.carol, targetId: ids.alice, matchId: 'm-2', reason: 'other', now: new Date(2_000) });
      const rec = recordingIo();
      expect(await run(['list-reports'], rec.io)).toBe(EXIT_OK);
      expect(rec.err).toEqual([]);
      expect(rec.out).toEqual([
        REPORT_LIST_HEADER,
        `${new Date(2_000).toISOString()}\t${CAROL}\t${ALICE}\tm-2\tother`,
        `${new Date(1_000).toISOString()}\t${ALICE}\t${BOB}\tm-1\tharassment`,
      ]);
      // No account ids or other data.
      const output = rec.out.join('\n');
      for (const id of Object.values(ids)) expect(output).not.toContain(id);
    });

    it('applies --limit in both forms and says when there are no Reports', async () => {
      const empty = recordingIo();
      expect(await run(['list-reports'], empty.io)).toBe(EXIT_OK);
      expect(empty.out).toEqual(['No reports.']);

      for (let i = 0; i < 3; i += 1) {
        storeModeration(handle.db, { actorId: ids.alice, targetId: ids.bob, matchId: `m-${i}`, reason: 'spam-or-scam', now: new Date(i) });
      }
      const spaced = recordingIo();
      expect(await run(['list-reports', '--limit', '2'], spaced.io)).toBe(EXIT_OK);
      expect(spaced.out).toHaveLength(3);
      const joined = recordingIo();
      expect(await run(['list-reports', '--limit=1'], joined.io)).toBe(EXIT_OK);
      expect(joined.out).toHaveLength(2);
      expect(joined.out[1]).toContain('\tm-2\t');
    });

    it('rejects an invalid --limit with a fixed message', async () => {
      for (const limit of ['0', '-1', '1.5', 'abc', String(MAX_REPORT_LIST_LIMIT + 1)]) {
        const rec = recordingIo();
        expect(await run(['list-reports', `--limit=${limit}`], rec.io)).toBe(EXIT_FAILURE);
        expect(rec.err).toEqual([`Error: --limit must be an integer from 1 to ${MAX_REPORT_LIST_LIMIT}.`]);
      }
    });
  });

  describe('remove-block', () => {
    it('removes the Block whichever side blocked, then reports not found', async () => {
      storeModeration(handle.db, { actorId: ids.bob, targetId: ids.alice, matchId: 'm-1', now: new Date(1_000) });
      const rec = recordingIo();
      expect(await run(['remove-block', ' Alice@Example.com ', BOB], rec.io)).toBe(EXIT_OK);
      expect(rec.out).toEqual(['Block removed.']);
      expect(blockCount()).toBe(0);

      const again = recordingIo();
      expect(await run(['remove-block', BOB, ALICE], again.io)).toBe(EXIT_FAILURE);
      expect(again.err).toEqual(['Error: No Block exists between these accounts.']);
    });

    it('keeps other Blocks and rejects unknown, invalid or identical emails', async () => {
      storeModeration(handle.db, { actorId: ids.alice, targetId: ids.bob, matchId: 'm-1', now: new Date(1_000) });
      const cases: Array<[string[], string]> = [
        [['remove-block', ALICE, 'nobody@example.com'], 'Error: No account with this email exists.'],
        [['remove-block', ALICE, 'not-an-email'], 'Error: The email address is not valid.'],
        [['remove-block', ALICE, ALICE.toUpperCase()], 'Error: The two email addresses must be different.'],
        [['remove-block', ALICE, CAROL], 'Error: No Block exists between these accounts.'],
      ];
      for (const [argv, message] of cases) {
        const rec = recordingIo();
        expect(await run(argv, rec.io)).toBe(EXIT_FAILURE);
        expect(rec.err).toEqual([message]);
      }
      expect(blockCount()).toBe(1);
    });
  });

  it.each([
    [['list-reports', 'extra']],
    [['list-reports', '--limit']],
    [['list-reports', '--limit=']],
    [['list-reports', '--limit', '1', '--limit', '2']],
    [['list-reports', '--other', '1']],
    [['remove-block', ALICE]],
    [['remove-block', ALICE, BOB, CAROL]],
    [['remove-block', ALICE, BOB, '--limit', '1']],
  ])('prints usage and exits 2 for %j', async (argv) => {
    const rec = recordingIo();
    expect(await run(argv, rec.io)).toBe(EXIT_USAGE);
    expect(rec.err).toEqual([usage()]);
  });
});

describe('argument parsing', () => {
  it('resolves options and documents the commands in usage', () => {
    expect(resolveCommand(['list-reports', '--limit', '5'])).toEqual({ name: 'list-reports', args: [], options: { limit: '5' } });
    expect(resolveCommand(['remove-block', ALICE, BOB])).toMatchObject({ args: [ALICE, BOB], options: {} });
    expect(parseReportLimit(undefined)).toBe(DEFAULT_REPORT_LIST_LIMIT);
    expect(parseReportLimit(String(MAX_REPORT_LIST_LIMIT))).toBe(MAX_REPORT_LIST_LIMIT);
    expect(usage()).toContain('list-reports [--limit <n>]');
    expect(usage()).toContain('remove-block <emailA> <emailB>');
  });
});
