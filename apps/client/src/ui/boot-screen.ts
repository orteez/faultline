/** The boot screen's texts for a match that cannot be joined (ADR-0037 §2). */
import type { RelayConnectionState } from "../net/relay-client.ts";

export const JOIN_RETRY_TEXT = "Could not reach the match server yet. Trying again…";

/** What the boot screen says in this state of a first join; null leaves it as it is. */
export function joinStateText(state: RelayConnectionState): string | null {
  return state === "reconnecting" ? JOIN_RETRY_TEXT : null;
}

/** The page without what brought it to a match or a replay: a local game. */
export function backToGameUrl(href: string): string {
  const url = new URL(href);
  for (const key of ["match", "join", "relay", "token", "spectate", "replay", "replayId", "t"]) {
    url.searchParams.delete(key);
  }
  return url.toString();
}

export type BootElement = Pick<HTMLElement, "textContent" | "append" | "ownerDocument">;

/** Replaces the boot screen's text, with a way out under it when `href` is given. */
export function showBootText(boot: BootElement, text: string, href?: string): void {
  boot.textContent = text;
  if (href === undefined) return;
  const back = boot.ownerDocument.createElement("a");
  back.href = backToGameUrl(href);
  back.textContent = "Back to the game";
  back.style.color = "inherit";
  boot.append("\n", back);
}
