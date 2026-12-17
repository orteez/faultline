/**
 * Default key bindings for selection / orders (FL-030). Camera pan keys (WASD / arrows, Q/E rotate)
 * live in camera.ts. Bindings use `KeyboardEvent.code` so they follow physical keys on any layout.
 * Rebinding UI is a later ticket; this table is the single place to change defaults.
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
} as const;
export type Action = (typeof Action)[keyof typeof Action];

export interface KeyAction {
  action: Action;
  /** Control-group number for Action.Group. */
  group: number;
}

export const DEFAULT_KEYBINDS: Readonly<Record<string, Action>> = {
  Backquote: Action.SelectArmy,
  KeyH: Action.Stop,
  KeyR: Action.TerraformRaise,
  KeyL: Action.TerraformLower,
  KeyT: Action.TerraformRamp,
  Escape: Action.Cancel,
};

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
