/**
 * Hierarchical pathfinding (ADR-0009, FL-016..018): portal graph per movement class, cached
 * per-(destination, chunk) flow fields, epoch invalidation and time-sliced rebuilds.
 *
 * Per tick (start of the movement system, `update`):
 *   1. Chunks whose World.chunkRevision moved since the last update (ascending) patch every built
 *      portal graph. A graph change bumps its epoch, which makes every route of that class stale.
 *   2. Up to ROUTE_REBUILDS_PER_TICK queued re-routes, ordered (waiting units desc, destId asc).
 *   3. Queued field builds, ordered (waiting units desc, chunk asc, destId asc), while the cell
 *      budget FIELD_REBUILD_CELLS_PER_TICK lasts (one build = CHUNK_CELLS). Builds whose route is
 *      still stale are skipped (no point building against an old route).
 * Requests left over are dropped; units still waiting re-request on the same tick they move.
 *
 * During movement (`steer`, ascending unit id), a unit resolves its goal cell + class to a
 * destination record (shared by every unit with the same goal) and samples the field of its
 * current chunk:
 *   - current field → use it (cache hit);
 *   - stale field   → keep using it and queue a rebuild (units keep the old field until the new
 *                     one is ready);
 *   - no field      → build it now (route first if needed), at most once per destination per tick
 *                     and URGENT_BUILDS_PER_TICK overall; otherwise queue and steer straight.
 * Everything is counted in work units, never time, so rebuild completion ticks are deterministic.
 *
 * State that steers units is in `hashInto` (the Sim's state hash): destination records, unit →
 * destination, cache metadata + per-field checksums, pending requests, graph epochs and the chunk
 * revisions consumed. Graph contents and route distances are derived from terrain, but from the
 * terrain at the time they were computed, which the current terrain need not equal:
 *   - an edit made after `update` (a Dozer finishing) is only consumed on the next tick, so
 *     `pathKey` and the graphs still describe the old terrain;
 *   - a graph first built between such an edit and that `update` already describes the new one;
 *   - a route stays current while the graph is unchanged, even if the terrain between its goal and
 *     the goal chunk's portals has changed since it was computed.
 * A snapshot therefore carries each of these differences (nothing when there is none).
 */
import {
  CHUNK,
  CHUNK_CELLS,
  CHUNK_SHIFT,
  FIELD_REBUILD_CELLS_PER_TICK,
  MAX_DESTS,
  MAX_ENTITIES,
  MAX_HEIGHT,
  ROUTE_REBUILDS_PER_TICK,
  URGENT_BUILDS_PER_TICK,
} from "../constants.ts";
import { fnv1aInt, fnv1aView } from "../hash.ts";
import { chunkOfCell } from "../heightfield.ts";
import { CellFlag, isBlockingTerrain } from "../terrain.ts";
import type { World } from "../world.ts";
import { cellCostTable, MOVE_CLASS_COUNT, type MoveClass } from "./classes.ts";
import { FlowCache, NO_KEY } from "./flow-cache.ts";
import { ChunkSearch, COST_INF, DIR_GOAL, DIR_NONE, localOf, type PathTerrain } from "./local.ts";
import { NO_INTRA, PortalGraph } from "./portal-graph.ts";

export const NO_DEST = 0xffff;
/** Most portal nodes one chunk can have: four borders of CHUNK positions each. */
const MAX_CHUNK_NODES = 4 * CHUNK;

/** Cells (ascending) whose pathing key differs from a reference, with the key they have. */
export interface KeyDiff {
  cells: Int32Array;
  keys: Uint16Array;
}

export interface PathingSnapshotData {
  lastRev: Uint32Array;
  pathRev: Uint32Array;
  graphEpochs: Uint32Array;
  dGoal: Int32Array;
  dClass: Uint8Array;
  dRouteVer: Uint32Array;
  dGraphEpoch: Uint32Array;
  dLastUsed: Int32Array;
  dUrgentTick: Int32Array;
  unitDest: Uint16Array;
  cacheKeyDest: Uint16Array;
  cacheKeyChunk: Uint16Array;
  cacheRev: Uint32Array;
  cacheRouteVer: Uint32Array;
  cacheLastUsed: Int32Array;
  cacheSum: Uint32Array;
  cacheSlots: { slot: number; dir: Uint8Array }[];
  routeReqIds: Int32Array;
  routeReqCounts: Uint16Array;
  fieldReqKeys: Int32Array;
  fieldReqCounts: Uint16Array;
  /** `pathKey` where it differs from the current terrain (edits not yet consumed). */
  pendingKeys: KeyDiff;
  /** Per class: the graph's terrain where it differs from `pathKey`. */
  graphKeys: KeyDiff[];
  /** Goal-to-portal costs of current routes (ascending `dest`) that the current terrain no longer gives. */
  routeSeeds: { dest: number; seeds: Uint32Array }[];
}

/** Telemetry counters (cumulative; never hashed, never read by the sim). */
export interface PathingStats {
  /** Field lookups by moving ground units. */
  lookups: number;
  /** Lookups that found a current field. */
  hits: number;
  /** Lookups that used a stale field while its rebuild was pending. */
  staleUses: number;
  /** Lookups with no field at all (unit steered straight this tick). */
  misses: number;
  /** Fields built on the same tick they were first needed. */
  urgentBuilds: number;
  /** Fields built from the time-sliced queue. */
  queuedBuilds: number;
  /** Cells processed by field builds (both kinds). */
  fieldCells: number;
  /** Destination routes computed (portal-graph Dijkstra). */
  routes: number;
  /** Portal-graph nodes settled by those routes. */
  routeNodes: number;
  /** Units that gave up after STUCK_LIMIT blocked ticks. */
  giveUps: number;
}

export class Pathing {
  readonly world: World;
  readonly cache = new FlowCache();
  readonly graphs: (PortalGraph | null)[] = [];
  readonly stats: PathingStats = {
    lookups: 0,
    hits: 0,
    staleUses: 0,
    misses: 0,
    urgentBuilds: 0,
    queuedBuilds: 0,
    fieldCells: 0,
    routes: 0,
    routeNodes: 0,
    giveUps: 0,
  };

  // Destination records.
  readonly dGoal = new Int32Array(MAX_DESTS).fill(-1);
  readonly dClass = new Uint8Array(MAX_DESTS);
  /** Route version (0 = never routed); bumped per route computation. */
  readonly dRouteVer = new Uint32Array(MAX_DESTS);
  /** Graph epoch the route was computed against. */
  readonly dGraphEpoch = new Uint32Array(MAX_DESTS);
  readonly dLastUsed = new Int32Array(MAX_DESTS).fill(-1);
  /** Tick of the last same-tick (urgent) build for this destination. */
  readonly dUrgentTick = new Int32Array(MAX_DESTS).fill(-1);
  /** Remaining distance per portal node (dense index of dGraphEpoch), COST_INF = unreachable. */
  private readonly dDist: (Uint32Array | null)[] = new Array<Uint32Array | null>(MAX_DESTS).fill(null);
  /** Goal-to-portal costs each route was computed from, MAX_CHUNK_NODES per destination. */
  private readonly dSeed = new Uint32Array(MAX_DESTS * MAX_CHUNK_NODES);
  private readonly seedScratch = new Uint32Array(MAX_CHUNK_NODES);
  /** (goal cell, class) → destination, NO_DEST if none. Lookup only. */
  private readonly destOfGoal: Uint16Array;
  /** Unit id → destination (NO_DEST if none). */
  readonly unitDest = new Uint16Array(MAX_ENTITIES).fill(NO_DEST);

  /** World chunk revisions already examined by `update`. */
  readonly lastRev: Uint32Array;
  /**
   * Pathing revision per chunk: bumped only when a cell's pathing key (height, ramp, terrain cost
   * class) changed, so cosmetic edits (grass → forest) keep fields and portals. Fields are keyed by it.
   */
  readonly pathRev: Uint32Array;
  /** Pathing key per cell as of the last update. */
  private readonly pathKey: Uint16Array;
  /**
   * Per class, cell → key where the graph was built from newer terrain than `pathKey` and its chunk
   * has not been patched since. Almost always empty.
   */
  private readonly graphKey: Map<number, number>[] = [];
  /** Terrain type → smallest equivalent type (same cost for every class, same blocking). */
  private readonly terrainKey = new Uint8Array(256);
  /**
   * Movement class → class whose graph, fields and destinations it uses. Classes whose rules and
   * costs are identical share everything (today Vehicle aliases Infantry: ADR-0008 has no
   * vehicle-only blockers yet), which halves graph work and lets mixed groups share fields.
   */
  readonly pathClass = new Uint8Array(MOVE_CLASS_COUNT);

  // Pending requests (made during movement, consumed by the next update).
  private readonly fieldReqCount: Uint16Array;
  private readonly fieldReqList: Int32Array;
  private fieldReqN = 0;
  private readonly routeReqCount = new Uint16Array(MAX_DESTS);
  private readonly routeReqList = new Int32Array(MAX_DESTS);
  private routeReqN = 0;

  private urgentLeft = URGENT_BUILDS_PER_TICK;
  private tick = 0;
  private readonly cellCost: Uint8Array[] = [];
  private readonly search = new ChunkSearch();
  private nodeDist: Uint32Array = new Uint32Array(0);
  private heap = new Float64Array(1024);
  private heapN = 0;
  private readonly chunks: number;

  constructor(world: World, waterSlowPct: number, mudSlowPct: number) {
    this.world = world;
    this.chunks = world.chunkCount;
    this.destOfGoal = new Uint16Array(world.cellCount * MOVE_CLASS_COUNT).fill(NO_DEST);
    this.lastRev = world.chunkRevision.slice();
    this.pathRev = new Uint32Array(this.chunks);
    this.pathKey = new Uint16Array(world.cellCount);
    this.fieldReqCount = new Uint16Array(MAX_DESTS * this.chunks);
    this.fieldReqList = new Int32Array(MAX_DESTS * this.chunks);
    for (let k = 0; k < MOVE_CLASS_COUNT; k++) {
      this.graphs.push(null);
      this.graphKey.push(new Map());
      this.cellCost.push(cellCostTable(waterSlowPct, mudSlowPct));
      this.pathClass[k] = k;
      for (let j = 0; j < k; j++) {
        if (this.pathClass[j] !== j) continue;
        let same = true;
        for (let t = 0; t < 256 && same; t++) same = this.cellCost[j][t] === this.cellCost[k][t];
        if (same) {
          this.pathClass[k] = j;
          break;
        }
      }
    }
    for (let t = 0; t < 256; t++) {
      this.terrainKey[t] = t;
      for (let u = 0; u < t; u++) {
        let same = isBlockingTerrain(u) === isBlockingTerrain(t);
        for (let k = 0; k < MOVE_CLASS_COUNT && same; k++) same = this.cellCost[k][u] === this.cellCost[k][t];
        if (same) {
          this.terrainKey[t] = u;
          break;
        }
      }
    }
    for (let c = 0; c < world.cellCount; c++) this.pathKey[c] = this.keyOf(c);
  }

  private keyOf(cell: number): number {
    const w = this.world;
    return w.heights[cell] | ((w.flags[cell] & CellFlag.Ramp) << 3) | (this.terrainKey[w.terrain[cell]] << 5);
  }

  /** Re-reads the pathing key of `chunk`'s cells; true if any changed. */
  private refreshKeys(chunk: number): boolean {
    const w = this.world;
    const W = w.width;
    const x0 = (chunk % w.chunksX) * CHUNK;
    const y0 = ((chunk / w.chunksX) | 0) * CHUNK;
    let changed = false;
    for (let y = y0; y < y0 + CHUNK; y++) {
      for (let c = y * W + x0; c < y * W + x0 + CHUNK; c++) {
        const k = this.keyOf(c);
        if (k !== this.pathKey[c]) {
          this.pathKey[c] = k;
          changed = true;
        }
      }
    }
    return changed;
  }

  /** Portal graph of `cls`, built on first use from the current terrain. */
  graph(cls: MoveClass): PortalGraph {
    let g = this.graphs[cls];
    if (!g) {
      if (this.pathClass[cls] !== cls) return this.graph(this.pathClass[cls] as MoveClass);
      g = new PortalGraph(this.world, cls, this.cellCost[cls], this.search);
      this.graphs[cls] = g;
      // Edits still waiting for `update` are already part of this graph.
      const pending = this.pendingKeys();
      for (const cell of pending.cells) this.graphKey[cls].set(cell, this.keyOf(cell));
      if (this.nodeDist.length < g.nodeCap) this.nodeDist = new Uint32Array(g.nodeCap);
    }
    return g;
  }

  // ---------------------------------------------------------------- per-tick update

  update(tick: number): void {
    this.tick = tick;
    this.urgentLeft = URGENT_BUILDS_PER_TICK;
    const w = this.world;
    // 1. Patch portal graphs for chunks edited since the last update.
    let changed: number[] | null = null;
    for (let c = 0; c < this.chunks; c++) {
      if (w.chunkRevision[c] === this.lastRev[c]) continue;
      this.lastRev[c] = w.chunkRevision[c];
      if (!this.refreshKeys(c)) continue;
      this.pathRev[c] = (this.pathRev[c] + 1) >>> 0;
      if (!changed) changed = [];
      changed.push(c);
    }
    if (changed) {
      for (const g of this.graphs) if (g) g.update(changed);
      for (const view of this.graphKey) {
        for (const cell of view.keys()) if (changed.includes(chunkOfCell(w, cell))) view.delete(cell);
      }
    }

    // 2. Queued re-routes.
    if (this.routeReqN > 0) {
      const counts = this.routeReqCount;
      const list = this.routeReqList.subarray(0, this.routeReqN);
      list.sort((a, b) => counts[b] - counts[a] || a - b);
      let left = ROUTE_REBUILDS_PER_TICK;
      for (let i = 0; i < list.length; i++) {
        const d = list[i];
        counts[d] = 0;
        if (left > 0 && this.dGoal[d] >= 0 && !this.routeCurrent(d)) {
          this.computeRoute(d);
          left--;
        }
      }
      this.routeReqN = 0;
    }

    // 3. Queued field builds within the cell budget.
    if (this.fieldReqN > 0) {
      const counts = this.fieldReqCount;
      const C = this.chunks;
      const list = this.fieldReqList.subarray(0, this.fieldReqN);
      list.sort((a, b) => counts[b] - counts[a] || (a % C) - (b % C) || a - b);
      let budget = FIELD_REBUILD_CELLS_PER_TICK;
      for (let i = 0; i < list.length; i++) {
        const key = list[i];
        counts[key] = 0;
        if (budget < CHUNK_CELLS) continue;
        const chunk = key % C;
        const d = (key - chunk) / C;
        if (this.dGoal[d] < 0 || !this.routeCurrent(d)) continue;
        const slot = this.cache.find(d, chunk);
        if (slot >= 0 && this.fieldCurrent(slot, d, chunk)) continue;
        this.buildField(d, chunk, this.cache.claim(d, chunk));
        this.stats.queuedBuilds++;
        budget -= CHUNK_CELLS;
      }
      this.fieldReqN = 0;
    }
  }

  // ---------------------------------------------------------------- steering

  /**
   * Direction (0..7, DIR_GOAL, or DIR_NONE = steer straight) for unit `id` of class `cls` standing
   * on `cell`, heading for `goalCell`. `weight` ≥ 1 is its vote for queued rebuilds.
   */
  steer(id: number, cls: MoveClass, cell: number, goalCell: number, weight: number): number {
    const d = this.acquire(id, this.pathClass[cls] as MoveClass, goalCell);
    if (d === NO_DEST) return DIR_NONE;
    const w = this.world;
    const W = w.width;
    const y = (cell / W) | 0;
    const chunk = ((y >> CHUNK_SHIFT) * w.chunksX + ((cell - y * W) >> CHUNK_SHIFT)) | 0;
    const li = localOf(W, cell);
    const cache = this.cache;
    const slot = cache.find(d, chunk);
    this.stats.lookups++;
    const routeOk = this.routeCurrent(d);
    if (slot >= 0 && routeOk && this.fieldCurrent(slot, d, chunk)) {
      this.stats.hits++;
      cache.lastUsed[slot] = this.tick;
      return cache.dir[slot * CHUNK_CELLS + li];
    }
    if (!routeOk) this.requestRoute(d, weight);
    this.requestField(d, chunk, weight);
    if (slot >= 0) {
      this.stats.staleUses++;
      cache.lastUsed[slot] = this.tick;
      return cache.dir[slot * CHUNK_CELLS + li];
    }
    if (this.urgentLeft > 0 && this.dUrgentTick[d] !== this.tick) {
      this.urgentLeft--;
      this.dUrgentTick[d] = this.tick;
      if (!routeOk) this.computeRoute(d);
      const s = cache.claim(d, chunk);
      this.buildField(d, chunk, s);
      this.stats.urgentBuilds++;
      return cache.dir[s * CHUNK_CELLS + li];
    }
    this.stats.misses++;
    return DIR_NONE;
  }

  /** Destination record for (goal, cls), shared by every unit with that goal. NO_DEST if the pool is exhausted. */
  acquire(id: number, cls: MoveClass, goalCell: number): number {
    let d = this.unitDest[id];
    if (d !== NO_DEST && this.dGoal[d] === goalCell && this.dClass[d] === cls) {
      this.dLastUsed[d] = this.tick;
      return d;
    }
    const key = goalCell * MOVE_CLASS_COUNT + cls;
    d = this.destOfGoal[key];
    if (d === NO_DEST) {
      d = this.allocDest();
      if (d === NO_DEST) return NO_DEST;
      this.dGoal[d] = goalCell;
      this.dClass[d] = cls;
      this.dRouteVer[d] = 0;
      this.dGraphEpoch[d] = 0;
      this.dUrgentTick[d] = -1;
      this.destOfGoal[key] = d;
    }
    this.unitDest[id] = d;
    this.dLastUsed[d] = this.tick;
    return d;
  }

  /** Lowest free record, else the least recently used one not used this tick (ties → lowest id). */
  private allocDest(): number {
    let best = NO_DEST;
    for (let d = 0; d < MAX_DESTS; d++) {
      if (this.dGoal[d] < 0) return d;
      if (this.dLastUsed[d] >= this.tick) continue;
      if (best === NO_DEST || this.dLastUsed[d] < this.dLastUsed[best]) best = d;
    }
    if (best !== NO_DEST) {
      this.destOfGoal[this.dGoal[best] * MOVE_CLASS_COUNT + this.dClass[best]] = NO_DEST;
      this.cache.purgeDest(best);
    }
    return best;
  }

  routeCurrent(d: number): boolean {
    const g = this.graphs[this.dClass[d]];
    return this.dRouteVer[d] !== 0 && g !== null && this.dGraphEpoch[d] === g.epoch;
  }

  private fieldCurrent(slot: number, d: number, chunk: number): boolean {
    const c = this.cache;
    return c.rev[slot] === this.pathRev[chunk] && c.routeVer[slot] === this.dRouteVer[d];
  }

  private requestRoute(d: number, weight: number): void {
    if (this.routeReqCount[d] === 0) this.routeReqList[this.routeReqN++] = d;
    this.routeReqCount[d] = Math.min(0xffff, this.routeReqCount[d] + weight);
  }

  private requestField(d: number, chunk: number, weight: number): void {
    const key = d * this.chunks + chunk;
    if (this.fieldReqCount[key] === 0) this.fieldReqList[this.fieldReqN++] = key;
    this.fieldReqCount[key] = Math.min(0xffff, this.fieldReqCount[key] + weight);
  }

  // ---------------------------------------------------------------- builders

  /** Reverse Dijkstra on the portal graph from the goal: remaining distance for every node. */
  computeRoute(d: number): void {
    const cls = this.dClass[d] as MoveClass;
    const g = this.graph(cls);
    this.computeRouteDistances(d, g, this.goalSeeds(d, g));
    this.dRouteVer[d] = (this.dRouteVer[d] + 1) >>> 0 || 1;
    this.dGraphEpoch[d] = g.epoch;
    this.stats.routes++;
  }

  private goalChunk(d: number): number {
    return chunkOfCell(this.world, this.dGoal[d]);
  }

  /**
   * Cost from the goal of `d` to each portal node of its chunk (by node slot, COST_INF = unreachable),
   * from the current terrain. The returned array is reused by the next call.
   */
  private goalSeeds(d: number, g: PortalGraph): Uint32Array {
    const w = this.world;
    const W = w.width;
    const goal = this.dGoal[d];
    const gc = this.goalChunk(d);
    const nodes = g.chunkNodes[gc];
    const seeds = this.seedScratch.subarray(0, nodes.length);
    seeds.fill(COST_INF);
    if (isBlockingTerrain(w.terrain[goal])) return seeds;
    const s = this.search;
    s.begin();
    s.seed(localOf(W, goal), 0, DIR_GOAL);
    s.run(W, w.chunksX, gc, g.mask, g.cc);
    for (let i = 0; i < nodes.length; i++) seeds[i] = s.cost[localOf(W, g.nodeCell[nodes[i]])];
    return seeds;
  }

  private computeRouteDistances(d: number, g: PortalGraph, seeds: Uint32Array): void {
    g.ensureDense();
    this.dSeed.set(seeds, d * MAX_CHUNK_NODES);
    const dist = this.nodeDist;
    dist.fill(COST_INF, 0, g.nodeCap);
    this.heapN = 0;
    const goalNodes = g.chunkNodes[this.goalChunk(d)];
    for (let i = 0; i < goalNodes.length; i++) {
      const c = seeds[i];
      if (c === COST_INF) continue;
      dist[goalNodes[i]] = c;
      this.heapPush(c * 65536 + goalNodes[i]);
    }
    let settled = 0;
    while (this.heapN > 0) {
      const key = this.heapPop();
      const node = key % 65536;
      const cost = (key - node) / 65536;
      if (cost !== dist[node]) continue;
      settled++;
      const other = node ^ 1;
      if (g.nodeCell[other] >= 0) {
        const nc = cost + g.crossCost[node >> 1];
        if (nc < dist[other]) {
          dist[other] = nc;
          this.heapPush(nc * 65536 + other);
        }
      }
      const chunk = g.chunkOfNode(node);
      const nodes = g.chunkNodes[chunk];
      const mat = g.intra[chunk];
      const n = nodes.length;
      const row = g.nodeSlot[node] * n;
      for (let t = 0; t < n; t++) {
        const v = mat[row + t];
        if (v === NO_INTRA || t * n === row) continue;
        const m = nodes[t];
        const nc = cost + v;
        if (nc < dist[m]) {
          dist[m] = nc;
          this.heapPush(nc * 65536 + m);
        }
      }
    }
    let out = this.dDist[d];
    if (!out || out.length < g.denseCount) {
      out = new Uint32Array(Math.max(g.denseCount, 64));
      this.dDist[d] = out;
    }
    const dense = g.dense;
    for (let id = 0; id < g.nodeCap; id++) if (dense[id] >= 0) out[dense[id]] = dist[id];
    this.stats.routeNodes += settled;
  }

  /** Integrates the field of (d, chunk) from the goal (if inside) and exit portals, into `slot`. */
  private buildField(d: number, chunk: number, slot: number): void {
    const cls = this.dClass[d] as MoveClass;
    const g = this.graph(cls);
    const w = this.world;
    const W = w.width;
    const s = this.search;
    const dist = this.dDist[d] as Uint32Array;
    s.begin();
    const goal = this.dGoal[d];
    const gy = (goal / W) | 0;
    const gc = (gy >> CHUNK_SHIFT) * w.chunksX + ((goal - gy * W) >> CHUNK_SHIFT);
    if (gc === chunk && !isBlockingTerrain(w.terrain[goal])) s.seed(localOf(W, goal), 0, DIR_GOAL);
    const nodes = g.chunkNodes[chunk];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const dv = dist[g.dense[node ^ 1]];
      if (dv === COST_INF) continue;
      s.seed(localOf(W, g.nodeCell[node]), dv + g.crossCost[node >> 1], g.crossDir(node));
    }
    s.run(W, w.chunksX, chunk, g.mask, g.cc);
    this.cache.store(slot, s.dir, this.pathRev[chunk], this.dRouteVer[d], this.tick);
    this.stats.fieldCells += CHUNK_CELLS;
  }

  private heapPush(key: number): void {
    if (this.heapN === this.heap.length) {
      const next = new Float64Array(this.heap.length * 2);
      next.set(this.heap);
      this.heap = next;
    }
    const h = this.heap;
    let i = this.heapN++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (h[p] <= key) break;
      h[i] = h[p];
      i = p;
    }
    h[i] = key;
  }

  private heapPop(): number {
    const h = this.heap;
    const top = h[0];
    const last = h[--this.heapN];
    const n = this.heapN;
    let i = 0;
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

  // ---------------------------------------------------------------- hash

  /** Mixes all movement-relevant pathing state into `h` (fixed order). */
  hashInto(h: number, highWater: number): number {
    let x = fnv1aView(this.lastRev, h);
    x = fnv1aView(this.pathRev, x);
    for (const g of this.graphs) x = fnv1aInt(g ? g.epoch : 0, x);
    x = fnv1aView(this.dGoal, x);
    x = fnv1aView(this.dClass, x);
    x = fnv1aView(this.dRouteVer, x);
    x = fnv1aView(this.dGraphEpoch, x);
    x = fnv1aView(this.dLastUsed, x);
    x = fnv1aView(this.dUrgentTick, x);
    x = fnv1aView(this.unitDest.subarray(0, highWater), x);
    for (const col of this.cache.hashColumns()) x = fnv1aView(col, x);
    x = fnv1aInt(this.routeReqN, x);
    for (let i = 0; i < this.routeReqN; i++) {
      x = fnv1aInt(this.routeReqList[i], x);
      x = fnv1aInt(this.routeReqCount[this.routeReqList[i]], x);
    }
    x = fnv1aInt(this.fieldReqN, x);
    for (let i = 0; i < this.fieldReqN; i++) {
      x = fnv1aInt(this.fieldReqList[i], x);
      x = fnv1aInt(this.fieldReqCount[this.fieldReqList[i]], x);
    }
    return x >>> 0;
  }

  // ---------------------------------------------------------------- snapshots

  /** `pathKey` where the terrain has changed since `update` last read it. */
  private pendingKeys(): KeyDiff {
    const cells: number[] = [];
    for (let c = 0; c < this.world.cellCount; c++) if (this.keyOf(c) !== this.pathKey[c]) cells.push(c);
    return { cells: Int32Array.from(cells), keys: Uint16Array.from(cells, (c) => this.pathKey[c]) };
  }

  private graphKeys(cls: number): KeyDiff {
    const view = this.graphKey[cls];
    const cells = Int32Array.from(view.keys()).sort();
    return { cells, keys: Uint16Array.from(cells, (c) => view.get(c) as number) };
  }

  private staleSeeds(): { dest: number; seeds: Uint32Array }[] {
    const out: { dest: number; seeds: Uint32Array }[] = [];
    for (let d = 0; d < MAX_DESTS; d++) {
      if (this.dGoal[d] < 0 || !this.routeCurrent(d)) continue;
      const fresh = this.goalSeeds(d, this.graphs[this.dClass[d]] as PortalGraph);
      const at = d * MAX_CHUNK_NODES;
      if (fresh.every((v, i) => v === this.dSeed[at + i])) continue;
      out.push({ dest: d, seeds: this.dSeed.slice(at, at + fresh.length) });
    }
    return out;
  }

  /** Throws unless `diff` is a well-formed list of cells and pathing keys. */
  private checkKeyDiff(diff: KeyDiff, name: string): void {
    const { cells, keys } = diff;
    if (cells.length !== keys.length) throw new Error(`state snapshot ${name} length mismatch`);
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (c < 0 || c >= this.world.cellCount || (i > 0 && c <= cells[i - 1])) {
        throw new Error(`state snapshot ${name} has an invalid cell ${c}`);
      }
      const k = keys[i];
      const t = k >> 5;
      if ((k & 15) > MAX_HEIGHT || t > 0xff || this.terrainKey[t] !== t) {
        throw new Error(`state snapshot ${name} has an invalid key ${k}`);
      }
    }
  }

  /** The current terrain as pathing sees it, with `diffs` applied in order. */
  private terrainWith(diffs: readonly KeyDiff[]): PathTerrain {
    const w = this.world;
    if (diffs.every((d) => d.cells.length === 0)) return w;
    const heights = w.heights.slice();
    const terrain = w.terrain.slice();
    const flags = w.flags.slice();
    for (const { cells, keys } of diffs) {
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        const k = keys[i];
        heights[c] = k & 15;
        flags[c] = (flags[c] & ~CellFlag.Ramp) | ((k >> 3) & CellFlag.Ramp);
        terrain[c] = k >> 5;
      }
    }
    const { width, height, chunksX, chunksY } = w;
    return { width, height, chunksX, chunksY, heights, terrain, flags };
  }

  captureSnapshotData(highWater: number): PathingSnapshotData {
    const graphEpochs = new Uint32Array(MOVE_CLASS_COUNT);
    for (let i = 0; i < this.graphs.length; i++) {
      const g = this.graphs[i];
      graphEpochs[i] = g ? g.epoch : 0;
    }
    const cache = this.cache;
    const cacheSlots: { slot: number; dir: Uint8Array }[] = [];
    for (let s = 0; s < cache.slots; s++) {
      if (cache.keyDest[s] !== NO_KEY) {
        const start = s * CHUNK_CELLS;
        cacheSlots.push({ slot: s, dir: cache.dir.slice(start, start + CHUNK_CELLS) });
      }
    }
    const routeReqIds = new Int32Array(this.routeReqN);
    const routeReqCounts = new Uint16Array(this.routeReqN);
    for (let i = 0; i < this.routeReqN; i++) {
      const id = this.routeReqList[i];
      routeReqIds[i] = id;
      routeReqCounts[i] = this.routeReqCount[id];
    }
    const fieldReqKeys = new Int32Array(this.fieldReqN);
    const fieldReqCounts = new Uint16Array(this.fieldReqN);
    for (let i = 0; i < this.fieldReqN; i++) {
      const key = this.fieldReqList[i];
      fieldReqKeys[i] = key;
      fieldReqCounts[i] = this.fieldReqCount[key];
    }
    return {
      lastRev: this.lastRev.slice(),
      pathRev: this.pathRev.slice(),
      graphEpochs,
      dGoal: this.dGoal.slice(),
      dClass: this.dClass.slice(),
      dRouteVer: this.dRouteVer.slice(),
      dGraphEpoch: this.dGraphEpoch.slice(),
      dLastUsed: this.dLastUsed.slice(),
      dUrgentTick: this.dUrgentTick.slice(),
      unitDest: this.unitDest.slice(0, highWater),
      cacheKeyDest: cache.keyDest.slice(),
      cacheKeyChunk: cache.keyChunk.slice(),
      cacheRev: cache.rev.slice(),
      cacheRouteVer: cache.routeVer.slice(),
      cacheLastUsed: cache.lastUsed.slice(),
      cacheSum: cache.sum.slice(),
      cacheSlots,
      routeReqIds,
      routeReqCounts,
      fieldReqKeys,
      fieldReqCounts,
      pendingKeys: this.pendingKeys(),
      graphKeys: this.graphKey.map((_, k) => this.graphKeys(k)),
      routeSeeds: this.staleSeeds(),
    };
  }

  restoreSnapshotData(data: PathingSnapshotData, tick: number): void {
    this.tick = tick;
    this.lastRev.set(data.lastRev);
    this.pathRev.set(data.pathRev);
    for (let c = 0; c < this.world.cellCount; c++) this.pathKey[c] = this.keyOf(c);
    const pending = data.pendingKeys;
    this.checkKeyDiff(pending, "pending edit list");
    for (let i = 0; i < pending.cells.length; i++) this.pathKey[pending.cells[i]] = pending.keys[i];

    for (let k = 0; k < MOVE_CLASS_COUNT; k++) {
      const epoch = data.graphEpochs[k] ?? 0;
      const own = data.graphKeys[k];
      this.checkKeyDiff(own, "graph edit list");
      this.graphKey[k].clear();
      if (epoch > 0) {
        for (let i = 0; i < own.cells.length; i++) this.graphKey[k].set(own.cells[i], own.keys[i]);
        const built = this.terrainWith([pending, own]);
        const g = new PortalGraph(this.world, k as MoveClass, this.cellCost[k], this.search, built);
        g.epoch = epoch;
        this.graphs[k] = g;
        if (this.nodeDist.length < g.nodeCap) this.nodeDist = new Uint32Array(g.nodeCap);
      } else {
        this.graphs[k] = null;
      }
    }

    this.dGoal.set(data.dGoal);
    this.dClass.set(data.dClass);
    this.dRouteVer.set(data.dRouteVer);
    this.dGraphEpoch.set(data.dGraphEpoch);
    this.dLastUsed.set(data.dLastUsed);
    this.dUrgentTick.set(data.dUrgentTick);
    this.dDist.fill(null);
    this.destOfGoal.fill(NO_DEST);
    const stored = data.routeSeeds;
    let next = 0;
    for (let d = 0; d < MAX_DESTS; d++) {
      const goal = this.dGoal[d];
      if (goal >= 0) {
        this.destOfGoal[goal * MOVE_CLASS_COUNT + this.dClass[d]] = d;
        if (this.routeCurrent(d)) {
          const g = this.graphs[this.dClass[d]] as PortalGraph;
          let seeds: Uint32Array;
          if (stored[next]?.dest === d) {
            seeds = stored[next++].seeds;
            if (seeds.length !== g.chunkNodes[this.goalChunk(d)].length) {
              throw new Error(`state snapshot route ${d} seed count mismatch`);
            }
          } else seeds = this.goalSeeds(d, g);
          this.computeRouteDistances(d, g, seeds);
        }
      }
    }
    // Entries must name current routes in ascending order, so every one has been used.
    if (next !== stored.length) throw new Error("state snapshot route seeds name no current route");

    this.unitDest.fill(NO_DEST);
    this.unitDest.set(data.unitDest, 0);

    const cache = this.cache;
    cache.keyDest.set(data.cacheKeyDest);
    cache.keyChunk.set(data.cacheKeyChunk);
    cache.rev.set(data.cacheRev);
    cache.routeVer.set(data.cacheRouteVer);
    cache.lastUsed.set(data.cacheLastUsed);
    cache.sum.set(data.cacheSum);
    cache.dir.fill(0);
    for (let i = 0; i < data.cacheSlots.length; i++) {
      const entry = data.cacheSlots[i];
      cache.dir.set(entry.dir, entry.slot * CHUNK_CELLS);
    }

    this.routeReqCount.fill(0);
    this.routeReqN = data.routeReqIds.length;
    for (let i = 0; i < this.routeReqN; i++) {
      const id = data.routeReqIds[i];
      this.routeReqList[i] = id;
      this.routeReqCount[id] = data.routeReqCounts[i];
    }

    this.fieldReqCount.fill(0);
    this.fieldReqN = data.fieldReqKeys.length;
    for (let i = 0; i < this.fieldReqN; i++) {
      const key = data.fieldReqKeys[i];
      this.fieldReqList[i] = key;
      this.fieldReqCount[key] = data.fieldReqCounts[i];
    }
  }
}
