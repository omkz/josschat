/**
 * Full-run sample series for the dev-only Benchmark_Runner (M4.3 design
 * "Benchmark_Runner": Samples).
 *
 * Every event of the measurement period is kept; no fixed sample rate is
 * assumed. A series starts with the capacity the caller expects and doubles
 * when full, so no sample is ever dropped. Growth is counted and reported.
 */

export interface Series {
  readonly count: number;
  /** How many times the buffers doubled. */
  readonly growths: number;
  push(time: number, value: number): void;
  /** Values in insertion order (a view; copy before sorting). */
  values(): Float64Array;
  /** Values whose time is in `[from, to)`, as a new array. */
  valuesBetween(from: number, to: number): Float64Array;
}

export function createSeries(initialCapacity: number): Series {
  let capacity = Math.max(16, Math.ceil(initialCapacity));
  let times = new Float64Array(capacity);
  let values = new Float64Array(capacity);
  let count = 0;
  let growths = 0;
  return {
    get count() {
      return count;
    },
    get growths() {
      return growths;
    },
    push(time, value) {
      if (count === capacity) {
        capacity *= 2;
        const nextTimes = new Float64Array(capacity);
        const nextValues = new Float64Array(capacity);
        nextTimes.set(times);
        nextValues.set(values);
        times = nextTimes;
        values = nextValues;
        growths += 1;
      }
      times[count] = time;
      values[count] = value;
      count += 1;
    },
    values: () => values.subarray(0, count),
    valuesBetween(from, to) {
      const out: number[] = [];
      for (let i = 0; i < count; i++) {
        const t = times[i]!;
        if (t >= from && t < to) out.push(values[i]!);
      }
      return Float64Array.from(out);
    },
  };
}

/** Percentiles from fewer samples than this are reported as `null`. */
export const MIN_PERCENTILE_SAMPLES = 20;

export interface Summary {
  readonly count: number;
  readonly mean: number | null;
  readonly p50: number | null;
  readonly p95: number | null;
  readonly max: number | null;
}

/** Nearest-rank percentile of an ascending array: the smallest value with at least `p` of the samples at or below it. */
export function percentile(sorted: ArrayLike<number>, p: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  const rank = Math.min(n, Math.max(1, Math.ceil(p * n)));
  return sorted[rank - 1]!;
}

/** Count, mean, p50, p95 and max of the full sample set. Percentiles need `MIN_PERCENTILE_SAMPLES`. */
export function summarize(values: ArrayLike<number>): Summary {
  const n = values.length;
  if (n === 0) return { count: 0, mean: null, p50: null, p95: null, max: null };
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (let i = 0; i < n; i++) sum += sorted[i]!;
  const enough = n >= MIN_PERCENTILE_SAMPLES;
  return {
    count: n,
    mean: sum / n,
    p50: enough ? percentile(sorted, 0.5) : null,
    p95: enough ? percentile(sorted, 0.95) : null,
    max: sorted[n - 1]!,
  };
}

export interface RateSummary {
  /** Events per second over the whole measurement period. */
  readonly mean: number | null;
  /** Median and minimum of the per-second counts (full seconds only). */
  readonly p50: number | null;
  readonly min: number | null;
  readonly seconds: number;
}

/** Summarizes per-second event counts; `total` and `durationMs` give the overall mean. */
export function summarizeRate(perSecond: ArrayLike<number>, total: number, durationMs: number): RateSummary {
  const seconds = perSecond.length;
  const mean = durationMs > 0 ? (total * 1000) / durationMs : null;
  if (seconds === 0) return { mean, p50: null, min: null, seconds };
  const sorted = Float64Array.from(perSecond).sort();
  return { mean, p50: percentile(sorted, 0.5), min: sorted[0]!, seconds };
}
