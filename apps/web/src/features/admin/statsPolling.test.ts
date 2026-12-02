/**
 * Statistics polling lifecycle (R4.4 to R4.7, R4.10). MOCK: the fetcher and the
 * visibility source are test fakes; timers are fake. No API_Server runs here.
 */
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardStats } from './adminClient';
import { startStatsPolling, STATS_INTERVAL_MS, type FetchStatsResult, type StatsPolling } from './statsPolling';

const STATS: DashboardStats = {
  totalTesters: 1,
  onlineTesters: 2,
  searchingTesters: 3,
  activeMatches: 4,
  disabledTesters: 5,
  totalReports: 6,
};

interface Pending {
  readonly signal: AbortSignal;
  readonly resolve: (result: FetchStatsResult) => void;
  settled: boolean;
}

/** Fake environment: deferred fetches, a hidden flag and visibility listeners. */
function harness() {
  const requests: Pending[] = [];
  const updates: Date[] = [];
  const errors: unknown[] = [];
  let hidden = false;
  const listeners = new Set<() => void>();
  const polling: StatsPolling = startStatsPolling({
    fetchStats: (signal) =>
      new Promise<FetchStatsResult>((resolve) => {
        const entry: Pending = {
          signal,
          settled: false,
          resolve: (r) => {
            entry.settled = true;
            resolve(r);
          },
        };
        requests.push(entry);
      }),
    onUpdate: (_s, at) => updates.push(at),
    onError: (f) => errors.push(f),
    isHidden: () => hidden,
    onVisibilityChange: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  });
  return {
    polling,
    requests,
    updates,
    errors,
    listeners,
    setHidden(value: boolean) {
      hidden = value;
      for (const l of [...listeners]) l();
    },
  };
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('startStatsPolling examples', () => {
  it('fetches immediately and then every 10 s', async () => {
    const h = harness();
    expect(h.requests).toHaveLength(1);
    h.requests[0]?.resolve({ kind: 'ok', stats: STATS });
    await flush();
    expect(h.updates).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS - 1);
    expect(h.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.requests).toHaveLength(2);
    h.polling.stop();
  });

  it('does not start a request on a tick while one is in flight', async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 3);
    expect(h.requests).toHaveLength(1);
    expect(h.polling.refresh()).toBe(false);
    h.polling.stop();
  });

  it('stops the timer and aborts the in-flight request when hidden', async () => {
    const h = harness();
    h.setHidden(true);
    expect(h.requests[0]?.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 3);
    expect(h.requests).toHaveLength(1);
    expect(h.polling.refresh()).toBe(false);
    h.polling.stop();
  });

  it('fetches immediately when visible again and restarts the interval', async () => {
    const h = harness();
    h.setHidden(true);
    h.setHidden(false);
    expect(h.requests).toHaveLength(2);
    expect(h.requests[1]?.signal.aborted).toBe(false);
    h.requests[1]?.resolve({ kind: 'ok', stats: STATS });
    await flush();
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);
    expect(h.requests).toHaveLength(3);
    h.polling.stop();
  });

  it('reports a failure through onError and keeps polling', async () => {
    const h = harness();
    h.requests[0]?.resolve({ kind: 'network-error' });
    await flush();
    expect(h.errors).toEqual([{ kind: 'network-error' }]);
    expect(h.updates).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);
    expect(h.requests).toHaveLength(2);
    h.polling.stop();
  });

  it('treats a rejected fetch as a network error', async () => {
    const polling = startStatsPolling({
      fetchStats: () => Promise.reject(new Error('boom')),
      onUpdate: () => undefined,
      onError: (f) => errors.push(f),
      isHidden: () => false,
      onVisibilityChange: () => () => undefined,
    });
    const errors: unknown[] = [];
    await flush();
    expect(errors).toEqual([{ kind: 'network-error' }]);
    polling.stop();
  });

  it('aborts the in-flight request, clears the timer and detaches on stop()', async () => {
    const h = harness();
    h.polling.stop();
    expect(h.requests[0]?.signal.aborted).toBe(true);
    expect(h.listeners.size).toBe(0);
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 3);
    expect(h.requests).toHaveLength(1);
    expect(h.polling.refresh()).toBe(false);
  });

  it('ignores a late response of an aborted request', async () => {
    const h = harness();
    h.setHidden(true);
    h.requests[0]?.resolve({ kind: 'ok', stats: STATS });
    await flush();
    expect(h.updates).toHaveLength(0);
    expect(h.errors).toHaveLength(0);
    h.polling.stop();
  });

  it('does not start polling when the tab starts hidden', async () => {
    const requests: number[] = [];
    const polling = startStatsPolling({
      fetchStats: () => {
        requests.push(1);
        return Promise.resolve({ kind: 'network-error' as const });
      },
      onUpdate: () => undefined,
      onError: () => undefined,
      isHidden: () => true,
      onVisibilityChange: () => () => undefined,
    });
    await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS * 2);
    expect(requests).toHaveLength(0);
    polling.stop();
  });
});

type PollEvent =
  | { readonly type: 'tick' }
  | { readonly type: 'hide' }
  | { readonly type: 'show' }
  | { readonly type: 'refresh' }
  | { readonly type: 'respond'; readonly ok: boolean; readonly pick: number }
  | { readonly type: 'stop' };

const eventArb: fc.Arbitrary<PollEvent> = fc.oneof(
  fc.constant<PollEvent>({ type: 'tick' }),
  fc.constant<PollEvent>({ type: 'hide' }),
  fc.constant<PollEvent>({ type: 'show' }),
  fc.constant<PollEvent>({ type: 'refresh' }),
  fc.record({ type: fc.constant('respond'), ok: fc.boolean(), pick: fc.nat(1000) }),
  fc.constant<PollEvent>({ type: 'stop' }),
);

describe('statsPolling properties', () => {
  // Feature: m4-2-admin-dashboard, Property 3: Statistics polling never overlaps and never applies aborted results
  // **Validates: Requirements 4.4, 4.5, 4.6, 4.7, 4.10**
  it('Feature: m4-2-admin-dashboard, Property 3: never overlaps and never applies aborted results', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(eventArb, { maxLength: 40 }), async (events) => {
        const h = harness();
        let hidden = false;
        let stopped = false;
        let stoppedAt = Number.POSITIVE_INFINITY;
        const active = () => h.requests.filter((r) => !r.signal.aborted && !r.settled).length;
        try {
          for (const event of events) {
            const before = h.updates.length + h.errors.length;
            const requestsBefore = h.requests.length;
            switch (event.type) {
              case 'tick':
                await vi.advanceTimersByTimeAsync(STATS_INTERVAL_MS);
                break;
              case 'hide':
                if (!stopped) hidden = true;
                h.setHidden(true);
                break;
              case 'show':
                if (!stopped) hidden = false;
                h.setHidden(false);
                break;
              case 'refresh':
                h.polling.refresh();
                break;
              case 'stop':
                h.polling.stop();
                stopped = true;
                stoppedAt = h.requests.length;
                break;
              case 'respond': {
                const unsettled = h.requests.filter((r) => !r.settled);
                if (unsettled.length === 0) break;
                const target = unsettled[event.pick % unsettled.length] as Pending;
                const wasAborted = target.signal.aborted;
                target.resolve(event.ok ? { kind: 'ok', stats: STATS } : { kind: 'network-error' });
                await flush();
                const delta = h.updates.length + h.errors.length - before;
                // Aborted results never reach a callback; live ones reach exactly one.
                expect(delta).toBe(wasAborted ? 0 : 1);
                break;
              }
            }
            await flush();
            expect(active()).toBeLessThanOrEqual(1);
            if (event.type === 'hide' || event.type === 'stop') expect(active()).toBe(0);
            if (hidden && event.type !== 'show') expect(h.requests.length).toBe(requestsBefore);
            if (stopped) expect(h.requests.length).toBe(stoppedAt);
            if (event.type !== 'respond') expect(h.updates.length + h.errors.length).toBe(before);
          }
        } finally {
          h.polling.stop();
        }
      }),
      { numRuns: 100 },
    );
  });
});
