import type { SimClient } from "./sim-client.ts";

export interface MenuPauseMatch {
  online: boolean;
  replay: boolean;
  spectator: boolean;
}

/**
 * Pauses the match behind an open menu. Only local single-player: nobody else waits on that clock. An online match
 * cannot stop for one player, and a replay has its own play button.
 */
export function menuPause(
  sim: Pick<SimClient, "setHold">,
  { online, replay, spectator }: MenuPauseMatch,
): (menu: "setup" | "settings", open: boolean) => void {
  if (online || replay || spectator) return () => {};
  return (menu, open) => sim.setHold(menu, open);
}
