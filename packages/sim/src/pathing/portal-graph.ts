/**
 * Level 1 of ADR-0009: the chunk portal graph (HPA*-style), one per movement class.
 *
 * Borders. Every chunk owns its east border (shared with chunk + 1) and its south border (shared
 * with chunk + chunksX). Along a border, position `pos` (0..15) pairs cell a (inside the owner)
 * with cell b (inside the neighbour). An *entrance* is a maximal run of positions where a↔b is
 * passable and consecutive a cells and b cells are passable to each other. Its midpoint is a
 * *portal*, with one node per side.
 *
 * Node ids are stable and dense in a fixed space: id = ((chunk·2 + o)·16 + pos)·2 + side, with
 * o = 0 east / 1 south and side 0 = owner cell, side 1 = neighbour cell. So `id ^ 1` is the node on
 * the other side and iteration in ascending id is deterministic.
 *
 * Edges. Cross edges join the two sides of a portal (cost of the orthogonal step). Intra edges join
 * every pair of nodes inside one chunk with the chunk-local Dijkstra cost (ChunkSearch), stored as
 * an n×n Uint16 matrix per chunk (0xffff = not connected inside the chunk).
 *
 * Patching. `update(changedChunks)` rescans only the borders of changed chunks, rebuilds intra
 * edges of the changed chunks and of neighbours whose shared border changed, and bumps `epoch` iff
 * any node, cross cost or intra cost actually changed. Routes keyed to an older epoch are stale.
 */
import { CHUNK, CHUNK_SHIFT } from "../constants.ts";
import { edgePassable } from "../heightfield.ts";
import type { MoveClass } from "./classes.ts";
import { type ChunkSearch, localOf, type PathTerrain, refreshChunkCells } from "./local.ts";

export const NO_INTRA = 0xffff;
const POS = CHUNK;
const NODES_PER_CHUNK_SPACE = 2 * POS * 2;

export class PortalGraph {
  readonly cls: MoveClass;
  readonly nodeCap: number;
  /** Cell of each node id, -1 when the node does not exist. */
  readonly nodeCell: Int32Array;
  /** Cross-edge cost per portal (node id >> 1). */
  readonly crossCost: Uint16Array;
  /** Index of a node within its chunk's node list. */
  readonly nodeSlot: Uint8Array;
  /** Per chunk: node ids inside the chunk, ascending. */
  readonly chunkNodes: Int32Array[];
  /** Per chunk: n×n intra-chunk costs, row-major by node slot. */
  readonly intra: Uint16Array[];
  /** Bumped whenever the graph changes (nodes, cross or intra costs). */
  epoch = 1;
  /** Dense node numbering for route storage, valid for `denseEpoch`. */
  readonly dense: Int32Array;
  denseCount = 0;
  private denseEpoch = 0;

  /** Telemetry (not part of the state hash): borders rescanned and chunks whose intra edges were rebuilt. */
  borderScans = 0;
  chunkRebuilds = 0;

  /** Per cell: legal in-chunk step directions (bit k) for this class, as of the last refresh. */
  readonly mask: Uint8Array;
  /** Per cell: half-step cost for this class, as of the last refresh. */
  readonly cc: Uint8Array;

  private t: PathTerrain;
  private readonly chunksY: number;
  private readonly cellCost: Uint8Array;
  private readonly search: ChunkSearch;
  private readonly runA = new Int32Array(POS);
  private readonly runB = new Int32Array(POS);

  /**
   * `built` is the terrain the graph is first computed from, when that differs from the live terrain
   * `t` that later `update` calls read (snapshot restore). Same dimensions.
   */
  constructor(t: PathTerrain, cls: MoveClass, cellCost: Uint8Array, search: ChunkSearch, built: PathTerrain = t) {
    this.t = built;
    this.cls = cls;
    this.cellCost = cellCost;
    this.search = search;
    this.chunksY = t.chunksY;
    const chunks = t.chunksX * t.chunksY;
    this.mask = new Uint8Array(t.width * t.height);
    this.cc = new Uint8Array(t.width * t.height);
    for (let c = 0; c < chunks; c++) refreshChunkCells(built, cellCost, c, this.mask, this.cc);
    this.nodeCap = chunks * NODES_PER_CHUNK_SPACE;
    this.nodeCell = new Int32Array(this.nodeCap).fill(-1);
    this.crossCost = new Uint16Array(this.nodeCap >> 1);
    this.nodeSlot = new Uint8Array(this.nodeCap);
    this.dense = new Int32Array(this.nodeCap).fill(-1);
    this.chunkNodes = new Array<Int32Array>(chunks);
    this.intra = new Array<Uint16Array>(chunks);
    for (let c = 0; c < chunks; c++) {
      this.chunkNodes[c] = new Int32Array(0);
      this.intra[c] = new Uint16Array(0);
    }
    for (let c = 0; c < chunks; c++) {
      this.scanBorder(c, 0);
      this.scanBorder(c, 1);
    }
    for (let c = 0; c < chunks; c++) this.rebuildChunk(c);
    this.t = t;
  }

  get chunkCount(): number {
    return this.t.chunksX * this.chunksY;
  }

  /** Chunk that contains node `id`. */
  chunkOfNode(id: number): number {
    const bo = id >> 5; // chunk·2 + o
    const chunk = bo >> 1;
    if ((id & 1) === 0) return chunk;
    return (bo & 1) === 0 ? chunk + 1 : chunk + this.t.chunksX;
  }

  /** Direction code (E=0, S=2, W=4, N=6) of the cross step from node `id` to `id ^ 1`. */
  crossDir(id: number): number {
    const o = (id >> 5) & 1;
    const side = id & 1;
    return o === 0 ? (side === 0 ? 0 : 4) : side === 0 ? 2 : 6;
  }

  /**
   * Patches the graph after terrain edits in `changed` (ascending chunk ids). Returns true iff
   * the graph changed (and `epoch` was bumped).
   */
  update(changed: readonly number[]): boolean {
    const { chunksX } = this.t;
    const chunks = this.chunkCount;
    const borderDirty = new Uint8Array(chunks * 2);
    const chunkDirty = new Uint8Array(chunks);
    for (const c of changed) {
      refreshChunkCells(this.t, this.cellCost, c, this.mask, this.cc);
      chunkDirty[c] = 1;
      const cx = c % chunksX;
      const cy = (c / chunksX) | 0;
      borderDirty[c * 2] = 1;
      borderDirty[c * 2 + 1] = 1;
      if (cx > 0) borderDirty[(c - 1) * 2] = 1;
      if (cy > 0) borderDirty[(c - chunksX) * 2 + 1] = 1;
    }
    let changedAny = false;
    for (let bo = 0; bo < chunks * 2; bo++) {
      if (!borderDirty[bo]) continue;
      const r = this.scanBorder(bo >> 1, bo & 1);
      if (r === 0) continue;
      changedAny = true;
      if (r === 2) {
        // Node set changed: both chunks touching the border need new intra edges.
        const c = bo >> 1;
        chunkDirty[c] = 1;
        const nb = (bo & 1) === 0 ? c + 1 : c + chunksX;
        if (nb < chunks) chunkDirty[nb] = 1;
      }
    }
    for (let c = 0; c < chunks; c++) if (chunkDirty[c] && this.rebuildChunk(c)) changedAny = true;
    if (changedAny) this.epoch++;
    return changedAny;
  }

  /** Ensures `dense` numbers existing nodes 0..denseCount-1 in ascending id order. */
  ensureDense(): void {
    if (this.denseEpoch === this.epoch) return;
    let n = 0;
    const cell = this.nodeCell;
    for (let id = 0; id < this.nodeCap; id++) this.dense[id] = cell[id] >= 0 ? n++ : -1;
    this.denseCount = n;
    this.denseEpoch = this.epoch;
  }

  /**
   * Rescans one border. Returns 0 if unchanged, 1 if only cross costs changed, 2 if the node set
   * changed.
   */
  private scanBorder(chunk: number, o: number): number {
    const { width: W, chunksX } = this.t;
    const cx = chunk % chunksX;
    const cy = (chunk / chunksX) | 0;
    const base = ((chunk * 2 + o) * POS) << 1;
    if ((o === 0 && cx >= chunksX - 1) || (o === 1 && cy >= this.chunksY - 1)) return 0; // map edge
    this.borderScans++;
    const { heights, terrain, flags } = this.t;
    const x0 = cx << CHUNK_SHIFT;
    const y0 = cy << CHUNK_SHIFT;
    const A = this.runA;
    const B = this.runB;
    for (let p = 0; p < POS; p++) {
      A[p] = o === 0 ? (y0 + p) * W + x0 + CHUNK - 1 : (y0 + CHUNK - 1) * W + x0 + p;
      B[p] = o === 0 ? A[p] + 1 : A[p] + W;
    }
    let result = 0;
    let start = -1;
    for (let p = 0; p <= POS; p++) {
      const open = p < POS && edgePassable(heights, terrain, flags, A[p], B[p]);
      const continues =
        open &&
        start >= 0 &&
        edgePassable(heights, terrain, flags, A[p - 1], A[p]) &&
        edgePassable(heights, terrain, flags, B[p - 1], B[p]);
      if (start >= 0 && !continues) {
        // Close run [start, p-1]; clear any stale nodes inside it, set the midpoint.
        const mid = (start + p - 1) >> 1;
        for (let q = start; q < p; q++) {
          const id = base + q * 2;
          const want = q === mid;
          const exists = this.nodeCell[id] >= 0;
          if (want !== exists) result = 2;
          if (want) {
            this.nodeCell[id] = A[q];
            this.nodeCell[id + 1] = B[q];
            const cc = this.cc[A[q]] + this.cc[B[q]];
            if (this.crossCost[id >> 1] !== cc) {
              if (result === 0) result = 1;
              this.crossCost[id >> 1] = cc;
            }
          } else {
            this.nodeCell[id] = -1;
            this.nodeCell[id + 1] = -1;
          }
        }
        start = -1;
      }
      if (p === POS) break;
      if (open && start < 0) start = p;
      if (!open) {
        const id = base + p * 2;
        if (this.nodeCell[id] >= 0) result = 2;
        this.nodeCell[id] = -1;
        this.nodeCell[id + 1] = -1;
      }
    }
    return result;
  }

  /** Rebuilds a chunk's node list and intra matrix; returns true if either changed. */
  private rebuildChunk(chunk: number): boolean {
    this.chunkRebuilds++;
    const { chunksX } = this.t;
    const cx = chunk % chunksX;
    const cy = (chunk / chunksX) | 0;
    const ids: number[] = [];
    const addBorder = (owner: number, o: number, side: number) => {
      const base = ((owner * 2 + o) * POS) << 1;
      for (let p = 0; p < POS; p++) if (this.nodeCell[base + p * 2 + side] >= 0) ids.push(base + p * 2 + side);
    };
    if (cy > 0) addBorder(chunk - chunksX, 1, 1);
    if (cx > 0) addBorder(chunk - 1, 0, 1);
    addBorder(chunk, 0, 0);
    addBorder(chunk, 1, 0);
    ids.sort((a, b) => a - b);
    const n = ids.length;
    const nodes = Int32Array.from(ids);
    const mat = new Uint16Array(n * n).fill(NO_INTRA);
    const W = this.t.width;
    const s = this.search;
    for (let i = 0; i < n; i++) {
      this.nodeSlot[nodes[i]] = i;
      mat[i * n + i] = 0;
    }
    for (let i = 0; i < n - 1; i++) {
      s.begin();
      s.seed(localOf(W, this.nodeCell[nodes[i]]), 0, 0);
      for (let j = i + 1; j < n; j++) s.addTarget(localOf(W, this.nodeCell[nodes[j]]));
      s.run(W, this.t.chunksX, chunk, this.mask, this.cc);
      for (let j = i + 1; j < n; j++) {
        const c = s.cost[localOf(W, this.nodeCell[nodes[j]])];
        const v = Math.min(c, NO_INTRA);
        mat[i * n + j] = v;
        mat[j * n + i] = v;
      }
    }
    const oldNodes = this.chunkNodes[chunk];
    const oldMat = this.intra[chunk];
    this.chunkNodes[chunk] = nodes;
    this.intra[chunk] = mat;
    if (oldNodes.length !== n || oldMat.length !== mat.length) return true;
    for (let i = 0; i < n; i++) if (oldNodes[i] !== nodes[i]) return true;
    for (let i = 0; i < mat.length; i++) if (oldMat[i] !== mat[i]) return true;
    return false;
  }
}
