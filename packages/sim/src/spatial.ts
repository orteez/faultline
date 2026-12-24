/**
 * Uniform spatial hash for target acquisition and area queries. Rebuilt once per tick
 * in O(entities) with no allocation. Buckets are 16 m (GRID_SHIFT on Q16.16 metres).
 * Each bucket keeps a bitmask of the teams present so scans skip friendly-only buckets.
 */
import { GRID_SHIFT, MAX_ENTITIES, SEP_GRID_SHIFT } from "./constants.ts";
import type { EntityStore } from "./entities.ts";

export class SpatialGrid {
  readonly bx: number;
  readonly by: number;
  readonly head: Int32Array;
  readonly next: Int32Array;
  readonly teams: Uint8Array;

  constructor(widthCells: number, heightCells: number) {
    // 1 cell = 2 m = 2^17 Q16; bucket = 2^20 ⇒ 8 cells per bucket.
    this.bx = (widthCells >> 3) + 1;
    this.by = (heightCells >> 3) + 1;
    this.head = new Int32Array(this.bx * this.by);
    this.next = new Int32Array(MAX_ENTITIES);
    this.teams = new Uint8Array(this.bx * this.by);
  }

  rebuild(e: EntityStore): void {
    this.head.fill(-1);
    this.teams.fill(0);
    const { posX, posY, alive, team } = e;
    // Descending insert ⇒ each bucket list is in ascending id order.
    for (let id = e.highWater - 1; id >= 0; id--) {
      if (!alive[id]) continue;
      const b = (posY[id] >> GRID_SHIFT) * this.bx + (posX[id] >> GRID_SHIFT);
      this.next[id] = this.head[b];
      this.head[b] = id;
      this.teams[b] |= 1 << team[id];
    }
  }
}

/**
 * Fine uniform spatial hash (4 m buckets, SEP_GRID_SHIFT) for unit separation (FL-015).
 * Only alive mobile units (Unit / Dozer) are inserted, in ascending id order per bucket.
 */
export class SeparationGrid {
  readonly bx: number;
  readonly by: number;
  readonly head: Int32Array;
  readonly next: Int32Array;
  /**
   * Goal distance before each unit's last steering step, for crowd arrival. Not hashed, but not scratch either: a unit
   * that is held (engaged, stunned, rooted) keeps its old value, so snapshots save it.
   */
  readonly tickDist: Int32Array;
  /** Scratch settled-contact flag for crowd arrival; cleared within the tick. */
  readonly tickSettled: Uint8Array;

  constructor(widthCells: number, heightCells: number) {
    // 1 cell = 2 m = 2^17 Q16; bucket = 2^18 (4 m) ⇒ 2 cells per bucket.
    this.bx = (widthCells >> 1) + 1;
    this.by = (heightCells >> 1) + 1;
    this.head = new Int32Array(this.bx * this.by);
    this.next = new Int32Array(MAX_ENTITIES);
    this.tickDist = new Int32Array(MAX_ENTITIES);
    this.tickSettled = new Uint8Array(MAX_ENTITIES);
  }

  rebuildUnits(e: EntityStore): void {
    this.head.fill(-1);
    const { posX, posY, alive } = e;
    for (let id = e.highWater - 1; id >= 0; id--) {
      if (!alive[id] || !e.isUnit(id)) continue;
      const b = (posY[id] >> SEP_GRID_SHIFT) * this.bx + (posX[id] >> SEP_GRID_SHIFT);
      this.next[id] = this.head[b];
      this.head[b] = id;
    }
  }
}
