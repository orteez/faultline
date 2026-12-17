/**
 * Coarse connectivity graph for the anti-wall-in rule (ADR: decision 6).
 *
 * Instead of a full-map BFS per edit, cells are grouped into *regions*: the
 * connected components of passable cells inside one 16x16 chunk (see
 * `edgePassable` in heightfield.ts). A graph node is (chunk, localRegion); edges
 * connect regions of neighbouring chunks that share at least one passable
 * border edge.
 *
 * A terraform only relabels the touched chunks and recomputes border edges for
 * those chunks and their 4 neighbours — O(touched chunks × 256) — then runs a
 * BFS over the (tiny) region graph. A 256x256 map has 256 chunks and usually a
 * few hundred nodes, versus 65 536 cells for a cell-level BFS.
 *
 * Future optimisation (tracked in the ADR): skip the BFS entirely when the
 * touched chunks' region partition and border edges are unchanged.
 */
import { CHUNK, CHUNK_CELLS } from "./constants.ts";
import { edgePassable, type GridDims } from "./heightfield.ts";
import { isBlockingTerrain } from "./terrain.ts";

export const NO_REGION = 0xffff;
/** Node id = chunk * NODE_STRIDE + local region label. */
const NODE_STRIDE = CHUNK_CELLS;

export interface TerrainArrays extends GridDims {
  readonly heights: Uint8Array;
  readonly terrain: Uint8Array;
  readonly flags: Uint8Array;
}

export class RegionGraph {
  /** Local region label per cell (0..255) or NO_REGION for blocked cells. */
  readonly cellRegion: Uint16Array;
  readonly chunkRegionCount: Uint16Array;
  /** Per chunk: flattened, sorted [localRegion, neighbourNode] pairs. */
  readonly chunkEdges: Int32Array[];
  private readonly g: TerrainArrays;
  private readonly stack: Int32Array;
  private readonly visitStamp: Uint32Array;
  private stamp = 0;
  private readonly queue: Int32Array;
  /** BFS node visits in the last connectivity query (perf telemetry/tests). */
  lastVisited = 0;
  /** Edits whose connectivity check was skipped via the local homomorphism fast path. */
  fastSkips = 0;
  /** Full region-graph BFS connectivity checks performed. */
  fullChecks = 0;

  private readonly scratchOldRegions = new Uint16Array(CHUNK_CELLS * 16);
  private readonly scratchMap = new Uint16Array(CHUNK_CELLS * 16);
  private readonly edgeSet: Uint8Array;
  private readonly touchedIdx: Int32Array;

  constructor(g: TerrainArrays) {
    this.g = g;
    const chunks = g.chunksX * g.chunksY;
    this.cellRegion = new Uint16Array(g.width * g.height).fill(NO_REGION);
    this.chunkRegionCount = new Uint16Array(chunks);
    this.chunkEdges = new Array<Int32Array>(chunks);
    for (let i = 0; i < chunks; i++) this.chunkEdges[i] = new Int32Array(0);
    this.stack = new Int32Array(CHUNK_CELLS);
    this.visitStamp = new Uint32Array(chunks * NODE_STRIDE);
    this.queue = new Int32Array(chunks * NODE_STRIDE);
    this.edgeSet = new Uint8Array(chunks);
    this.touchedIdx = new Int32Array(chunks).fill(-1);
  }

  rebuildAll(): void {
    const chunks = this.g.chunksX * this.g.chunksY;
    for (let c = 0; c < chunks; c++) this.labelChunk(c);
    for (let c = 0; c < chunks; c++) this.buildEdges(c);
  }

  /**
   * Relabels `chunks` and refreshes edges of them and their neighbours.
   *
   * When `checkShrink` is true, compares each touched chunk's old and new local regions and
   * border edges and returns `false` if every old intra-chunk region and every old border edge
   * maps homomorphically into the new graph (connectivity could only have stayed the same or
   * grown, so callers may skip the global BFS). Returns `true` otherwise.
   */
  rebuildChunks(chunks: readonly number[], checkShrink = false): boolean {
    const { width, chunksX, chunksY } = this.g;
    const n = chunks.length;
    let oldRegions: Uint16Array | null = null;
    let oldToNew: Uint16Array | null = null;
    let oldEdges: Int32Array[] | null = null;
    const touchedIdx = this.touchedIdx;
    if (checkShrink && n > 0) {
      oldRegions = n <= 16 ? this.scratchOldRegions : new Uint16Array(n * CHUNK_CELLS);
      oldToNew = n <= 16 ? this.scratchMap : new Uint16Array(n * CHUNK_CELLS);
      oldEdges = new Array<Int32Array>(n);
      for (let i = 0; i < n; i++) {
        const c = chunks[i];
        touchedIdx[c] = i;
        oldEdges[i] = this.chunkEdges[c];
        const x0 = (c % chunksX) * CHUNK;
        const y0 = ((c / chunksX) | 0) * CHUNK;
        let o = i * CHUNK_CELLS;
        for (let y = y0; y < y0 + CHUNK; y++) {
          const row = y * width + x0;
          for (let x = 0; x < CHUNK; x++) oldRegions[o++] = this.cellRegion[row + x];
        }
      }
    }

    const edgeSet = this.edgeSet;
    edgeSet.fill(0);
    for (let i = 0; i < n; i++) {
      const c = chunks[i];
      this.labelChunk(c);
      edgeSet[c] = 1;
      const cx = c % chunksX;
      const cy = (c / chunksX) | 0;
      if (cx > 0) edgeSet[c - 1] = 1;
      if (cx < chunksX - 1) edgeSet[c + 1] = 1;
      if (cy > 0) edgeSet[c - chunksX] = 1;
      if (cy < chunksY - 1) edgeSet[c + chunksX] = 1;
    }
    for (let c = 0; c < edgeSet.length; c++) if (edgeSet[c]) this.buildEdges(c);

    if (!checkShrink || n === 0 || !oldRegions || !oldToNew || !oldEdges) return true;

    let mayHaveShrunk = false;

    // 1. Check no old intra-chunk region split or lost passable cells.
    oldToNew.fill(NO_REGION, 0, n * CHUNK_CELLS);
    for (let i = 0; i < n && !mayHaveShrunk; i++) {
      const c = chunks[i];
      const x0 = (c % chunksX) * CHUNK;
      const y0 = ((c / chunksX) | 0) * CHUNK;
      const base = i * CHUNK_CELLS;
      let o = base;
      for (let y = y0; y < y0 + CHUNK && !mayHaveShrunk; y++) {
        const row = y * width + x0;
        for (let x = 0; x < CHUNK; x++) {
          const rOld = oldRegions[o++];
          if (rOld === NO_REGION) continue;
          const rNew = this.cellRegion[row + x];
          if (rNew === NO_REGION) {
            mayHaveShrunk = true;
            break;
          }
          const mapped = oldToNew[base + rOld];
          if (mapped === NO_REGION) oldToNew[base + rOld] = rNew;
          else if (mapped !== rNew) {
            mayHaveShrunk = true;
            break;
          }
        }
      }
    }

    // 2. Check every old border edge incident to a touched chunk maps to a surviving new edge.
    for (let i = 0; i < n && !mayHaveShrunk; i++) {
      const c = chunks[i];
      const base = i * CHUNK_CELLS;
      const prev = oldEdges[i];
      const next = this.chunkEdges[c];
      for (let e = 0; e < prev.length; e += 2) {
        const rOldA = prev[e];
        const nbNode = prev[e + 1];
        const rNewA = oldToNew[base + rOldA];
        const nbChunk = (nbNode / NODE_STRIDE) | 0;
        const rOldB = nbNode - nbChunk * NODE_STRIDE;
        const nbIdx = touchedIdx[nbChunk];
        const rNewB = nbIdx >= 0 ? oldToNew[nbIdx * CHUNK_CELLS + rOldB] : rOldB;
        const targetNode = nbChunk * NODE_STRIDE + rNewB;
        if (!hasEdge(next, rNewA, targetNode)) {
          mayHaveShrunk = true;
          break;
        }
      }
    }

    for (let i = 0; i < n; i++) touchedIdx[chunks[i]] = -1;
    if (!mayHaveShrunk) {
      this.fastSkips++;
      this.lastVisited = 0;
    }
    return mayHaveShrunk;
  }

  /** Graph node of a cell, or -1 if the cell is blocked. */
  nodeOfCell(cell: number): number {
    const r = this.cellRegion[cell];
    if (r === NO_REGION) return -1;
    const { width } = this.g;
    const y = (cell / width) | 0;
    const x = cell - y * width;
    const chunk = (y >> 4) * this.g.chunksX + (x >> 4);
    return chunk * NODE_STRIDE + r;
  }

  /**
   * Labels every node reachable from each source with the index of the first
   * source that reached it. Returns, per source, its component index.
   */
  componentsOf(sourceCells: readonly number[]): Int32Array {
    this.fullChecks++;
    const comp = new Int32Array(sourceCells.length).fill(-1);
    const nodeComp = new Map<number, number>(); // lookup only, never iterated
    this.lastVisited = 0;
    for (let i = 0; i < sourceCells.length; i++) {
      const start = this.nodeOfCell(sourceCells[i]);
      if (start < 0) continue;
      const known = nodeComp.get(start);
      if (known !== undefined) {
        comp[i] = known;
        continue;
      }
      // BFS from start; tag every reached node with component i.
      this.nextStamp();
      let head = 0;
      let tail = 0;
      this.queue[tail++] = start;
      this.visitStamp[start] = this.stamp;
      while (head < tail) {
        const node = this.queue[head++];
        nodeComp.set(node, i);
        const chunk = (node / NODE_STRIDE) | 0;
        const local = node - chunk * NODE_STRIDE;
        const edges = this.chunkEdges[chunk];
        for (let e = 0; e < edges.length; e += 2) {
          if (edges[e] !== local) continue;
          const nb = edges[e + 1];
          if (this.visitStamp[nb] === this.stamp) continue;
          this.visitStamp[nb] = this.stamp;
          this.queue[tail++] = nb;
        }
      }
      this.lastVisited += tail;
      comp[i] = i;
    }
    return comp;
  }

  /** Same component? (Convenience for tests and AI.) */
  connected(cellA: number, cellB: number): boolean {
    const c = this.componentsOf([cellA, cellB]);
    return c[0] >= 0 && c[0] === c[1];
  }

  private nextStamp(): void {
    this.stamp = (this.stamp + 1) >>> 0;
    if (this.stamp === 0) {
      this.visitStamp.fill(0);
      this.stamp = 1;
    }
  }

  private labelChunk(chunk: number): void {
    const { width, chunksX, heights, terrain, flags } = this.g;
    const x0 = (chunk % chunksX) * CHUNK;
    const y0 = ((chunk / chunksX) | 0) * CHUNK;
    const region = this.cellRegion;
    for (let y = y0; y < y0 + CHUNK; y++) for (let x = x0; x < x0 + CHUNK; x++) region[y * width + x] = NO_REGION;
    let next = 0;
    const stack = this.stack;
    for (let y = y0; y < y0 + CHUNK; y++) {
      for (let x = x0; x < x0 + CHUNK; x++) {
        const start = y * width + x;
        if (region[start] !== NO_REGION || isBlockingTerrain(terrain[start])) continue;
        const label = next++;
        let sp = 0;
        stack[sp++] = start;
        region[start] = label;
        while (sp > 0) {
          const c = stack[--sp];
          const cy = (c / width) | 0;
          const cx = c - cy * width;
          // 4-neighbours inside this chunk, fixed order: -x, +x, -y, +y
          for (let k = 0; k < 4; k++) {
            let n: number;
            if (k === 0) {
              if (cx <= x0) continue;
              n = c - 1;
            } else if (k === 1) {
              if (cx >= x0 + CHUNK - 1) continue;
              n = c + 1;
            } else if (k === 2) {
              if (cy <= y0) continue;
              n = c - width;
            } else {
              if (cy >= y0 + CHUNK - 1) continue;
              n = c + width;
            }
            if (region[n] !== NO_REGION || !edgePassable(heights, terrain, flags, c, n)) continue;
            region[n] = label;
            stack[sp++] = n;
          }
        }
      }
    }
    this.chunkRegionCount[chunk] = next;
  }

  private buildEdges(chunk: number): void {
    const { width, chunksX, chunksY, heights, terrain, flags } = this.g;
    const ccx = chunk % chunksX;
    const ccy = (chunk / chunksX) | 0;
    const x0 = ccx * CHUNK;
    const y0 = ccy * CHUNK;
    const keys: number[] = [];
    const add = (a: number, b: number, nbChunk: number) => {
      const ra = this.cellRegion[a];
      const rb = this.cellRegion[b];
      if (ra === NO_REGION || rb === NO_REGION) return;
      if (!edgePassable(heights, terrain, flags, a, b)) return;
      keys.push(ra * 0x1000000 + nbChunk * NODE_STRIDE + rb);
    };
    for (let i = 0; i < CHUNK; i++) {
      if (ccx > 0) add((y0 + i) * width + x0, (y0 + i) * width + x0 - 1, chunk - 1);
      if (ccx < chunksX - 1) add((y0 + i) * width + x0 + CHUNK - 1, (y0 + i) * width + x0 + CHUNK, chunk + 1);
      if (ccy > 0) add(y0 * width + x0 + i, (y0 - 1) * width + x0 + i, chunk - chunksX);
      if (ccy < chunksY - 1) add((y0 + CHUNK - 1) * width + x0 + i, (y0 + CHUNK) * width + x0 + i, chunk + chunksX);
    }
    keys.sort((p, q) => p - q);
    const out: number[] = [];
    let prev = -1;
    for (const k of keys) {
      if (k === prev) continue;
      prev = k;
      out.push(Math.floor(k / 0x1000000), k % 0x1000000);
    }
    this.chunkEdges[chunk] = Int32Array.from(out);
  }
}

/** True if sorted [localRegion, neighbourNode] pairs contain `(local, targetNode)`. */
function hasEdge(edges: Int32Array, local: number, targetNode: number): boolean {
  let lo = 0;
  let hi = (edges.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const a = edges[mid << 1];
    if (a < local) lo = mid + 1;
    else if (a > local) hi = mid - 1;
    else {
      const b = edges[(mid << 1) + 1];
      if (b < targetNode) lo = mid + 1;
      else if (b > targetNode) hi = mid - 1;
      else return true;
    }
  }
  return false;
}
