/**
 * Throttled Diagnostics_Panel reader (Requirement 12.8).
 *
 * Reads the diagnostics snapshot and publishes it at most `maxHz` times per
 * second, with at least `1000 / maxHz` ms between two publishes, including
 * across stop/start (rapid panel toggling). The reader runs only while the
 * panel is open; measurement collection in the orchestrator continues
 * regardless (Requirement 12.4). `stop()` clears the pending timer.
 *
 * Uses a timer, not requestAnimationFrame, so the publish rate is independent
 * of the render tick.
 */
export interface ThrottleTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ThrottledReaderOptions<T> {
  readonly read: () => T;
  readonly publish: (value: T) => void;
  readonly maxHz: number;
  readonly now: () => number;
  readonly timers: ThrottleTimers;
}

export interface ThrottledReader {
  /** Publishes immediately if the spacing allows, then at the throttled rate. Idempotent. */
  start(): void;
  /** Clears the pending timer. Idempotent. */
  stop(): void;
  readonly running: boolean;
}

export function createThrottledReader<T>(options: ThrottledReaderOptions<T>): ThrottledReader {
  const { read, publish, now, timers } = options;
  if (!(options.maxHz > 0) || !Number.isFinite(options.maxHz)) throw new RangeError("maxHz must be a positive finite number");
  const intervalMs = 1000 / options.maxHz;
  let running = false;
  let handle: unknown = null;
  let lastPublishAt: number | null = null;

  function delay(): number {
    return lastPublishAt === null ? 0 : Math.max(0, lastPublishAt + intervalMs - now());
  }

  function schedule(): void {
    handle = timers.setTimeout(tick, Math.max(intervalMs, delay()));
  }

  function tick(): void {
    handle = null;
    if (!running) return;
    // A timer may fire early on some platforms; never publish faster than the cap.
    const wait = delay();
    if (wait > 0) {
      handle = timers.setTimeout(tick, wait);
      return;
    }
    lastPublishAt = now();
    publish(read());
    if (running && handle === null) schedule();
  }

  return {
    start() {
      if (running) return;
      running = true;
      const wait = delay();
      if (wait === 0) tick();
      else handle = timers.setTimeout(tick, wait);
    },
    stop() {
      running = false;
      if (handle !== null) {
        timers.clearTimeout(handle);
        handle = null;
      }
    },
    get running() {
      return running;
    },
  };
}
