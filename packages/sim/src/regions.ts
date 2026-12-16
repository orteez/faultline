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
  }

  rebuildAll(): void {
    const chunks = this.g.chunksX * this.g.chunksY;
    for (let c = 0; c < chunks; c++) this.labelChunk(c);
    for (let c = 0; c < chunks; c++) this.buildEdges(c);
  }

  /** Relabels `chunks` and refreshes edges of them and their neighbours. */
  rebuildChunks(chunks: readonly number[]): void {
    const { chunksX, chunksY } = this.g;
    const edgeSet = new Uint8Array(chunksX * chunksY);
    for (const c of chunks) {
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
