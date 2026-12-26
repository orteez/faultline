/**
 * Key bindings for selection / orders (FL-030) and rebinding persistence helpers.
 * Camera pan keys (WASD / arrows, Q/E rotate) live in camera.ts.
 * Bindings use `KeyboardEvent.code` so they follow physical keys on any layout.
 */

export const Action = {
  None: 0,
  /** Recall group N (payload = N); Ctrl = assign, Shift = add. */
  Group: 1,
  SelectArmy: 2,
  Stop: 3,
  TerraformRaise: 4,
  TerraformLower: 5,
  TerraformRamp: 6,
  Cancel: 7,
  AttackMove: 8,
} as const;
export type Action = (typeof Action)[keyof typeof Action];

export interface KeyAction {
  action: Action;
  /** Control-group number for Action.Group. */
  group: number;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RebindableActionMeta {
  readonly action: Action;
  readonly label: string;
  readonly defaultCode: string;
}

export const KEYBIND_STORAGE_KEY = "faultline.keybinds.v1";

export const DEFAULT_KEYBINDS: Readonly<Record<string, Action>> = {
  Backquote: Action.SelectArmy,
  KeyH: Action.Stop,
  KeyR: Action.TerraformRaise,
  KeyL: Action.TerraformLower,
  KeyT: Action.TerraformRamp,
  KeyF: Action.AttackMove,
  Escape: Action.Cancel,
};

export const REBINDABLE_ACTIONS: readonly RebindableActionMeta[] = [
  { action: Action.SelectArmy, label: "Select Army", defaultCode: "Backquote" },
  { action: Action.Stop, label: "Stop Units", defaultCode: "KeyH" },
  { action: Action.AttackMove, label: "Attack-Move", defaultCode: "KeyF" },
  { action: Action.TerraformRaise, label: "Raise Terrain", defaultCode: "KeyR" },
  { action: Action.TerraformLower, label: "Lower Terrain", defaultCode: "KeyL" },
  { action: Action.TerraformRamp, label: "Build Ramp", defaultCode: "KeyT" },
  { action: Action.Cancel, label: "Cancel / Exit Mode", defaultCode: "Escape" },
];

const REBINDABLE_ACTION_SET: ReadonlySet<number> = new Set(REBINDABLE_ACTIONS.map((entry) => entry.action));

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const KEY_CODE_LABELS: Readonly<Record<string, string>> = {
  Backquote: "`",
  Escape: "Esc",
  Space: "Space",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Del",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  ControlLeft: "Ctrl",
  ControlRight: "Ctrl",
  AltLeft: "Alt",
  AltRight: "Alt",
  MetaLeft: "Meta",
  MetaRight: "Meta",
};

function defaultStorage(): KeyValueStore | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) return null;
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Formats a `KeyboardEvent.code` into a compact player-facing keycap label. */
export function formatKeyCode(code: string): string {
  if (!code) return "Unbound";
  const mapped = KEY_CODE_LABELS[code];
  if (mapped !== undefined) return mapped;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return `Num ${code.slice(6)}`;
  return code;
}

/**
 * Returns a new keybind table with `action` moved to `newCode`.
 * Removes any previous binding(s) for `action` and clears any conflicting action on `newCode`.
 */
export function rebindAction(
  binds: Readonly<Record<string, Action>>,
  action: Action,
  newCode: string,
): Record<string, Action> {
  if (action === Action.None || !newCode || FORBIDDEN_KEYS.has(newCode)) {
    return { ...binds };
  }
  const next: Record<string, Action> = {};
  for (const [code, boundAction] of Object.entries(binds)) {
    if (boundAction === action || code === newCode || FORBIDDEN_KEYS.has(code)) continue;
    next[code] = boundAction;
  }
  next[newCode] = action;
  return next;
}

/** Loads and validates persisted keybinds from storage, falling back to `DEFAULT_KEYBINDS`. */
export function loadKeybinds(store?: KeyValueStore): Record<string, Action> {
  const target = store ?? defaultStorage();
  if (!target) return { ...DEFAULT_KEYBINDS };
  try {
    const raw = target.getItem(KEYBIND_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_KEYBINDS };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ...DEFAULT_KEYBINDS };
    }
    const result: Record<string, Action> = {};
    let validCount = 0;
    for (const [code, value] of Object.entries(parsed)) {
      if (!code || FORBIDDEN_KEYS.has(code)) continue;
      if (typeof value === "number" && REBINDABLE_ACTION_SET.has(value)) {
        result[code] = value as Action;
        validCount++;
      }
    }
    return validCount > 0 ? result : { ...DEFAULT_KEYBINDS };
  } catch {
    return { ...DEFAULT_KEYBINDS };
  }
}

/** Persists keybinds to storage without throwing in restricted/SSR environments. */
export function saveKeybinds(binds: Readonly<Record<string, Action>>, store?: KeyValueStore): void {
  const target = store ?? defaultStorage();
  if (!target) return;
  try {
    target.setItem(KEYBIND_STORAGE_KEY, JSON.stringify(binds));
  } catch {
    // Ignore storage quota or security errors.
  }
}

/** Maps a KeyboardEvent.code to an action. Digit1–9 and Numpad1–9 are control groups. */
export function keyAction(code: string, binds: Readonly<Record<string, Action>> = DEFAULT_KEYBINDS): KeyAction {
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(code);
  if (m) return { action: Action.Group, group: Number(m[1]) };
  return { action: binds[code] ?? Action.None, group: 0 };
}

/** Control-group verb from modifiers: Ctrl/Cmd = assign, Shift = add, none = recall. */
export const GroupVerb = { Recall: 0, Assign: 1, Add: 2 } as const;
export type GroupVerb = (typeof GroupVerb)[keyof typeof GroupVerb];

export function groupVerb(mods: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): GroupVerb {
  if (mods.ctrlKey || mods.metaKey) return GroupVerb.Assign;
  if (mods.shiftKey) return GroupVerb.Add;
  return GroupVerb.Recall;
}

/** Attack-move modifier for right-click orders (WASD owns `A`, so attack-move is Ctrl+right-click). */
export function isAttackMoveModifier(mods: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return mods.ctrlKey || mods.metaKey;
}
