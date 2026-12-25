/**
 * Player names. They are untrusted text from other players: clean them here, and show them with `textContent` only.
 */
import type { StorageLike } from "./relay-client.ts";

/** In code points. The server's limit is `maxDisplayNameRunes` in `server/internal/api/api.go`. */
export const MAX_DISPLAY_NAME_RUNES = 24;

export const PLAYER_NAME_STORAGE_KEY = "faultline.playerName";

/** What Go's `unicode.IsPrint` drops: controls, format characters (bidi overrides included) and odd spaces. */
const UNPRINTABLE = /[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu;

/** The name as the server would keep it, so that asking for it again names the same guest. "" when nothing is left. */
export function sanitizePlayerName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const printable = raw.replace(UNPRINTABLE, "").trim();
  return [...printable].slice(0, MAX_DISPLAY_NAME_RUNES).join("").trim();
}

function defaultStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadPlayerName(storage: StorageLike | null = defaultStorage()): string {
  try {
    return sanitizePlayerName(storage?.getItem(PLAYER_NAME_STORAGE_KEY));
  } catch {
    return "";
  }
}

export function savePlayerName(name: string, storage: StorageLike | null = defaultStorage()): void {
  try {
    const clean = sanitizePlayerName(name);
    if (clean) storage?.setItem(PLAYER_NAME_STORAGE_KEY, clean);
    else storage?.removeItem(PLAYER_NAME_STORAGE_KEY);
  } catch {
    // Ignore storage quota or security restrictions.
  }
}

export type PlayerLabel = (slot: number) => string;

export const fallbackPlayerLabel: PlayerLabel = (slot) => `Player ${slot + 1}`;

/**
 * How a match names each slot: the player's name, "Bot (hard)", or "Player N". A name that reads like another slot's
 * label gets its player number appended.
 */
export function createPlayerLabel(names: readonly string[] = [], slots: readonly { bot?: string }[] = []): PlayerLabel {
  const count = Math.max(names.length, slots.length);
  const base = Array.from({ length: count }, (_, slot) => {
    const bot = sanitizePlayerName(slots[slot]?.bot);
    if (bot) return { text: `Bot (${bot})`, fallback: false };
    const name = sanitizePlayerName(names[slot]);
    return name ? { text: name, fallback: false } : { text: fallbackPlayerLabel(slot), fallback: true };
  });
  const seen = new Map<string, number>();
  for (const { text } of base) seen.set(text.toLowerCase(), (seen.get(text.toLowerCase()) ?? 0) + 1);
  return (slot) => {
    const label = base[slot];
    if (!label) return fallbackPlayerLabel(slot);
    const shared = (seen.get(label.text.toLowerCase()) ?? 0) > 1;
    return shared && !label.fallback ? `${label.text} (${slot + 1})` : label.text;
  };
}

/** The names of a launched lobby's slots, by slot. "" for a bot or an empty slot. */
export function lobbySlotNames(slots: readonly { slot: number; displayName?: string; bot?: string }[]): string[] {
  const names = slots.map(() => "");
  for (const s of slots) {
    if (s.slot >= 0 && s.slot < names.length && !s.bot) names[s.slot] = sanitizePlayerName(s.displayName);
  }
  return names;
}

/** The names a quick-play match gives. An api without `slotNames` names only the opponent of a 1v1. */
export function queueSlotNames(
  ticket: { slot?: number; slotNames?: unknown; opponentName?: string; maxPlayers?: number },
  ownName: string,
): string[] {
  if (Array.isArray(ticket.slotNames)) return ticket.slotNames.map(sanitizePlayerName);
  const { slot } = ticket;
  if (ticket.maxPlayers !== 2 || (slot !== 0 && slot !== 1)) return [];
  const names = ["", ""];
  names[slot] = sanitizePlayerName(ownName);
  names[1 - slot] = sanitizePlayerName(ticket.opponentName);
  return names;
}
