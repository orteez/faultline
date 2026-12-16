/**
 * World state: struct-of-arrays heightfield + entities + per-player economy.
 * Everything here is plain typed arrays so it can be hashed, snapshotted and
 * (later) copied wholesale for reconnect / replay seeking.
 */
import { fromInt } from "@faultline/fixed";
import { CHUNK, CHUNK_SHIFT, MAX_PLAYERS } from "./constants.ts";
import { EntityStore, EntityType } from "./entities.ts";
import { cellsInDisc, chunkOfCell, type GridDims } from "./heightfield.ts";
import { RegionGraph } from "./regions.ts";

export interface WorldSize {
  /** Width in cells; must be a positive multiple of CHUNK. */
  width: number;
  /** Height in cells; must be a positive multiple of CHUNK. */
  height: number;
  players: number;
}

export class World implements GridDims {
  readonly width: number;
  readonly height: number;
  readonly chunksX: number;
  readonly chunksY: number;
  readonly cellCount: number;
  readonly players: number;

  /** Current height level per cell, 0..MAX_HEIGHT. */
  readonly heights: Uint8Array;
  /** Map-authored height (cost scaling is relative to this). */
  readonly baseHeights: Uint8Array;
  /** TerrainType per cell. */
  readonly terrain: Uint8Array;
  /** CellFlag bits per cell (bedrock, ramp, footprint). */
  readonly flags: Uint8Array;
  /** Bit p set ⇒ cell is inside an anchor zone owned by player p. */
  readonly anchor: Uint8Array;

  /** Incremented every time a chunk's cells change (renderer / path caches compare). */
  readonly chunkRevision: Uint32Array;
  private readonly dirtyFlag: Uint8Array;
  private dirty: number[] = [];

  readonly entities: EntityStore;
  /** Supply per player, Q16.16. */
  readonly supply: Int32Array;
  readonly regions: RegionGraph;

  constructor(size: WorldSize) {
    const { width, height, players } = size;
    if (width <= 0 || height <= 0 || width % CHUNK !== 0 || height % CHUNK !== 0) {
      throw new RangeError(`world size must be a positive multiple of ${CHUNK}`);
    }
    if (players < 1 || players > MAX_PLAYERS) throw new RangeError(`players must be 1..${MAX_PLAYERS}`);
    this.width = width;
    this.height = height;
    this.chunksX = width >> CHUNK_SHIFT;
    this.chunksY = height >> CHUNK_SHIFT;
    this.cellCount = width * height;
    this.players = players;
    this.heights = new Uint8Array(this.cellCount);
    this.baseHeights = new Uint8Array(this.cellCount);
    this.terrain = new Uint8Array(this.cellCount);
    this.flags = new Uint8Array(this.cellCount);
    this.anchor = new Uint8Array(this.cellCount);
    const chunks = this.chunksX * this.chunksY;
    this.chunkRevision = new Uint32Array(chunks);
    this.dirtyFlag = new Uint8Array(chunks);
    this.entities = new EntityStore();
    this.supply = new Int32Array(MAX_PLAYERS);
    this.regions = new RegionGraph(this);
  }

  get chunkCount(): number {
    return this.chunksX * this.chunksY;
  }

  markChunkDirty(chunk: number): void {
    this.chunkRevision[chunk] = (this.chunkRevision[chunk] + 1) >>> 0;
    if (this.dirtyFlag[chunk]) return;
    this.dirtyFlag[chunk] = 1;
    this.dirty.push(chunk);
  }

  markCellDirty(cell: number): void {
    this.markChunkDirty(chunkOfCell(this, cell));
  }

  /** Returns and clears the dirty chunk list (in the order chunks were first dirtied). */
  takeDirtyChunks(): number[] {
    const out = this.dirty;
    this.dirty = [];
    for (const c of out) this.dirtyFlag[c] = 0;
    return out;
  }

  /** Hub entity ids in ascending id order. */
  hubIds(): number[] {
    const e = this.entities;
    const out: number[] = [];
    for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.type[id] === EntityType.Hub) out.push(id);
    return out;
  }

  /** Cell under an entity's position. */
  cellOfEntity(id: number): number {
    const e = this.entities;
    const half = fromInt(1); // CELL_M / 2 in metres → cell = floor(pos / 2m)
    const x = (e.posX[id] / (half * 2)) | 0;
    const y = (e.posY[id] / (half * 2)) | 0;
    return Math.min(this.height - 1, Math.max(0, y)) * this.width + Math.min(this.width - 1, Math.max(0, x));
  }

  /** Marks an anchor zone (no enemy terraforming) of `radius` cells around (cx, cy). */
  addAnchorZone(cx: number, cy: number, radius: number, player: number): void {
    for (const c of cellsInDisc(this, cx, cy, radius)) this.anchor[c] |= 1 << player;
  }
}
