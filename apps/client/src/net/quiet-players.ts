/**
 * Which players the relay has lately reported silent (ADR-0038 §3). Display only: the takeover itself is in the turns.
 */
import type { PlayerQuietControlMessage } from "@faultline/protocol";
import type { MatchStatePayload } from "@faultline/sim";

/** The relay repeats the notice once a second while the silence lasts, and says nothing when it ends. */
export const QUIET_NOTICE_TTL_MS = 2000;

export interface QuietPlayer {
  slot: number;
  /** As the last notice had it. */
  takeoverInMs: number;
}

type Player = Pick<MatchStatePayload["players"][number], "slot" | "aiControlled" | "eliminated">;

export class QuietPlayers {
  private readonly notices = new Map<number, QuietPlayer & { atMs: number }>();
  private readonly now: () => number;

  /** `now` is this client's monotonic clock. */
  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  notice({ slot, takeoverInMs }: Pick<PlayerQuietControlMessage, "slot" | "takeoverInMs">): void {
    this.notices.set(slot, { slot, takeoverInMs, atMs: this.now() });
  }

  /**
   * The players to show a line for, by slot. A notice for a slot the AI holds is only hidden: our sim may be behind,
   * and show the human back before the notice is old. `localPlayer`: our slot, or -1 for a spectator.
   */
  shown(players: readonly Player[] | undefined, localPlayer: number): QuietPlayer[] {
    const now = this.now();
    return [...this.notices.values()]
      .filter(({ slot, atMs }) => {
        const player = players?.find((p) => p.slot === slot);
        return slot !== localPlayer && now - atMs < QUIET_NOTICE_TTL_MS && !player?.aiControlled && !player?.eliminated;
      })
      .map(({ slot, takeoverInMs }) => ({ slot, takeoverInMs }))
      .sort((a, b) => a.slot - b.slot);
  }
}
