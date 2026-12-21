/**
 * Team fog of war (ADR-0033). Two bitsets per team, one bit per cell (row-major, LSB first):
 * `visible` is rebuilt every FOG_UPDATE_TICKS for all teams on the same tick, `explored`
 * accumulates it. Both are simulation state: hashed, snapshotted and dumped. With
 * `SimConfig.fog` off the arrays are empty and nothing here runs.
 *
 * A viewer sees the cells whose centre is within its sight radius, except (ground viewers
 * only) cells more than one level above it, and forest cells more than 2 cells away. There
 * is no ray casting. The level/forest rule is applied 32 cells at a time through `open`
 * masks: a cache of the terrain, checked against the actual bytes on every update (never state).
 */
import { isqrt } from "@faultline/fixed";
import { CELL_POS_SHIFT, FOG_FOREST_SIGHT_CELLS, FOG_UPDATE_TICKS, MAX_HEIGHT, STATUS_SLOTS } from "./constants.ts";
import { EntityType, StatusSlot } from "./entities.ts";
import { UnitFlag } from "./game-content.ts";
import { fnv1aInt, fnv1aView } from "./hash.ts";
import type { Sim } from "./sim.ts";
import { TerrainType } from "./terrain.ts";

/** Cells a `reveal` effect keeps visible to `team` until tick `until`. */
export interface Reveal {
  until: number;
  team: number;
  cells: Int32Array;
}

const LEVELS = MAX_HEIGHT + 1;

export class Visibility {
  readonly enabled: boolean;
  /** Team rows in the bitsets (highest team id + 1); 0 when fog is off. */
  readonly teams: number;
  /** 32-bit words per team. */
  readonly words: number;
  readonly visible: Uint32Array;
  readonly explored: Uint32Array;
  readonly reveals: Reveal[] = [];
  /** open[h * words + i]: non-forest cells a ground viewer at height h is not too low to see. */
  private readonly open: Uint32Array;
  /** Heights and terrain (4 cells per entry) the open masks were last built from. */
  private readonly seenHeights: Uint32Array;
  private readonly seenTerrain: Uint32Array;
  /** Disc row half-widths per radius in metres (derived from constants only). */
  private readonly discs: Int32Array[] = [];

  constructor(enabled: boolean, teams: number, cellCount: number) {
    this.enabled = enabled;
    this.teams = enabled ? teams : 0;
    this.words = enabled ? (cellCount + 31) >>> 5 : 0;
    this.visible = new Uint32Array(this.teams * this.words);
    this.explored = new Uint32Array(this.teams * this.words);
    this.open = new Uint32Array(LEVELS * this.words);
    // 0xff is no height level or terrain type, so the first update builds every word.
    this.seenHeights = new Uint32Array(this.words * 8).fill(0xffffffff);
    this.seenTerrain = new Uint32Array(this.words * 8).fill(0xffffffff);
  }

  /** True when `team` currently sees `cell`. Always true with fog off or for a team without a row. */
  has(team: number, cell: number): boolean {
    if (team >= this.teams) return true;
    return ((this.visible[team * this.words + (cell >>> 5)] >>> (cell & 31)) & 1) !== 0;
  }

  /** True when `team` has ever seen `cell` (always true with fog off). */
  hasExplored(team: number, cell: number): boolean {
    if (team >= this.teams) return true;
    return ((this.explored[team * this.words + (cell >>> 5)] >>> (cell & 31)) & 1) !== 0;
  }

  addReveal(team: number, cells: readonly number[], until: number): void {
    if (team >= this.teams || cells.length === 0) return;
    this.reveals.push({ until, team, cells: Int32Array.from(cells) });
  }

  hashInto(h: number): number {
    let x = fnv1aView(this.visible, h);
    x = fnv1aView(this.explored, x);
    for (const r of this.reveals) {
      x = fnv1aInt(r.until, x);
      x = fnv1aInt(r.team, x);
      x = fnv1aView(r.cells, x);
    }
    return x;
  }

  /** Recomputes `visible` for every team from the current world and ORs it into `explored`. */
  update(sim: Sim): void {
    if (!this.enabled) return;
    const w = sim.world;
    const e = w.entities;
    const c = sim.content;
    const P = sim.players;
    const { width: W, height: H, heights, terrain } = w;
    const words = this.words;
    const vis = this.visible;
    vis.fill(0);
    this.refreshOpenMasks(heights, terrain);

    const hgLevel = c.tuning.highGroundLevel;
    const hgPct = c.hgVisionPct;
    const hw = e.highWater;
    for (let id = 0; id < hw; id++) {
      if (!e.alive[id]) continue;
      const team = e.team[id];
      if (team >= this.teams) continue;
      const def = e.def[id];
      const type = e.type[id];
      let radius: number;
      let flying = false;
      if (type === EntityType.Unit || type === EntityType.Dozer) {
        radius = c.uSightM[def];
        flying = (c.uFlags[def] & UnitFlag.Flying) !== 0;
      } else {
        // Structures have no sight in content: sim tuning, or their weapon range if longer.
        radius = Math.max(c.tuning.structureSightM, c.bRange[def] >> 16);
      }
      const cx = e.posX[id] >> CELL_POS_SHIFT;
      const cy = e.posY[id] >> CELL_POS_SHIFT;
      const level = heights[cy * W + cx];
      if (!flying && level >= hgLevel) radius += Math.trunc((radius * hgPct) / 100);
      const blind = id * STATUS_SLOTS + StatusSlot.Blind;
      if (e.statusUntil[blind] > sim.tick) radius -= Math.trunc((radius * Math.min(100, e.statusMag[blind])) / 100);
      this.stamp(team * words, W, H, terrain, heights, cx, cy, radius, flying ? -1 : level);
    }

    // Captured control points.
    for (let i = 0; i < sim.cpX.length; i++) {
      const team = sim.cpOwner[i];
      if (team >= this.teams || team >= P.team.length) continue;
      const cx = sim.cpX[i] >> CELL_POS_SHIFT;
      const cy = sim.cpY[i] >> CELL_POS_SHIFT;
      const level = heights[cy * W + cx];
      let radius = c.tuning.controlPointSightM;
      if (level >= hgLevel) radius += Math.trunc((radius * hgPct) / 100);
      this.stamp(team * words, W, H, terrain, heights, cx, cy, radius, level);
    }

    // Reveals: expired ones are dropped, the rest ignore height and forest.
    let kept = 0;
    for (let i = 0; i < this.reveals.length; i++) {
      const r = this.reveals[i];
      if (r.until <= sim.tick) continue;
      this.reveals[kept++] = r;
      const base = r.team * words;
      for (let k = 0; k < r.cells.length; k++) {
        const cell = r.cells[k];
        vis[base + (cell >>> 5)] |= 1 << (cell & 31);
      }
    }
    this.reveals.length = kept;

    const ex = this.explored;
    for (let i = 0; i < vis.length; i++) ex[i] |= vis[i];
  }

  /** Rebuilds the open-mask words (32 cells each) whose heights or terrain changed. */
  private refreshOpenMasks(heights: Uint8Array, terrain: Uint8Array): void {
    const open = this.open;
    const words = this.words;
    const oldH = this.seenHeights;
    const oldT = this.seenTerrain;
    // Cell counts are multiples of 256 (chunks), so both arrays view cleanly as 32-bit words.
    const h32 = new Uint32Array(heights.buffer, heights.byteOffset, heights.length >>> 2);
    const t32 = new Uint32Array(terrain.buffer, terrain.byteOffset, terrain.length >>> 2);
    for (let k = 0; k < words; k++) {
      let changed = 0;
      for (let i = k * 8; i < k * 8 + 8; i++) {
        changed |= (h32[i] ^ oldH[i]) | (t32[i] ^ oldT[i]);
        oldH[i] = h32[i];
        oldT[i] = t32[i];
      }
      if (changed === 0) continue;
      for (let lv = 0; lv < LEVELS; lv++) open[lv * words + k] = 0;
      for (let bit = 0; bit < 32; bit++) {
        const cell = k * 32 + bit;
        if (terrain[cell] === TerrainType.Forest) continue;
        const lowest = heights[cell] > 1 ? heights[cell] - 1 : 0;
        open[lowest * words + k] |= 1 << bit;
      }
      for (let lv = 1; lv < LEVELS; lv++) open[lv * words + k] |= open[(lv - 1) * words + k];
    }
  }

  private disc(radiusM: number): Int32Array {
    let d = this.discs[radiusM];
    if (d === undefined) {
      // Cell (dx, dy) is inside when (2·dx)² + (2·dy)² ≤ radiusM².
      const limit = (radiusM * radiusM) >> 2;
      const rows = isqrt(limit);
      d = new Int32Array(rows + 1);
      for (let dy = 0; dy <= rows; dy++) d[dy] = isqrt(limit - dy * dy);
      this.discs[radiusM] = d;
    }
    return d;
  }

  /** ORs one viewer's disc into the team row at `base`. `level` -1 = aircraft (no exceptions). */
  private stamp(
    base: number,
    W: number,
    H: number,
    terrain: Uint8Array,
    heights: Uint8Array,
    cx: number,
    cy: number,
    radiusM: number,
    level: number,
  ): void {
    const vis = this.visible;
    const open = this.open;
    const half = this.disc(radiusM);
    const rows = half.length - 1;
    const mask = level < 0 ? -1 : level * this.words;
    const y1 = Math.min(H - 1, cy + rows);
    for (let y = Math.max(0, cy - rows); y <= y1; y++) {
      const span = half[y < cy ? cy - y : y - cy];
      const a = y * W + Math.max(0, cx - span);
      const b = y * W + Math.min(W - 1, cx + span);
      const first = a >>> 5;
      const last = b >>> 5;
      for (let k = first; k <= last; k++) {
        let bits = -1;
        if (k === first) bits &= -1 << (a & 31);
        if (k === last) bits &= -1 >>> (31 - (b & 31));
        if (mask >= 0) bits &= open[mask + k];
        vis[base + k] |= bits;
      }
    }
    if (level < 0) return;
    // Forest is only seen from close by (still inside the sight disc).
    const near = FOG_FOREST_SIGHT_CELLS;
    for (let dy = -near; dy <= near; dy++) {
      const y = cy + dy;
      const ady = dy < 0 ? -dy : dy;
      if (y < 0 || y >= H || ady > rows) continue;
      for (let dx = -near; dx <= near; dx++) {
        const x = cx + dx;
        const adx = dx < 0 ? -dx : dx;
        if (x < 0 || x >= W || adx > half[ady] || dx * dx + dy * dy > near * near) continue;
        const cell = y * W + x;
        if (terrain[cell] === TerrainType.Forest && heights[cell] <= level + 1)
          vis[base + (cell >>> 5)] |= 1 << (cell & 31);
      }
    }
  }
}

export function visibilitySystem(sim: Sim): void {
  if (sim.vis.enabled && sim.tick % FOG_UPDATE_TICKS === 0) sim.vis.update(sim);
}
