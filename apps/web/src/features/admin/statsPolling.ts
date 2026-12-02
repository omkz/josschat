/**
 * DOM-free polling lifecycle for the Statistics_Panel (Requirements 4.4 to 4.7, 4.10).
 *
 * - Fetches immediately, then every `intervalMs` (default 10 s).
 * - One AbortController per request; never more than one request in flight
 *   (interval tick, visibility resume and manual refresh included).
 * - Hidden tab: clears the timer and aborts the in-flight request.
 *   Visible tab: fetches immediately and restarts the interval.
 * - `stop()` clears the timer, aborts in-flight work and detaches the listener.
 * - An aborted request calls neither `onUpdate` nor `onError`; a late response
 *   of an aborted request is ignored.
 */
import type { AdminFailure, DashboardStats } from './adminClient';

export type FetchStatsResult = { readonly kind: 'ok'; readonly stats: DashboardStats } | AdminFailure;

export interface StatsPollingDeps {
  readonly fetchStats: (signal: AbortSignal) => Promise<FetchStatsResult>;
  readonly onUpdate: (stats: DashboardStats, fetchedAt: Date) => void;
  /** Called for any failed (not aborted) request. The failure lets the caller end the session view on 401/403. */
  readonly onError: (failure?: AdminFailure) => void;
  readonly isHidden: () => boolean;
  /** Subscribes to visibility changes; returns the unsubscribe function. */
  readonly onVisibilityChange: (callback: () => void) => () => void;
  readonly intervalMs?: number;
  readonly now?: () => number;
}

export interface StatsPolling {
  /** Starts a request unless one is in flight, the tab is hidden or polling is stopped. Returns whether one started. */
  refresh(): boolean;
  stop(): void;
}

export const STATS_INTERVAL_MS = 10_000;

export function startStatsPolling(deps: StatsPollingDeps): StatsPolling {
  const intervalMs = deps.intervalMs ?? STATS_INTERVAL_MS;
  const now = deps.now ?? Date.now;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: AbortController | null = null;

  function clearTimer(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function abortInFlight(): void {
    const controller = inFlight;
    inFlight = null;
    controller?.abort();
  }

  function request(): boolean {
    if (stopped || inFlight !== null || deps.isHidden()) return false;
    const controller = new AbortController();
    inFlight = controller;
    let promise: Promise<FetchStatsResult>;
    try {
      promise = deps.fetchStats(controller.signal);
    } catch {
      promise = Promise.resolve({ kind: 'network-error' });
    }
    void promise.then(
      (result) => settle(controller, result),
      () => settle(controller, { kind: 'network-error' }),
    );
    return true;
  }

  function settle(controller: AbortController, result: FetchStatsResult): void {
    if (controller.signal.aborted || inFlight !== controller) return;
    inFlight = null;
    if (result.kind === 'ok') deps.onUpdate(result.stats, new Date(now()));
    else deps.onError(result);
  }

  function startTimer(): void {
    clearTimer();
    timer = setInterval(() => {
      request();
    }, intervalMs);
  }

  const unsubscribe = deps.onVisibilityChange(() => {
    if (stopped) return;
    if (deps.isHidden()) {
      clearTimer();
      abortInFlight();
    } else {
      request();
      startTimer();
    }
  });

  if (!deps.isHidden()) {
    request();
    startTimer();
  }

  return {
    refresh: request,
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearTimer();
      abortInFlight();
      unsubscribe();
    },
  };
}
