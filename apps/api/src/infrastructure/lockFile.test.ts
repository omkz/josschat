import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireExclusive, acquireShared, LockRefusedError, type LockRecord } from './lockFile';

let dir: string;
let dbFile: string;
let gate: string;
let holders: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'josschat-lock-'));
  dbFile = join(dir, 'test.db');
  gate = `${dbFile}.lock`;
  holders = `${dbFile}.locks`;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** PID of a child process that has already exited. */
function exitedPid(): number {
  const result = spawnSync(process.execPath, ['-e', '0']);
  if (result.pid === undefined) throw new Error('child did not start');
  return result.pid;
}

function record(overrides: Partial<LockRecord> = {}): LockRecord {
  return { pid: process.pid, command: 'api', hostname: hostname(), startedAt: '2020-01-01T00:00:00.000Z', ...overrides };
}

function writeRecord(path: string, rec: LockRecord): void {
  writeFileSync(path, JSON.stringify(rec));
}

function holderFiles(): string[] {
  return existsSync(holders) ? readdirSync(holders).sort() : [];
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

function refusal(fn: () => unknown): LockRefusedError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(LockRefusedError);
    return error as LockRefusedError;
  }
  throw new Error('expected the lock to be refused');
}

describe('lockFile', () => {
  it('lets shared holders coexist and refuses a second api', () => {
    const api = acquireShared(dbFile, 'api');
    const backup = acquireShared(dbFile, 'backup');
    const operator = acquireShared(dbFile, 'operator');
    expect(holderFiles()).toHaveLength(3);
    expect(holderFiles()).toContain('api.json');

    const error = refusal(() => acquireShared(dbFile, 'api'));
    expect(error.lockFileName).toBe('api.json');
    expect(error.holder?.command).toBe('api');
    expect(error.message).toContain('api.json');
    expect(error.message).not.toContain(dir);
    expect(holderFiles()).toHaveLength(3);

    api.release();
    operator.release();
    backup.release();
    expect(holderFiles()).toEqual([]);
  });

  it('refuses exclusive while a shared holder exists and shared while the gate exists', () => {
    const shared = acquireShared(dbFile, 'check');
    const error = refusal(() => acquireExclusive(dbFile, 'migrate'));
    expect(error.message).not.toContain(dir);
    expect(error.holder?.command).toBe('check');
    expect(existsSync(gate)).toBe(false); // the failed exclusive attempt removed its own gate
    shared.release();

    const exclusive = acquireExclusive(dbFile, 'restore');
    expect(existsSync(gate)).toBe(true);
    const gateError = refusal(() => acquireShared(dbFile, 'prune'));
    expect(gateError.lockFileName).toBe('test.db.lock');
    expect(gateError.holder?.command).toBe('restore');
    expect(holderFiles()).toEqual([]); // the failed shared attempt removed its own marker
    refusal(() => acquireExclusive(dbFile, 'migrate'));
    exclusive.release();
    expect(existsSync(gate)).toBe(false);
  });

  it('takes over a stale gate and a stale holder (ESRCH, same host, exited PID)', () => {
    const pid = exitedPid();
    writeRecord(gate, record({ pid, command: 'migrate' }));
    const shared = acquireShared(dbFile, 'backup');
    expect(existsSync(gate)).toBe(false);
    shared.release();

    acquireShared(dbFile, 'api').release(); // creates the directory
    writeRecord(join(holders, 'api.json'), record({ pid }));
    const api = acquireShared(dbFile, 'api');
    expect(JSON.parse(readFileSync(join(holders, 'api.json'), 'utf8')).pid).toBe(process.pid);
    api.release();

    writeRecord(join(holders, 'operator-1-aa.json'), record({ pid, command: 'operator' }));
    const exclusive = acquireExclusive(dbFile, 'migrate');
    expect(holderFiles()).toEqual([]);
    exclusive.release();
    expect(readdirSync(dir).filter((n) => n.includes('.stale-'))).toEqual([]);
  });

  it('refuses a corrupt file, another hostname and EPERM', () => {
    writeFileSync(gate, '{not json');
    const corrupt = refusal(() => acquireShared(dbFile, 'check'));
    expect(corrupt.message).toContain('test.db.lock');
    expect(corrupt.message).toContain('delete');
    expect(readFileSync(gate, 'utf8')).toBe('{not json');
    writeFileSync(gate, '');
    refusal(() => acquireShared(dbFile, 'check'));

    writeRecord(gate, record({ pid: exitedPid(), hostname: 'some-other-host' }));
    const other = refusal(() => acquireShared(dbFile, 'check'));
    expect(other.message).toContain('some-other-host');
    expect(other.message).toContain('ps -p');
    expect(existsSync(gate)).toBe(true);

    writeRecord(gate, record({ pid: exitedPid() }));
    const eperm = refusal(() =>
      acquireShared(dbFile, 'check', {
        kill: () => {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        },
      }),
    );
    expect(eperm.holder?.command).toBe('api');
    expect(existsSync(gate)).toBe(true);
  });

  it('refuses a live holder that uses the test process PID', () => {
    writeRecord(gate, record({ pid: process.pid, command: 'migrate' }));
    const error = refusal(() => acquireShared(dbFile, 'check'));
    expect(error.holder?.pid).toBe(process.pid);
    expect(existsSync(gate)).toBe(true);
  });

  it('puts back a file that was replaced between inspect and rename, and refuses', () => {
    acquireShared(dbFile, 'check').release();
    const path = join(holders, 'api.json');
    writeRecord(path, record({ pid: exitedPid() }));
    const replacement = record({ pid: process.pid, startedAt: '2021-02-02T00:00:00.000Z' });
    const error = refusal(() =>
      acquireShared(dbFile, 'api', {
        kill: () => {
          writeRecord(path, replacement); // another process replaced the file after inspection
          throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        },
      }),
    );
    expect(error.message).toContain('api.json');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(replacement);
    expect(readdirSync(holders).filter((n) => n.includes('.stale-'))).toEqual([]);
  });

  it('refusal names base name, owner command, PID and host, contains no path, is not retried and deletes nothing', () => {
    const owner = record({ pid: 424242, command: 'migrate', hostname: 'other-host.internal' });
    writeRecord(gate, owner);
    const before = readFileSync(gate, 'utf8');
    let killCalls = 0;
    const error = refusal(() =>
      acquireShared(dbFile, 'api', {
        kill: () => {
          killCalls++;
          throw Object.assign(new Error('unexpected'), { code: 'ESRCH' });
        },
      }),
    );
    expect(error.message).toContain('test.db.lock');
    expect(error.message).toContain('migrate');
    expect(error.message).toContain('424242');
    expect(error.message).toContain('other-host.internal');
    expect(error.message).not.toContain(dir);
    expect(error.message).not.toContain(tmpdir());
    expect(error.lockFileName).toBe('test.db.lock');
    expect(killCalls).toBe(0); // other host: staleness is never probed, so nothing can be retried
    expect(readFileSync(gate, 'utf8')).toBe(before);
    expect(holderFiles()).toEqual([]); // the refused attempt removed its own marker only
    expect(readdirSync(dir).sort()).toEqual(['test.db.lock', 'test.db.locks']);

    // Exclusive refusal on a live same-host holder: one liveness probe, no second attempt, record kept.
    rmSync(gate);
    const liveRecord = record({ pid: process.pid, command: 'check' });
    acquireShared(dbFile, 'check').release();
    writeRecord(join(holders, 'check-1-aa.json'), liveRecord);
    let probes = 0;
    const exclusive = refusal(() =>
      acquireExclusive(dbFile, 'restore', {
        kill: () => {
          probes++;
        },
      }),
    );
    expect(probes).toBe(1);
    expect(exclusive.message).toContain('check-1-aa.json');
    expect(exclusive.message).toContain(String(process.pid));
    expect(exclusive.message).toContain(hostname());
    expect(exclusive.message).not.toContain(dir);
    expect(JSON.parse(readFileSync(join(holders, 'check-1-aa.json'), 'utf8'))).toEqual(liveRecord);
    expect(existsSync(gate)).toBe(false);
  });

  it('keeps a live holder record that replaced a stale gate between inspect and takeover', () => {
    writeRecord(gate, record({ pid: exitedPid(), command: 'migrate' }));
    const live = record({ pid: process.pid, command: 'restore', startedAt: '2023-04-04T00:00:00.000Z' });
    const error = refusal(() =>
      acquireShared(dbFile, 'backup', {
        kill: () => {
          writeRecord(gate, live); // a live process takes over the gate after the stale inspection
          throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        },
      }),
    );
    expect(error.message).toContain('test.db.lock');
    expect(JSON.parse(readFileSync(gate, 'utf8'))).toEqual(live);
    expect(readdirSync(dir).filter((n) => n.includes('.stale-'))).toEqual([]);
    expect(holderFiles()).toEqual([]);
  });

  describe('foreignHostStale opt-in', () => {
    const foreign = () => record({ hostname: 'previous-instance', startedAt: '2024-01-01T00:00:00.000Z' });
    const enabled = { foreignHostStale: true } as const;

    it('takes over a foreign-host api.json for shared acquisition when enabled', () => {
      acquireShared(dbFile, 'check').release(); // creates the directory
      const path = join(holders, 'api.json');
      writeRecord(path, foreign());
      const api = acquireShared(dbFile, 'api', enabled);
      expect(JSON.parse(readFileSync(path, 'utf8')).hostname).toBe(hostname());
      api.release();
      expect(holderFiles()).toEqual([]);
      expect(readdirSync(holders).filter((n) => n.includes('.stale-'))).toEqual([]);
    });

    it('takes over a foreign-host api.json and gate for exclusive acquisition when enabled', () => {
      acquireShared(dbFile, 'check').release();
      writeRecord(join(holders, 'api.json'), foreign());
      writeRecord(gate, foreign());
      const exclusive = acquireExclusive(dbFile, 'migrate', enabled);
      expect(holderFiles()).toEqual([]);
      expect(JSON.parse(readFileSync(gate, 'utf8')).command).toBe('migrate');
      exclusive.release();
      expect(existsSync(gate)).toBe(false);
    });

    it('refuses a foreign-host record when disabled or unset, leaving it untouched', () => {
      acquireShared(dbFile, 'check').release();
      const path = join(holders, 'api.json');
      writeRecord(path, foreign());
      const before = readFileSync(path, 'utf8');
      refusal(() => acquireExclusive(dbFile, 'migrate'));
      refusal(() => acquireExclusive(dbFile, 'migrate', { foreignHostStale: false }));
      refusal(() => acquireShared(dbFile, 'api'));
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(existsSync(gate)).toBe(false);
    });

    it('still refuses a live same-host PID and invalid records when enabled', () => {
      writeRecord(gate, record({ pid: process.pid, command: 'migrate' }));
      refusal(() => acquireShared(dbFile, 'check', enabled));
      expect(existsSync(gate)).toBe(true);

      writeFileSync(gate, '{not json');
      refusal(() => acquireShared(dbFile, 'check', enabled));
      expect(readFileSync(gate, 'utf8')).toBe('{not json');
      rmSync(gate);

      acquireShared(dbFile, 'check').release();
      const path = join(holders, 'api.json');
      writeFileSync(path, '');
      refusal(() => acquireShared(dbFile, 'api', enabled));
      refusal(() => acquireExclusive(dbFile, 'migrate', enabled));
      expect(readFileSync(path, 'utf8')).toBe('');
    });

    it('keeps a record that replaced a foreign-host record between inspect and takeover', () => {
      acquireShared(dbFile, 'check').release();
      const path = join(holders, 'api.json');
      writeRecord(path, foreign());
      const replacement = record({ pid: process.pid, startedAt: '2025-05-05T00:00:00.000Z' });
      const error = refusal(() =>
        acquireShared(dbFile, 'api', {
          // Read when the foreign record is judged, i.e. after it was inspected.
          get foreignHostStale() {
            writeRecord(path, replacement); // another process replaced the file after inspection
            return true;
          },
        }),
      );
      expect(error.message).toContain('api.json');
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(replacement);
      expect(readdirSync(holders).filter((n) => n.includes('.stale-'))).toEqual([]);
    });
  });

  it('release is idempotent and removes only its own file', () => {
    const handle = acquireShared(dbFile, 'api');
    const path = join(holders, 'api.json');
    handle.release();
    handle.release();
    expect(existsSync(path)).toBe(false);

    const second = acquireShared(dbFile, 'api');
    handle.release(); // the old handle must not remove the new holder's file
    expect(existsSync(path)).toBe(true);
    second.release();

    const third = acquireShared(dbFile, 'api');
    const foreign = record({ pid: process.pid + 1, startedAt: '2022-03-03T00:00:00.000Z' });
    writeRecord(path, foreign);
    third.release();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(foreign);

    rmSync(path);
    const exclusive = acquireExclusive(dbFile, 'migrate');
    writeRecord(gate, foreign);
    exclusive.release();
    expect(existsSync(gate)).toBe(true);
  });

  it('creates lock files with mode 0600 and the holder directory with 0700', () => {
    const shared = acquireShared(dbFile, 'api');
    expect(mode(holders)).toBe(0o700);
    expect(mode(join(holders, 'api.json'))).toBe(0o600);
    shared.release();
    const exclusive = acquireExclusive(dbFile, 'migrate');
    expect(mode(gate)).toBe(0o600);
    exclusive.release();
  });
});
