import { describe, expect, it } from "vitest";
import { observeLongTasks, type LongTaskObserverConstructor, type LongTaskSink } from "./longTaskObserver";

function createSink() {
  const calls = { supported: [] as boolean[], durations: [] as number[] };
  const sink: LongTaskSink = {
    setLongTasksSupported: (supported) => calls.supported.push(supported),
    recordLongTask: (durationMs) => calls.durations.push(durationMs),
  };
  return { sink, calls };
}

function fakeObserver(supportedEntryTypes: readonly string[]) {
  const state = { observed: [] as string[], disconnected: 0, emit: (_durations: number[]) => undefined as void };
  const Observer = class {
    constructor(callback: (list: { getEntries(): readonly { duration: number }[] }) => void) {
      state.emit = (durations) => callback({ getEntries: () => durations.map((duration) => ({ duration })) });
    }
    observe(options: { type: string }) {
      state.observed.push(options.type);
    }
    disconnect() {
      state.disconnected += 1;
    }
    static readonly supportedEntryTypes = supportedEntryTypes;
  } as unknown as LongTaskObserverConstructor;
  return { Observer, state };
}

describe("observeLongTasks", () => {
  it("forwards entry durations and disconnects once", () => {
    const { sink, calls } = createSink();
    const { Observer, state } = fakeObserver(["longtask", "mark"]);
    const disconnect = observeLongTasks(sink, Observer);
    expect(state.observed).toEqual(["longtask"]);
    expect(calls.supported).toEqual([true]);
    state.emit([62, 140]);
    expect(calls.durations).toEqual([62, 140]);
    disconnect();
    disconnect();
    expect(state.disconnected).toBe(1);
    expect(calls.supported).toEqual([true, false]);
  });

  it("reports unsupported without an observer or without the longtask entry type", () => {
    const missing = createSink();
    observeLongTasks(missing.sink, undefined);
    expect(missing.calls.supported).toEqual([false]);
    const noLongTask = createSink();
    const { Observer, state } = fakeObserver(["mark"]);
    observeLongTasks(noLongTask.sink, Observer);
    expect(noLongTask.calls.supported).toEqual([false]);
    expect(state.observed).toEqual([]);
  });
});
