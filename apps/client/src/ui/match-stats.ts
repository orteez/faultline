/** Counts what happened in a match, from the snapshots and events the client already gets. */
import { EntityType, type SimEvent, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";

export interface MatchStats {
  unitsFielded: number;
  unitsLost: number;
  enemiesDestroyed: number;
  buildingsBuilt: number;
  powersCast: number;
  terraforms: number;
}

interface Seen {
  owner: number;
  type: number;
}

export class MatchStatsCollector {
  readonly stats: MatchStats = {
    unitsFielded: 0,
    unitsLost: 0,
    enemiesDestroyed: 0,
    buildingsBuilt: 0,
    powersCast: 0,
    terraforms: 0,
  };
  private readonly localPlayer: number;
  private seen = new Map<number, Seen>();
  private tick = -1;

  constructor(localPlayer: number) {
    this.localPlayer = localPlayer;
  }

  /** `allied(owner)` keeps a teammate's losses out of "enemies destroyed". */
  observe(snapshot: Int32Array, allied: (owner: number) => boolean): void {
    const tick = snapshot[0] ?? 0;
    if (tick === this.tick) return;
    const first = this.tick < 0;
    this.tick = tick;
    const next = new Map<number, Seen>();
    for (let i = 0; i < (snapshot[1] ?? 0); i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const id = snapshot[o + SnapField.Id] as number;
      const owner = snapshot[o + SnapField.Owner] as number;
      const type = snapshot[o + SnapField.Type] as number;
      next.set(id, { owner, type });
      const before = this.seen.get(id);
      if (first || owner !== this.localPlayer || (before?.owner === owner && before.type === type)) continue;
      if (type === EntityType.Building) this.stats.buildingsBuilt++;
      else if (type === EntityType.Unit || type === EntityType.Dozer) this.stats.unitsFielded++;
    }
    for (const [id, was] of this.seen) {
      const now = next.get(id);
      if (now && now.owner === was.owner && now.type === was.type) continue;
      if (was.type !== EntityType.Unit && was.type !== EntityType.Dozer) continue;
      if (was.owner === this.localPlayer) this.stats.unitsLost++;
      else if (!allied(was.owner)) this.stats.enemiesDestroyed++;
    }
    this.seen = next;
  }

  event(ev: SimEvent): void {
    if (ev.type === "power" && ev.player === this.localPlayer) this.stats.powersCast++;
    else if (ev.type === "terraform" && ev.ok && ev.player === this.localPlayer) this.stats.terraforms++;
  }
}
