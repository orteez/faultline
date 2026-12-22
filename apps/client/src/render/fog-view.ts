/**
 * What the local team sees (ADR-0033 §6). The worker posts the bits; this answers the renderer's, HUD's and
 * picker's questions. With fog off, and for spectators and replays, no bits arrive and everything is visible.
 * Three/DOM-free. Hiding is presentation only: the full state is in memory.
 */
import {
  type FogPayload,
  type MatchStatePayload,
  NO_ENTITY,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapField,
} from "@faultline/sim";

/** Metres per cell (sim CELL_M). */
const CELL_M = 2;

/** Ground brightness, 0..255, by what the team knows about a cell. */
export const FOG_SHADE = { visible: 255, explored: 130, unexplored: 75 } as const;

export class FogView {
  /** Bumped on every change, so caches and textures know when to rebuild. */
  version = 0;
  private width = 0;
  private height = 0;
  private fog: FogPayload | null = null;

  get active(): boolean {
    return this.fog !== null;
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
  }

  apply(fog: FogPayload): void {
    this.fog = fog;
    this.version++;
  }

  isCellVisible(cell: number): boolean {
    return this.fog === null || bit(this.fog.visible, cell);
  }

  isCellExplored(cell: number): boolean {
    return this.fog === null || bit(this.fog.explored, cell);
  }

  /** True when player slot `player` is on the local team (every slot with fog off). */
  isAlly(player: number): boolean {
    return this.fog === null || (player < 32 && ((this.fog.allies >>> player) & 1) !== 0);
  }

  /** Visibility of the cell under world position (x, z) in metres. */
  seesPoint(x: number, z: number): boolean {
    if (this.fog === null) return true;
    const cx = Math.min(this.width - 1, Math.max(0, Math.floor(x / CELL_M)));
    const cz = Math.min(this.height - 1, Math.max(0, Math.floor(z / CELL_M)));
    return this.isCellVisible(cz * this.width + cx);
  }

  /** True when any cell centre within `radiusM` of (x, z), or the centre cell, is visible. */
  seesArea(x: number, z: number, radiusM: number): boolean {
    if (this.seesPoint(x, z)) return true;
    const x1 = Math.min(this.width - 1, Math.floor((x + radiusM) / CELL_M));
    const z1 = Math.min(this.height - 1, Math.floor((z + radiusM) / CELL_M));
    for (let cz = Math.max(0, Math.floor((z - radiusM) / CELL_M)); cz <= z1; cz++) {
      for (let cx = Math.max(0, Math.floor((x - radiusM) / CELL_M)); cx <= x1; cx++) {
        const dx = (cx + 0.5) * CELL_M - x;
        const dz = (cz + 0.5) * CELL_M - z;
        if (dx * dx + dz * dz <= radiusM * radiusM && this.isCellVisible(cz * this.width + cx)) return true;
      }
    }
    return false;
  }

  /** Writes one `FOG_SHADE` byte per cell. */
  shade(out: Uint8Array): void {
    for (let i = 0; i < out.length; i++) {
      out[i] = this.isCellVisible(i)
        ? FOG_SHADE.visible
        : this.isCellExplored(i)
          ? FOG_SHADE.explored
          : FOG_SHADE.unexplored;
    }
  }

  /**
   * The render snapshot without the entities the team cannot see. Returns `snapshot` itself when fog is off,
   * otherwise `out` (header plus the records of allies and of others standing on visible cells).
   */
  filter(snapshot: Int32Array, out: Int32Array): Int32Array {
    if (this.fog === null) return snapshot;
    out.set(snapshot.subarray(0, SNAPSHOT_HEADER));
    let n = 0;
    let to = SNAPSHOT_HEADER;
    const count = snapshot[1] ?? 0;
    for (let i = 0; i < count; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const owner = snapshot[o + SnapField.Owner] as number;
      const x = (snapshot[o + SnapField.X] as number) / 65536;
      const z = (snapshot[o + SnapField.Y] as number) / 65536;
      if (!this.isAlly(owner) && !this.seesPoint(x, z)) continue;
      for (let k = 0; k < SNAPSHOT_STRIDE; k++) out[to + k] = snapshot[o + k] as number;
      to += SNAPSHOT_STRIDE;
      n++;
    }
    out[1] = n;
    return out;
  }

  /**
   * Match state as the local team may see it: enemy power telegraphs only where visible, and a pad claimed by a
   * hub that is not in `shown` (a filtered snapshot) still looks unclaimed. Objectives stay public.
   */
  filterMatchState(state: MatchStatePayload | null, shown: Int32Array): MatchStatePayload | null {
    if (this.fog === null || state === null) return state;
    const ids = new Set<number>();
    for (let i = 0; i < (shown[1] ?? 0); i++) {
      ids.add(shown[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Id] as number);
    }
    return {
      ...state,
      pendingPowers: state.pendingPowers.filter((p) => this.isAlly(p.player) || this.seesArea(p.x, p.y, p.radiusM)),
      pads: state.pads.map((pad) =>
        pad.hubId === NO_ENTITY || ids.has(pad.hubId) ? pad : { ...pad, hubId: NO_ENTITY },
      ),
    };
  }
}

function bit(words: Uint32Array, i: number): boolean {
  return (((words[i >>> 5] as number) >>> (i & 31)) & 1) !== 0;
}
