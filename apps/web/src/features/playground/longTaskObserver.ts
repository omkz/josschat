/**
 * Long Tasks API observer for the Diagnostics_Collector (M4.3 Requirement 1.2).
 *
 * Feature-detected: without `PerformanceObserver` support for `"longtask"`
 * the sink is told so and `longTasks` stays "not measured", never 0. Only the
 * entry duration is forwarded; attribution and URLs are never read.
 */

export interface LongTaskSink {
  setLongTasksSupported(supported: boolean): void;
  recordLongTask(durationMs: number): void;
}

/** The subset of the `PerformanceObserver` constructor this module uses. */
export interface LongTaskObserverConstructor {
  new (callback: (list: { getEntries(): readonly { readonly duration: number }[] }) => void): {
    observe(options: { type: string; buffered?: boolean }): void;
    disconnect(): void;
  };
  readonly supportedEntryTypes?: readonly string[];
}

/** Starts observing and returns the disconnect function. Never throws. */
export function observeLongTasks(sink: LongTaskSink, Observer: LongTaskObserverConstructor | undefined): () => void {
  const supported = typeof Observer === "function" && (Observer.supportedEntryTypes ?? []).includes("longtask");
  if (!supported) {
    sink.setLongTasksSupported(false);
    return () => undefined;
  }
  try {
    const observer = new Observer((list) => {
      for (const entry of list.getEntries()) sink.recordLongTask(entry.duration);
    });
    observer.observe({ type: "longtask" });
    sink.setLongTasksSupported(true);
    let connected = true;
    return () => {
      if (!connected) return;
      connected = false;
      observer.disconnect();
      sink.setLongTasksSupported(false);
    };
  } catch {
    sink.setLongTasksSupported(false);
    return () => undefined;
  }
}
