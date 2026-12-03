import type { EnvSource } from './config';
import type { LockDeps } from './lockFile';

/** Name of the opt-in variable. Only `scripts/render-start.sh` sets it. */
export const FOREIGN_HOST_STALE_ENV = 'JOSSCHAT_LOCK_FOREIGN_HOST_STALE';

/** Reads the lock opt-in at an entry boundary. Only the exact value `1` enables it. */
export function lockDepsFromEnv(env: EnvSource): LockDeps {
  return env[FOREIGN_HOST_STALE_ENV] === '1' ? { foreignHostStale: true } : {};
}
