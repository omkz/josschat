import { randomBytes } from 'node:crypto';
import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { basename, join } from 'node:path';

/**
 * Database_Lock: a shared/exclusive lock built from plain files next to the database file.
 * Exclusive gate `<db>.lock`; shared holders in `<db>.locks/`. See the m4-1 design for the protocol.
 */

export type LockCommand = 'api' | 'operator' | 'backup' | 'check' | 'prune' | 'migrate' | 'restore';
export type SharedLockCommand = Exclude<LockCommand, 'migrate' | 'restore'>;
export type ExclusiveLockCommand = 'migrate' | 'restore';

export interface LockRecord {
  pid: number;
  command: string;
  hostname: string;
  startedAt: string;
}

export interface LockHandle {
  /** Idempotent. Removes only this handle's own file, after checking pid and startedAt. */
  release(): void;
}

/** Injection points for tests. */
export interface LockDeps {
  kill?: (pid: number, signal: 0) => void;
  hostname?: () => string;
  /**
   * Opt-in, default false. When true, a valid record written by a different hostname is
   * treated as stale. Only safe where the platform guarantees that no other instance can
   * use the database file at the same time (Render: a service with a persistent disk runs
   * as a single instance, and the old instance is stopped before the new one starts;
   * https://render.com/docs/disks, "Disk limitations and considerations"). Same-host
   * records are still probed by PID, and invalid records are still refused.
   */
  foreignHostStale?: boolean;
}

export class LockRefusedError extends Error {
  readonly lockFileName: string;
  readonly holder?: LockRecord;

  constructor(message: string, lockFileName: string, holder?: LockRecord) {
    super(message);
    this.name = 'LockRefusedError';
    this.lockFileName = lockFileName;
    if (holder) this.holder = holder;
  }
}

type Inspection =
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'valid'; record: LockRecord };

interface Context {
  kill: (pid: number, signal: 0) => void;
  hostname: string;
  foreignHostStale: boolean;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

function parseRecord(text: string): LockRecord | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return undefined;
    const v = value as Partial<Record<keyof LockRecord, unknown>>;
    if (
      typeof v.pid !== 'number' ||
      !Number.isInteger(v.pid) ||
      v.pid <= 0 ||
      typeof v.command !== 'string' ||
      typeof v.hostname !== 'string' ||
      typeof v.startedAt !== 'string'
    ) {
      return undefined;
    }
    return { pid: v.pid, command: v.command, hostname: v.hostname, startedAt: v.startedAt };
  } catch {
    return undefined;
  }
}

function inspect(path: string): Inspection {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return errorCode(error) === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' };
  }
  const record = parseRecord(text);
  return record ? { kind: 'valid', record } : { kind: 'invalid' };
}

function isStale(record: LockRecord, ctx: Context): boolean {
  if (record.hostname !== ctx.hostname) return ctx.foreignHostStale;
  try {
    ctx.kill(record.pid, 0);
    return false; // process is alive
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
}

function refuse(path: string, inspection: Inspection | undefined, why?: string): LockRefusedError {
  const name = basename(path);
  const record = inspection?.kind === 'valid' ? inspection.record : undefined;
  const holder = record
    ? `held by PID ${record.pid} (command ${record.command}) on host ${record.hostname}`
    : 'present but could not be read as a valid lock record';
  const verify = record
    ? `If that process is gone, verify with "ps -p ${record.pid}" on host ${record.hostname}, then delete ${name} by hand.`
    : `Verify that no other process uses the database, then delete ${name} by hand.`;
  return new LockRefusedError(
    `Database lock refused: ${name} is ${holder}${why ? ` (${why})` : ''}. ${verify}`,
    name,
    record,
  );
}

function writeMarker(path: string, record: LockRecord): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone or not removable; nothing more to do
  }
}

/**
 * Race-safe removal of a stale file. Returns 'gone' when another process removed it first.
 * Throws LockRefusedError when the file was replaced between inspection and rename.
 */
function takeOver(path: string, inspected: LockRecord): 'removed' | 'gone' {
  const aside = `${path}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'gone';
    throw error;
  }
  const now = inspect(aside);
  if (now.kind === 'valid' && now.record.pid === inspected.pid && now.record.startedAt === inspected.startedAt) {
    safeUnlink(aside);
    return 'removed';
  }
  // Replaced between inspect and rename: put it back (linkSync never overwrites) and refuse.
  try {
    linkSync(aside, path);
  } catch {
    // another file already took its place; the copy is dropped below either way
  }
  safeUnlink(aside);
  throw refuse(path, now, 'replaced while being inspected');
}

/** Removes `path` when it holds a stale record. Throws LockRefusedError otherwise. */
function removeIfStale(path: string, ctx: Context): void {
  const inspection = inspect(path);
  if (inspection.kind === 'missing') return;
  if (inspection.kind === 'invalid' || !isStale(inspection.record, ctx)) throw refuse(path, inspection);
  takeOver(path, inspection.record);
}

/** Creates a marker with `wx`, taking over a stale existing file once. */
function createWithTakeover(path: string, record: LockRecord, ctx: Context): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeMarker(path, record);
      return;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    const inspection = inspect(path);
    if (inspection.kind === 'missing') continue; // removed meanwhile, restart once
    if (inspection.kind === 'invalid' || !isStale(inspection.record, ctx)) throw refuse(path, inspection);
    if (takeOver(path, inspection.record) === 'gone') continue;
    try {
      writeMarker(path, record);
      return;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      throw refuse(path, inspect(path), 'another process took the lock first');
    }
  }
  throw refuse(path, inspect(path), 'the lock file kept changing');
}

function makeHandle(path: string, record: LockRecord): LockHandle {
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      const current = inspect(path);
      if (
        current.kind === 'valid' &&
        current.record.pid === record.pid &&
        current.record.startedAt === record.startedAt
      ) {
        safeUnlink(path);
      }
    },
  };
}

function setup(dbFile: string, command: LockCommand, deps?: LockDeps) {
  const ctx: Context = {
    kill: deps?.kill ?? ((pid, signal) => void process.kill(pid, signal)),
    hostname: (deps?.hostname ?? osHostname)(),
    // Read lazily, when a foreign-host record is first judged (after inspection).
    get foreignHostStale() {
      return deps?.foreignHostStale === true;
    },
  };
  const record: LockRecord = {
    pid: process.pid,
    command,
    hostname: ctx.hostname,
    startedAt: new Date().toISOString(),
  };
  return { ctx, record, gatePath: `${dbFile}.lock`, dirPath: `${dbFile}.locks` };
}

export function acquireShared(dbFile: string, command: SharedLockCommand, deps?: LockDeps): LockHandle {
  const { ctx, record, gatePath, dirPath } = setup(dbFile, command, deps);
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const name = command === 'api' ? 'api.json' : `${command}-${process.pid}-${randomBytes(4).toString('hex')}.json`;
  const holderPath = join(dirPath, name);
  createWithTakeover(holderPath, record, ctx);
  const handle = makeHandle(holderPath, record);
  try {
    removeIfStale(gatePath, ctx);
    const gate = inspect(gatePath);
    if (gate.kind !== 'missing') throw refuse(gatePath, gate);
  } catch (error) {
    handle.release();
    throw error;
  }
  return handle;
}

export function acquireExclusive(dbFile: string, command: ExclusiveLockCommand, deps?: LockDeps): LockHandle {
  const { ctx, record, gatePath, dirPath } = setup(dbFile, command, deps);
  createWithTakeover(gatePath, record, ctx);
  const handle = makeHandle(gatePath, record);
  try {
    let names: string[] = [];
    try {
      names = readdirSync(dirPath);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      const holderPath = join(dirPath, name);
      removeIfStale(holderPath, ctx);
      const remaining = inspect(holderPath);
      if (remaining.kind !== 'missing') throw refuse(holderPath, remaining);
    }
  } catch (error) {
    handle.release();
    throw error;
  }
  return handle;
}
