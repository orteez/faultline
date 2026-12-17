/**
 * Chunk-local Dijkstra (ADR-0009 level 2). Every pathing computation that touches cells runs
 * here: intra-chunk portal edge costs, destination seeding and flow-field integration. It only
 * ever looks at the CHUNK×CHUNK cells of one chunk, so one run is bounded by CHUNK_CELLS.
 *
 * The search reads two per-cell tables owned by a PortalGraph (one per movement rule set):
 * `mask` — bit k set ⇒ the step in direction k stays inside the chunk and is legal for the class;
 * `cc`   — half-step cost of the cell.
 * Both are refreshed only for chunks whose pathing view changed, so repeated searches are cheap.
 *
 * Determinism: integer costs; a binary heap keyed by `cost * 256 + localCell` (exact in float64)
 * so ties break by ascending cell; neighbours relaxed in the fixed DIR order; strict `<`.
 */
import { CHUNK, CHUNK_CELLS, CHUNK_SHIFT } from "../constants.ts";
import { edgePassable } from "../heightfield.ts";

/** Direction codes 0..7 (E, SE, S, SW, W, NW, N, NE), then GOAL and UNREACHABLE. */
export const DIR_X: readonly number[] = [1, 1, 0, -1, -1, -1, 0, 1];
export const DIR_Y: readonly number[] = [0, 1, 1, 1, 0, -1, -1, -1];
export const DIR_GOAL = 8;
export const DIR_NONE = 255;
export const COST_INF = 0xffffffff;
/** Local-cell offset of a step in direction k. */
const DIR_L: readonly number[] = DIR_X.map((dx, k) => DIR_Y[k] * CHUNK + dx);

export interface PathTerrain {
  readonly width: number;
  readonly height: number;
  readonly chunksX: number;
  readonly chunksY: number;
  readonly heights: Uint8Array;
  readonly terrain: Uint8Array;
  readonly flags: Uint8Array;
}

/**
 * Ground step legality for pathing. Orthogonal steps use the passability contract
 * (`edgePassable`); diagonal steps require BOTH orthogonal detours to be passable (no corner
 * cutting), which is stricter than the movement check, so a field direction is always walkable.
 */
export function stepPassable(t: PathTerrain, a: number, k: number): boolean {
  const { heights, terrain, flags, width } = t;
  const dx = DIR_X[k];
  const dy = DIR_Y[k];
  const b = a + dy * width + dx;
  if ((k & 1) === 0) return edgePassable(heights, terrain, flags, a, b);
  const vx = a + dx;
  const vy = a + dy * width;
  return (
    edgePassable(heights, terrain, flags, a, vx) &&
    edgePassable(heights, terrain, flags, vx, b) &&
    edgePassable(heights, terrain, flags, a, vy) &&
    edgePassable(heights, terrain, flags, vy, b)
  );
}

/**
 * Refreshes `mask` (in-chunk legal step directions) and `cc` (cell costs from `costOfTerrain`)
 * for every cell of `chunk`.
 */
export function refreshChunkCells(
  t: PathTerrain,
  costOfTerrain: Uint8Array,
  chunk: number,
  mask: Uint8Array,
  cc: Uint8Array,
): void {
  const W = t.width;
  const x0 = (chunk % t.chunksX) << CHUNK_SHIFT;
  const y0 = ((chunk / t.chunksX) | 0) << CHUNK_SHIFT;
  for (let ly = 0; ly < CHUNK; ly++) {
    for (let lx = 0; lx < CHUNK; lx++) {
      const a = (y0 + ly) * W + x0 + lx;
      cc[a] = costOfTerrain[t.terrain[a]];
      let m = 0;
      for (let k = 0; k < 8; k++) {
        const nx = lx + DIR_X[k];
        const ny = ly + DIR_Y[k];
        if (nx < 0 || ny < 0 || nx >= CHUNK || ny >= CHUNK) continue;
        if (stepPassable(t, a, k)) m |= 1 << k;
      }
      mask[a] = m;
    }
  }
}

export class ChunkSearch {
  /** Integrated cost per local cell (COST_INF = unreached). */
  readonly cost = new Uint32Array(CHUNK_CELLS);
  /** Direction per local cell toward the cheapest seed (DIR_NONE = unreached). */
  readonly dir = new Uint8Array(CHUNK_CELLS);
  private readonly heap = new Float64Array(CHUNK_CELLS * 9 + 64);
  private size = 0;
  private readonly target = new Uint8Array(CHUNK_CELLS);
  private targets = 0;
  /** Cells settled by the last run (work units). */
  settled = 0;

  /** Resets the output before seeding. */
  begin(): void {
    this.cost.fill(COST_INF);
    this.dir.fill(DIR_NONE);
    this.size = 0;
    if (this.targets > 0) this.target.fill(0);
    this.targets = 0;
  }

  /** Seeds local cell `li` with `cost` and direction `dir` (kept if cheaper than an earlier seed). */
  seed(li: number, cost: number, dir: number): void {
    if (cost >= this.cost[li]) return;
    this.cost[li] = cost;
    this.dir[li] = dir;
    this.push(cost * 256 + li);
  }

  /** Marks a local cell as a target: the run may stop once every target is settled. */
  addTarget(li: number): void {
    if (this.target[li]) return;
    this.target[li] = 1;
    this.targets++;
  }

  /** Runs the search inside `chunk` over the per-cell `mask` / `cc` tables (global cell index). */
  run(width: number, chunksX: number, chunk: number, mask: Uint8Array, cc: Uint8Array): void {
    const x0 = (chunk % chunksX) << CHUNK_SHIFT;
    const y0 = ((chunk / chunksX) | 0) << CHUNK_SHIFT;
    const base = y0 * width + x0;
    const rowSkip = width - CHUNK;
    const cost = this.cost;
    const dir = this.dir;
    const target = this.target;
    const early = this.targets > 0;
    let left = this.targets;
    let settled = 0;
    while (this.size > 0) {
      const key = this.pop();
      const li = key % 256;
      const c = (key - li) / 256;
      if (c !== cost[li]) continue; // stale heap entry
      settled++;
      if (early && target[li] === 1) {
        target[li] = 2;
        if (--left === 0) break;
      }
      const a = base + li + (li >> CHUNK_SHIFT) * rowSkip;
      const m = mask[a];
      if (m === 0) continue;
      const ca = cc[a];
      for (let k = 0; k < 8; k++) {
        if ((m & (1 << k)) === 0) continue;
        const nl = li + DIR_L[k];
        if (cost[nl] <= c) continue;
        const b = a + DIR_Y[k] * width + DIR_X[k];
        const s = ca + cc[b];
        const nc = c + ((k & 1) === 0 ? s : Math.trunc((s * 141) / 100));
        if (nc >= cost[nl]) continue;
        cost[nl] = nc;
        dir[nl] = (k + 4) & 7; // from the neighbour back toward this cell
        this.push(nc * 256 + nl);
      }
    }
    this.size = 0;
    this.settled = settled;
  }

  private push(key: number): void {
    const h = this.heap;
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p] <= key) break;
      h[i] = h[p];
      i = p;
    }
    h[i] = key;
  }

  private pop(): number {
    const h = this.heap;
    const top = h[0];
    const last = h[--this.size];
    let i = 0;
    const n = this.size;
    while (true) {
      let m = 2 * i + 1;
      if (m >= n) break;
      if (m + 1 < n && h[m + 1] < h[m]) m++;
      if (h[m] >= last) break;
      h[i] = h[m];
      i = m;
    }
    h[i] = last;
    return top;
  }
}

/** Local index (0..CHUNK_CELLS-1) of a global cell inside its chunk. */
export function localOf(width: number, cell: number): number {
  const y = (cell / width) | 0;
  const x = cell - y * width;
  return ((y & (CHUNK - 1)) << CHUNK_SHIFT) | (x & (CHUNK - 1));
}
