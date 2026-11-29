/**
 * Bounded sample collection for spike measurements (Requirement 16.2).
 * Summaries are computed only from recorded samples; an empty collection
 * summarizes to `null`, never to a placeholder number.
 */

export interface SampleSummary {
  readonly count: number;
  readonly mean: number;
  readonly p50: number;
  readonly p95: number;
  readonly min: number;
  readonly max: number;
}

export interface SampleCollector {
  /** Adds a finite sample; non-finite values are ignored. Oldest samples drop once full. */
  add(value: number): void;
  readonly size: number;
  summarize(): SampleSummary | null;
}

/** Default capacity: 60 s at 120 samples/s. */
export const DEFAULT_SAMPLE_CAPACITY = 7200;

/** Nearest-rank percentile of an ascending array. `fraction` in [0, 1]. */
export function nearestRankPercentile(sortedAscending: readonly number[], fraction: number): number {
  const n = sortedAscending.length;
  if (n === 0) throw new RangeError("percentile of an empty sample");
  const rank = Math.min(n, Math.max(1, Math.ceil(fraction * n)));
  return sortedAscending[rank - 1] as number;
}

export function createSampleCollector(capacity = DEFAULT_SAMPLE_CAPACITY): SampleCollector {
  if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity must be a positive integer");
  const buffer = new Float64Array(capacity);
  let next = 0;
  let size = 0;

  return {
    add(value) {
      if (!Number.isFinite(value)) return;
      buffer[next] = value;
      next = (next + 1) % capacity;
      if (size < capacity) size++;
    },
    get size() {
      return size;
    },
    summarize() {
      if (size === 0) return null;
      const values = Array.from(buffer.subarray(0, size)).sort((a, b) => a - b);
      let sum = 0;
      for (const value of values) sum += value;
      return {
        count: size,
        mean: sum / size,
        p50: nearestRankPercentile(values, 0.5),
        p95: nearestRankPercentile(values, 0.95),
        min: values[0] as number,
        max: values[size - 1] as number,
      };
    },
  };
}
