import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from './logger';
import { createShutdown } from './shutdown';

function setup(options: { closeServer?: (cb: () => void) => void; closeDatabase?: () => void } = {}) {
  const calls: string[] = [];
  const logger: Logger = {
    info: (event) => calls.push(`info:${event}`),
    warn: (event) => calls.push(`warn:${event}`),
    error: (event) => calls.push(`error:${event}`),
  };
  let serverCallback: (() => void) | undefined;
  const exit = vi.fn((code: number) => {
    calls.push(`exit:${code}`);
  });
  const closeDatabase = vi.fn(() => {
    calls.push('closeDatabase');
    options.closeDatabase?.();
  });
  const releaseLock = vi.fn(() => calls.push('releaseLock'));
  const stopRuntime = vi.fn(() => calls.push('stopRuntime'));
  const closeServer = vi.fn((cb: () => void) => {
    calls.push('closeServer');
    if (options.closeServer) options.closeServer(cb);
    else serverCallback = cb;
  });
  const { shutdown } = createShutdown({ closeServer, stopRuntime, closeDatabase, releaseLock, logger, exit });
  return { calls, shutdown, exit, closeDatabase, releaseLock, closeServer, serverClosed: () => serverCallback?.() };
}

describe('createShutdown', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('exits 0 after closing the database and releasing the lock when the server closes', () => {
    const t = setup();
    t.shutdown('signal');
    expect(t.calls).toEqual(['info:server.stopping', 'stopRuntime', 'closeServer']);
    t.serverClosed();
    expect(t.calls.slice(3)).toEqual(['closeDatabase', 'releaseLock', 'exit:0']);
    vi.advanceTimersByTime(20_000);
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it('logs server.shutdown-timeout and exits 1 at 10 s when the server hangs', () => {
    const t = setup();
    t.shutdown('signal');
    vi.advanceTimersByTime(9_999);
    expect(t.exit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(t.calls.slice(3)).toEqual(['error:server.shutdown-timeout', 'closeDatabase', 'releaseLock', 'exit:1']);
    t.serverClosed();
    expect(t.closeDatabase).toHaveBeenCalledTimes(1);
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it('ignores a second signal and closes the database once', () => {
    const t = setup();
    t.shutdown('signal');
    t.shutdown('signal');
    expect(t.closeServer).toHaveBeenCalledTimes(1);
    t.serverClosed();
    t.shutdown('signal');
    expect(t.closeDatabase).toHaveBeenCalledTimes(1);
    expect(t.releaseLock).toHaveBeenCalledTimes(1);
    expect(t.exit).toHaveBeenCalledTimes(1);
  });

  it('closes the database, releases the lock and exits 1 on the error path', () => {
    const t = setup();
    t.shutdown('error');
    t.serverClosed();
    expect(t.calls.slice(3)).toEqual(['closeDatabase', 'releaseLock', 'exit:1']);
  });

  it('still releases the lock and exits when closing the database throws', () => {
    const t = setup({
      closeDatabase: () => {
        throw new Error('boom');
      },
    });
    t.shutdown('signal');
    t.serverClosed();
    expect(t.releaseLock).toHaveBeenCalledTimes(1);
    expect(t.exit).toHaveBeenCalledWith(0);
  });
});
