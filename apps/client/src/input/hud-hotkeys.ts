/**
 * Keys for the command card: Z X C V cast powers, B and G open the Build and Train menus, and while a menu
 * is open 1–9 press its buttons (U upgrades). Digits are control groups the rest of the time.
 */
export type HudMenu = "off" | "build" | "train";

export type HudKey =
  | { type: "power"; slot: number }
  | { type: "menu"; menu: HudMenu }
  | { type: "item"; index: number }
  | { type: "upgrade" };

export const POWER_KEYS: readonly string[] = ["Z", "X", "C", "V"];
const POWER_CODES: readonly string[] = ["KeyZ", "KeyX", "KeyC", "KeyV"];

/** What a `KeyboardEvent.code` does on the command card with `menu` open, or null when it is not ours. */
export function hudKey(code: string, menu: HudMenu): HudKey | null {
  const slot = POWER_CODES.indexOf(code);
  if (slot >= 0) return { type: "power", slot };
  if (code === "KeyB") return { type: "menu", menu: menu === "build" ? "off" : "build" };
  if (code === "KeyG") return { type: "menu", menu: menu === "train" ? "off" : "train" };
  if (menu === "off") return null;
  if (code === "Escape") return { type: "menu", menu: "off" };
  if (code === "KeyU") return menu === "build" ? { type: "upgrade" } : null;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(code);
  return digit ? { type: "item", index: Number(digit[1]) - 1 } : null;
}
