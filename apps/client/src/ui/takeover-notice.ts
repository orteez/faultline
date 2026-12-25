import type { MatchStatePayload } from "@faultline/sim";
import { fallbackPlayerLabel, type PlayerLabel } from "../net/player-name.ts";

type State = Pick<MatchStatePayload, "catchingUp"> & {
  players: readonly Pick<MatchStatePayload["players"][number], "slot" | "aiControlled" | "eliminated">[];
};

/**
 * Says when another player takes their army back from the AI. While the AI has it, a badge says so. Our own slot has a
 * banner of its own.
 */
export class TakeoverNotice {
  /** Slots the AI held in the last state; null when that state was history. */
  private held: Set<number> | null = null;
  private readonly localPlayer: number;

  private readonly label: PlayerLabel;

  /** `localPlayer`: our slot, or -1 for a spectator. */
  constructor(localPlayer: number, label: PlayerLabel = fallbackPlayerLabel) {
    this.localPlayer = localPlayer;
    this.label = label;
  }

  /** The text to show for this state, or null. */
  update(state: State): string | null {
    if (state.catchingUp) {
      // Whoever came back while we were catching up did so long ago.
      this.held = null;
      return null;
    }
    const before = this.held;
    this.held = new Set(state.players.filter((p) => p.aiControlled).map((p) => p.slot));
    const back = state.players.filter(
      (p) => before?.has(p.slot) && !p.aiControlled && !p.eliminated && p.slot !== this.localPlayer,
    );
    if (back.length === 0) return null;
    return `${back.map((p) => this.label(p.slot)).join(" and ")} ${back.length === 1 ? "is" : "are"} back`;
  }
}
