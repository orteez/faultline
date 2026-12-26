import { describe, expect, it } from "vitest";
import {
  Action,
  DEFAULT_KEYBINDS,
  formatKeyCode,
  KEYBIND_STORAGE_KEY,
  type KeyValueStore,
  loadKeybinds,
  REBINDABLE_ACTIONS,
  rebindAction,
  saveKeybinds,
} from "../src/input/keybinds.ts";
import {
  DEFAULT_CLIENT_SETTINGS,
  loadClientSettings,
  SETTINGS_STORAGE_KEY,
  saveClientSettings,
} from "../src/ui/settings-panel.ts";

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

describe("formatKeyCode", () => {
  it("formats common key codes into concise labels", () => {
    expect(formatKeyCode("KeyR")).toBe("R");
    expect(formatKeyCode("Digit1")).toBe("1");
    expect(formatKeyCode("Numpad4")).toBe("Num 4");
    expect(formatKeyCode("Backquote")).toBe("`");
    expect(formatKeyCode("Escape")).toBe("Esc");
    expect(formatKeyCode("Space")).toBe("Space");
    expect(formatKeyCode("ArrowUp")).toBe("↑");
    expect(formatKeyCode("")).toBe("Unbound");
    expect(formatKeyCode("F5")).toBe("F5");
  });
});

describe("rebindAction", () => {
  it("moves an action to a new key and clears any conflicting binding", () => {
    const original = { ...DEFAULT_KEYBINDS };
    const updated = rebindAction(original, Action.TerraformRaise, "KeyH");

    expect(updated.KeyH).toBe(Action.TerraformRaise);
    expect(updated.KeyR).toBeUndefined();
    // Conflict cleared: Stop no longer bound to KeyH.
    expect(Object.values(updated)).not.toContain(Action.Stop);
    // Input object was not mutated.
    expect(original.KeyR).toBe(Action.TerraformRaise);
    expect(original.KeyH).toBe(Action.Stop);
  });

  it("ignores Action.None or empty key codes and removes duplicate bindings for the same action", () => {
    const dup = { KeyR: Action.TerraformRaise, KeyZ: Action.TerraformRaise, KeyH: Action.Stop };
    const moved = rebindAction(dup, Action.TerraformRaise, "KeyX");
    expect(moved).toEqual({ KeyH: Action.Stop, KeyX: Action.TerraformRaise });

    expect(rebindAction(DEFAULT_KEYBINDS, Action.None, "KeyX")).toEqual(DEFAULT_KEYBINDS);
    expect(rebindAction(DEFAULT_KEYBINDS, Action.Stop, "")).toEqual(DEFAULT_KEYBINDS);
  });

  it("covers all expected rebindable actions", () => {
    expect(REBINDABLE_ACTIONS.map((a) => a.action)).toEqual([
      Action.SelectArmy,
      Action.Stop,
      Action.AttackMove,
      Action.TerraformRaise,
      Action.TerraformLower,
      Action.TerraformRamp,
      Action.Cancel,
    ]);
  });
});

describe("keybind persistence", () => {
  it("round-trips valid keybinds and preserves cleared conflicts", () => {
    const store = memoryStore();
    const updated = rebindAction(DEFAULT_KEYBINDS, Action.TerraformRaise, "KeyH");
    saveKeybinds(updated, store);
    expect(store.data.has(KEYBIND_STORAGE_KEY)).toBe(true);
    expect(loadKeybinds(store)).toEqual(updated);
  });

  it("validates saved action values and rejects invalid entries", () => {
    const store = memoryStore({
      [KEYBIND_STORAGE_KEY]: JSON.stringify({
        KeyZ: Action.TerraformRaise,
        KeyBad1: 999,
        KeyBad2: Action.None,
        KeyBad3: Action.Group,
        KeyBad4: "Stop",
        __proto__: Action.Stop,
      }),
    });
    expect(loadKeybinds(store)).toEqual({ KeyZ: Action.TerraformRaise });

    const allInvalid = memoryStore({ [KEYBIND_STORAGE_KEY]: JSON.stringify({ KeyA: 999 }) });
    expect(loadKeybinds(allInvalid)).toEqual(DEFAULT_KEYBINDS);

    const corrupt = memoryStore({ [KEYBIND_STORAGE_KEY]: "not-json" });
    expect(loadKeybinds(corrupt)).toEqual(DEFAULT_KEYBINDS);
  });

  it("handles throwing storage safely", () => {
    const broken: KeyValueStore = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadKeybinds(broken)).toEqual(DEFAULT_KEYBINDS);
    expect(() => saveKeybinds(DEFAULT_KEYBINDS, broken)).not.toThrow();
  });
});

describe("client settings persistence", () => {
  it("round-trips valid settings", () => {
    const store = memoryStore();
    const custom = {
      teamPalette: "deuteranopia" as const,
      masterVolume: 0.45,
      sfxVolume: 0.9,
      ambientVolume: 0.2,
      muted: true,
      reducedMotion: true,
      tutorialEnabled: false,
      quality: "med" as const,
      shadows: "low" as const,
    };
    saveClientSettings(custom, store);
    expect(store.data.has(SETTINGS_STORAGE_KEY)).toBe(true);
    expect(loadClientSettings(store)).toEqual(custom);
  });

  it("validates palettes, booleans, and clamps volumes", () => {
    const store = memoryStore({
      [SETTINGS_STORAGE_KEY]: JSON.stringify({
        teamPalette: "invalid-palette",
        masterVolume: 2.2,
        sfxVolume: -0.5,
        muted: "yes",
        reducedMotion: true,
        tutorialEnabled: 0,
        quality: "ultra",
        shadows: "ultra",
      }),
    });
    expect(loadClientSettings(store)).toEqual({
      teamPalette: "default",
      masterVolume: 1,
      sfxVolume: 0,
      ambientVolume: 0.6,
      muted: false,
      reducedMotion: true,
      tutorialEnabled: true,
      quality: "auto",
      shadows: "auto",
    });

    const corrupt = memoryStore({ [SETTINGS_STORAGE_KEY]: "[1,2,3]" });
    expect(loadClientSettings(corrupt)).toEqual(DEFAULT_CLIENT_SETTINGS);

    const nonFinite = memoryStore();
    saveClientSettings(
      {
        ...DEFAULT_CLIENT_SETTINGS,
        masterVolume: Number.NaN,
        sfxVolume: Number.POSITIVE_INFINITY,
      },
      nonFinite,
    );
    expect(loadClientSettings(nonFinite)).toEqual(DEFAULT_CLIENT_SETTINGS);
  });

  it("handles throwing storage safely", () => {
    const broken: KeyValueStore = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(loadClientSettings(broken)).toEqual(DEFAULT_CLIENT_SETTINGS);
    expect(() => saveClientSettings({ ...DEFAULT_CLIENT_SETTINGS }, broken)).not.toThrow();
  });
});

describe("the Quality setting (ADR-0040 §5)", () => {
  it.each(["off", "low", "high", "auto"] as const)(
    "reads a file saved before it as Auto, keeping shadows %s",
    (shadows) => {
      const store = memoryStore({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ shadows, muted: true }) });
      expect(loadClientSettings(store)).toEqual({ ...DEFAULT_CLIENT_SETTINGS, shadows, muted: true });
      expect(DEFAULT_CLIENT_SETTINGS.quality).toBe("auto");
    },
  );
});
