import { describe, expect, it } from "vitest";
import type { EffectVisual } from "../../engines/render/effectVisual";
import { createEffectVisualSwitcher, guardEffectVisual } from "./effectVisuals";
import { DEFAULT_FACE_FILTER, FACE_FILTER_DEFINITIONS, FACE_FILTER_IDS, isFaceFilterId, type FaceFilterId } from "./faceFilters";

describe("Face_Filter registry (M5.1 Requirement 1)", () => {
  it("has unique ids keyed by their own id, Off first, Sunglasses registered, Off by default", () => {
    expect(new Set(FACE_FILTER_IDS).size).toBe(FACE_FILTER_IDS.length);
    expect(FACE_FILTER_IDS[0]).toBe("off");
    expect(FACE_FILTER_IDS).toContain("sunglasses");
    for (const id of FACE_FILTER_IDS) expect(FACE_FILTER_DEFINITIONS[id].id).toBe(id);
    expect(Object.keys(FACE_FILTER_DEFINITIONS).sort()).toEqual([...FACE_FILTER_IDS].sort());
    expect(DEFAULT_FACE_FILTER).toBe("off");
    expect(isFaceFilterId("sunglasses")).toBe(true);
    expect(isFaceFilterId("toString")).toBe(false);
    expect(Object.isFrozen(FACE_FILTER_DEFINITIONS)).toBe(true);
  });
});

/** Render stand-in that behaves like the engine: `init` on add, `update` per frame, `dispose` on remove. */
function createRender() {
  const visuals = new Map<string, EffectVisual>();
  const context = {} as never;
  return {
    visuals,
    addEffectVisual(visual: EffectVisual) {
      if (visuals.has(visual.id)) throw new Error("duplicate");
      visual.init(context);
      visuals.set(visual.id, visual);
    },
    removeEffectVisual(id: string) {
      const visual = visuals.get(id);
      if (!visual) return false;
      visuals.delete(id);
      visual.dispose();
      return true;
    },
    frame() {
      for (const visual of visuals.values()) visual.update({} as never, 16, context);
    },
  };
}

function fakeVisual(id: string, behavior: { throwOn?: "init" | "update" } = {}) {
  const calls: string[] = [];
  const visual: EffectVisual = {
    id,
    init: () => {
      calls.push("init");
      if (behavior.throwOn === "init") throw new Error("init failed");
    },
    update: () => {
      calls.push("update");
      if (behavior.throwOn === "update") throw new Error("update failed");
    },
    recreate: () => calls.push("recreate"),
    dispose: () => calls.push("dispose"),
  };
  return { visual, calls };
}

describe("isolated filter switcher (M5.1 failure isolation)", () => {
  it("switches filter visuals by a FaceFilterId key", () => {
    const render = createRender();
    const glasses = fakeVisual("sunglasses");
    const switcher = createEffectVisualSwitcher<FaceFilterId>(render, { off: [], sunglasses: [() => glasses.visual] }, () => undefined, { isolate: true });
    switcher.activate("sunglasses");
    expect([...render.visuals.keys()]).toEqual(["sunglasses"]);
    switcher.activate("off");
    expect(render.visuals.size).toBe(0);
    expect(glasses.calls).toEqual(["init", "dispose"]);
  });

  it("removes a visual whose update throws, reports once and never throws into the frame", () => {
    const render = createRender();
    const failing = fakeVisual("sunglasses", { throwOn: "update" });
    const errors: unknown[] = [];
    const switcher = createEffectVisualSwitcher<FaceFilterId>(render, { off: [], sunglasses: [() => failing.visual] }, (e) => errors.push(e), { isolate: true });
    switcher.activate("sunglasses");
    expect(() => render.frame()).not.toThrow();
    expect(() => render.frame()).not.toThrow();
    expect(errors).toHaveLength(1);
    expect(render.visuals.size).toBe(0);
    expect(failing.calls).toEqual(["init", "update", "dispose"]);
    // Re-activating the same id after Off is the retry path.
    const switched = createEffectVisualSwitcher<FaceFilterId>(render, { off: [], sunglasses: [() => fakeVisual("sunglasses").visual] }, () => undefined, { isolate: true });
    switched.activate("sunglasses");
    expect(render.visuals.size).toBe(1);
  });

  it("removes a visual whose init throws and reports it", () => {
    const render = createRender();
    const failing = fakeVisual("sunglasses", { throwOn: "init" });
    const errors: unknown[] = [];
    const switcher = createEffectVisualSwitcher<FaceFilterId>(render, { off: [], sunglasses: [() => failing.visual] }, (e) => errors.push(e), { isolate: true });
    expect(() => switcher.activate("sunglasses")).not.toThrow();
    expect(errors).toHaveLength(1);
    expect(render.visuals.size).toBe(0);
  });

  it("guard: dispose never throws and a failed visual stays inert", () => {
    const throwing: EffectVisual = {
      id: "x",
      init: () => undefined,
      update: () => {
        throw new Error("boom");
      },
      recreate: () => undefined,
      dispose: () => {
        throw new Error("dispose failed");
      },
    };
    const failures: unknown[] = [];
    const guarded = guardEffectVisual(throwing, (e) => failures.push(e));
    expect(() => guarded.dispose()).not.toThrow();
    expect(() => guarded.update({} as never, 16, {} as never)).not.toThrow();
    expect(() => guarded.update({} as never, 16, {} as never)).not.toThrow();
    expect(failures).toHaveLength(1);
    expect(guarded.failed).toBe(true);
  });
});
