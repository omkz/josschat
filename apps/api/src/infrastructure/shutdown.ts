/**
 * Bounded graceful shutdown (Requirement 7). The first call stops the runtime
 * and the HTTP server. The database is closed and the Database_Lock released
 * exactly once, either when the server has closed or when the deadline expires.
 */
import type { Logger } from './logger';

export type ShutdownReason = 'signal' | 'error';

export interface ShutdownDeps {
  closeServer(callback: () => void): void;
  stopRuntime(): void;
  closeDatabase(): void;
  releaseLock(): void;
  logger: Logger;
  exit(code: number): void;
  /** Maximum time between the first shutdown call and exit. Default 10 000 ms. */
  deadlineMs?: number;
  setTimer?: typeof setTimeout;
}

export const DEFAULT_SHUTDOWN_DEADLINE_MS = 10_000;

export function createShutdown(deps: ShutdownDeps): { shutdown(reason: ShutdownReason): void } {
  const { logger, exit } = deps;
  const deadlineMs = deps.deadlineMs ?? DEFAULT_SHUTDOWN_DEADLINE_MS;
  const setTimer = deps.setTimer ?? setTimeout;
  let started = false;
  let finished = false;

  /** Runs a step so that a failure does not skip the following steps. */
  const guard = (step: () => void): void => {
    try {
      step();
    } catch {
      // Intentionally silent: error objects must not reach the log.
    }
  };

  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    guard(deps.closeDatabase);
    guard(deps.releaseLock);
    guard(() => exit(code));
  };

  const shutdown = (reason: ShutdownReason): void => {
    if (started) return;
    started = true;
    guard(() => logger.info('server.stopping'));
    guard(deps.stopRuntime);

    guard(() => {
      const timer = setTimer(() => {
        if (finished) return;
        guard(() => logger.error('server.shutdown-timeout'));
        finish(1);
      }, deadlineMs);
      (timer as { unref?: () => void } | undefined)?.unref?.();
    });

    try {
      deps.closeServer(() => finish(reason === 'error' ? 1 : 0));
    } catch {
      // A server that cannot close still gets its database closed and lock released.
      finish(1);
    }
  };

  return { shutdown };
}
