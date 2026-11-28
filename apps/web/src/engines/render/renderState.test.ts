import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canIssueGLCalls,
  nextRenderEngineState,
  type RenderEngineEvent,
  type RenderEngineState,
} from "./renderState";

const STATES: readonly RenderEngineState[] = ["uninitialized", "ready", "context-lost", "error", "disposed"];
const EVENTS: readonly RenderEngineEvent[] = [
  "initSucceeded",
  "initFailed",
  "contextLost",
  "contextRestored",
  "restoreFailed",
  "dispose",
];

describe("nextRenderEngineState", () => {
  it("follows the context loss and restore path", () => {
    let state = nextRenderEngineState("uninitialized", "initSucceeded");
    expect(state).toBe("ready");
    state = nextRenderEngineState(state, "contextLost");
    expect(state).toBe("context-lost");
    expect(canIssueGLCalls(state)).toBe(false);
    state = nextRenderEngineState(state, "contextRestored");
    expect(state).toBe("ready");
    expect(canIssueGLCalls(state)).toBe(true);
  });

  it("reports a failed restore as error, recoverable by a late restore or a retried init", () => {
    expect(nextRenderEngineState("context-lost", "restoreFailed")).toBe("error");
    expect(nextRenderEngineState("error", "contextRestored")).toBe("ready");
    expect(nextRenderEngineState("error", "initSucceeded")).toBe("ready");
  });

  it("ignores events that do not apply", () => {
    expect(nextRenderEngineState("uninitialized", "contextLost")).toBe("uninitialized");
    expect(nextRenderEngineState("ready", "contextRestored")).toBe("ready");
    expect(nextRenderEngineState("ready", "initFailed")).toBe("ready");
    expect(nextRenderEngineState("context-lost", "initSucceeded")).toBe("context-lost");
  });

  it("allows dispose from every state and keeps disposed terminal", () => {
    for (const state of STATES) expect(nextRenderEngineState(state, "dispose")).toBe("disposed");
    for (const event of EVENTS) expect(nextRenderEngineState("disposed", event)).toBe("disposed");
  });

  /**
   * Invariant: after any event sequence, GL calls are allowed only in `ready`,
   * and `ready` is reachable only through a successful init or restore.
   * **Validates: Requirements 6.8, 6.9**
   */
  it("enters ready only through initSucceeded or contextRestored", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...EVENTS), { maxLength: 30 }), (events) => {
        let state: RenderEngineState = "uninitialized";
        for (const event of events) {
          const next = nextRenderEngineState(state, event);
          if (next === "ready" && state !== "ready") {
            expect(["initSucceeded", "contextRestored"]).toContain(event);
          }
          if (state === "disposed") expect(next).toBe("disposed");
          state = next;
        }
        expect(canIssueGLCalls(state)).toBe(state === "ready");
      }),
    );
  });
});
