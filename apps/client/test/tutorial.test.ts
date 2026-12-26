import { describe, expect, it } from "vitest";
import type { KeyValueStore } from "../src/input/keybinds.ts";
import {
  completeTutorialStep,
  createDefaultTutorialState,
  loadTutorialState,
  nextTutorialStep,
  saveTutorialState,
  TUTORIAL_STEPS,
  TUTORIAL_STORAGE_KEY,
  type TutorialState,
} from "../src/ui/tutorial.ts";

function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe("tutorial steps", () => {
  it("contains all 6 ordered steps and keeps each hint <= 12 words", () => {
    expect(TUTORIAL_STEPS.map((s) => s.id)).toEqual(["select", "move", "build", "train", "terraform", "power"]);
    for (const step of TUTORIAL_STEPS) {
      const words = step.hint.trim().split(/\s+/);
      expect(words.length, `${step.id}: "${step.hint}"`).toBeLessThanOrEqual(12);
    }
  });
});

describe("tutorial state progression", () => {
  it("advances cleanly through all 6 steps and hides once complete", () => {
    let state = createDefaultTutorialState(true);
    expect(nextTutorialStep(state)?.id).toBe("select");

    for (const step of TUTORIAL_STEPS) {
      expect(nextTutorialStep(state)?.id).toBe(step.id);
      state = completeTutorialStep(state, step.id);
      // Completing the same step twice is idempotent.
      expect(completeTutorialStep(state, step.id)).toBe(state);
    }
    expect(nextTutorialStep(state)).toBeNull();
  });

  it("handles out-of-order completion, dismiss/skip, and enable toggle", () => {
    let state = createDefaultTutorialState(true);
    state = completeTutorialStep(state, "select");
    state = completeTutorialStep(state, "terraform");
    expect(nextTutorialStep(state)?.id).toBe("move");

    const dismissed: TutorialState = { ...state, dismissed: true };
    expect(nextTutorialStep(dismissed)).toBeNull();

    const disabled: TutorialState = { ...state, enabled: false };
    expect(nextTutorialStep(disabled)).toBeNull();

    const reEnabled: TutorialState = { ...state, dismissed: false, enabled: true };
    expect(nextTutorialStep(reEnabled)?.id).toBe("move");
  });
});

describe("tutorial persistence", () => {
  it("saves and loads state cleanly and deduplicates/validates entries", () => {
    const store = memoryStore();
    const state: TutorialState = { completed: ["select", "move"], dismissed: false, enabled: true };
    saveTutorialState(state, store);
    expect(store.data.has(TUTORIAL_STORAGE_KEY)).toBe(true);
    expect(loadTutorialState(store)).toEqual(state);

    const messy = memoryStore({
      [TUTORIAL_STORAGE_KEY]: JSON.stringify({
        completed: ["select", "bogus", "select", 42, "power"],
        dismissed: true,
        enabled: "nope",
      }),
    });
    expect(loadTutorialState(messy)).toEqual({
      completed: ["select", "power"],
      dismissed: true,
      enabled: true,
    });
  });

  it("falls back to defaults on corrupt JSON or throwing storage", () => {
    const corrupt = memoryStore({ [TUTORIAL_STORAGE_KEY]: "{not-json" });
    expect(loadTutorialState(corrupt)).toEqual(createDefaultTutorialState(true));

    const broken: KeyValueStore = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadTutorialState(broken)).toEqual(createDefaultTutorialState(true));
    expect(() => saveTutorialState(createDefaultTutorialState(true), broken)).not.toThrow();
  });
});
