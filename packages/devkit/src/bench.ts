/**
 * `fl bench sim` — tick-time distribution of a headless sim under load (ADR-0015: p95 < 8 ms
 * per tick in the worker). Wall-clock is measured here, never inside the sim.
 */
import { performance } from "node:perf_hooks";
import { fromInt, Rng } from "@faultline/fixed";
import { type Command, CommandKind, MAX_UNITS_PER_COMMAND, NO_UNIT } from "@faultline/protocol";
import {
  CELL_POS_SHIFT,
  CHUNK,
  CHUNK_SHIFT,
  EntityType,
  FOG_UPDATE_TICKS,
  NO_DEST,
  NO_ENTITY,
  SIM_VERSION,
  type Sim,
} from "@faultline/sim";
import { newSim } from "./sim-adapter.ts";

export const TICK_BUDGET_P95_MS = 8;
export const EDIT_FIELD_BUDGET_TICKS = 2;

export const BENCH_SCENES = ["default", "units300", "terraform_path_2tick", "fog"] as const;
export type BenchScene = (typeof BENCH_SCENES)[number];

export interface BenchOptions {
  /** Total sim entities to reach (starting entities included). Default 400 (ADR-0015 perf target). */
  entities?: number;
  ticks?: number;
  warmup?: number;
  seed?: number;
  width?: number;
  height?: number;
  players?: number;
  /** Re-issue move orders every N ticks so pathing/movement stays busy. */
  reorderEvery?: number;
}

export interface BenchResult {
  scene: "default" | "units300";
  simVersion: number;
  /** Entities alive when measurement started (after spawning). */
  entities: number;
  /** Entities alive at the end (combat kills some). */
  entitiesEnd: number;
  ticks: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
  ticksPerSec: number;
  budgetMs: number;
  pass: boolean;
}

export interface TerraformPathBenchOptions {
  /** Number of terrain edits to measure. Default 20. */
  edits?: number;
  seed?: number;
  width?: number;
  height?: number;
}

export interface TerraformPathBenchResult {
  scene: "terraform_path_2tick";
  simVersion: number;
  edits: number;
  editToFieldTicksP50: number;
  editToFieldTicksP95: number;
  editToFieldTicksMax: number;
  stepMsP50: number;
  stepMsP95: number;
  budgetTicks: number;
  pass: boolean;
}

/** ADR-0033 visibility budget at 400 entities on 256×256. */
export const FOG_BUDGET_AVG_MS = 0.5;
export const FOG_BUDGET_UPDATE_MS = 2;

export interface FogBenchResult {
  scene: "fog";
  simVersion: number;
  entities: number;
  entitiesEnd: number;
  ticks: number;
  /** Cost of one visibility rebuild. */
  updateMeanMs: number;
  updateP95Ms: number;
  updateMaxMs: number;
  /** Rebuild cost spread over every tick. */
  amortizedMs: number;
  /** Whole tick with fog on. */
  tickP50: number;
  tickP95: number;
  tickMax: number;
  budgetAvgMs: number;
  budgetUpdateMs: number;
  budgetMs: number;
  pass: boolean;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function aliveUnits(sim: Sim, player: number): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++)
    if (e.alive[id] && e.owner[id] === player && e.type[id] !== EntityType.Hub) out.push(id);
  return out;
}

function countAlive(sim: Sim): number {
  const e = sim.world.entities;
  let n = 0;
  for (let id = 0; id < e.highWater; id++) if (e.alive[id]) n++;
  return n;
}

/**
 * Spawns real content units (cycling through every non-super, non-terraformer def) spread over the map
 * until `target` entities are alive, so movement, targeting and combat all carry load.
 */
function populate(sim: Sim, target: number, rng: Rng): void {
  const defs = sim.content.units
    .map((u, i) => ({ u, i }))
    .filter(({ u }) => u.role !== "super" && !u.canTerraform)
    .map(({ i }) => i);
  const wM = sim.world.width * 2;
  const hM = sim.world.height * 2;
  const players = sim.config.players;
  let alive = countAlive(sim);
  for (let k = 0; alive < target; k++) {
    const id = sim.spawnUnit(
      defs[k % defs.length],
      k % players,
      fromInt(rng.nextRange(8, wM - 8)),
      fromInt(rng.nextRange(8, hM - 8)),
    );
    if (id === NO_ENTITY) break;
    alive++;
  }
}

function moveOrders(sim: Sim, rng: Rng): Command[] {
  const out: Command[] = [];
  const wM = sim.world.width * 2;
  const hM = sim.world.height * 2;
  for (let p = 0; p < sim.config.players; p++) {
    const units = aliveUnits(sim, p);
    for (let k = 0; k < units.length; k += MAX_UNITS_PER_COMMAND) {
      out.push({
        kind: CommandKind.Move,
        player: p,
        flags: 0,
        units: units.slice(k, k + MAX_UNITS_PER_COMMAND),
        x: fromInt(rng.nextRange(8, wM - 8)),
        y: fromInt(rng.nextRange(8, hM - 8)),
      });
    }
  }
  return out;
}

export function benchSim(o: BenchOptions = {}, scene: "default" | "units300" = "default"): BenchResult {
  const ticks = o.ticks ?? 1000;
  const warmup = o.warmup ?? Math.min(100, ticks);
  const every = o.reorderEvery ?? 100;
  const sim = newSim(o.seed ?? 1, { width: o.width ?? 128, height: o.height ?? 128, players: o.players ?? 2 });
  const rng = new Rng((o.seed ?? 1) ^ 0x5eed);
  populate(sim, o.entities ?? (scene === "units300" ? 302 : 400), rng);
  const entities = countAlive(sim);
  const samples: number[] = [];
  for (let i = 0; i < warmup + ticks; i++) {
    const cmds = i % every === 0 ? moveOrders(sim, rng) : [];
    const t0 = performance.now();
    sim.step(cmds);
    const dt = performance.now() - t0;
    if (i >= warmup) samples.push(dt);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const total = samples.reduce((a, b) => a + b, 0);
  const p95 = percentile(sorted, 95);
  return {
    scene,
    simVersion: SIM_VERSION,
    entities,
    entitiesEnd: countAlive(sim),
    ticks,
    p50: percentile(sorted, 50),
    p95,
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1] ?? 0,
    mean: samples.length ? total / samples.length : 0,
    ticksPerSec: total > 0 ? (ticks * 1000) / total : Number.POSITIVE_INFINITY,
    budgetMs: TICK_BUDGET_P95_MS,
    pass: p95 < TICK_BUDGET_P95_MS,
  };
}

/** v0.1 exit-gate scene: 300 active moving/fighting units (FL-034, ROADMAP v0.1). */
export function benchUnits300(o: Omit<BenchOptions, "entities"> = {}): BenchResult {
  return benchSim({ ...o, entities: 302 }, "units300");
}

/**
 * v0.1 exit-gate micro-bench `terraform_path_2tick` (FL-034, ROADMAP v0.1):
 * Issues terrain edits inside chunks currently traversed by marching units and measures how many
 * sim ticks elapse until the chunk's cached flow field is rebuilt against the new pathRev & route.
 * Target: p95 ≤ 2 ticks.
 */
export function benchTerraformPath(o: TerraformPathBenchOptions = {}): TerraformPathBenchResult {
  const targetEdits = o.edits ?? 20;
  const width = o.width ?? 128;
  const height = o.height ?? 128;
  const sim = newSim(o.seed ?? 7, { width, height, players: 2, chargeTerraform: false });
  const w = sim.world;
  const e = w.entities;
  // Flatten soft ground outside hubs so every edit in the middle chunks commits deterministically.
  w.heights.fill(3);
  w.baseHeights.fill(3);
  w.terrain.fill(0);
  for (let i = 0; i < w.flags.length; i++) w.flags[i] &= 1 << 2; // keep Footprint only
  w.regions.rebuildAll();

  // Spawn a platoon of 30 ground units marching back and forth across middle chunks.
  const rifle = sim.content.unitForRole(sim.players.faction[0], "starterInfantry");
  for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.isUnit(id)) e.destroy(id);
  const units: number[] = [];
  for (let i = 0; i < 30; i++) {
    units.push(sim.spawnUnit(rifle, 0, fromInt(24 + (i % 6) * 3), fromInt(120 + Math.floor(i / 6) * 3)));
  }

  let goalRight = true;
  const issueMarch = () => {
    const gx = fromInt(goalRight ? width * 2 - 24 : 24);
    const gy = fromInt(height);
    goalRight = !goalRight;
    sim.step([{ kind: CommandKind.Move, player: 0, flags: 0, units, x: gx, y: gy }]);
  };
  issueMarch();
  // Warm up flow fields for 3 ticks.
  for (let k = 0; k < 3; k++) sim.step([]);

  const latencies: number[] = [];
  const stepMs: number[] = [];
  let delta = 1;

  for (let attempt = 0; latencies.length < targetEdits && attempt < targetEdits * 4; attempt++) {
    // Pick a moving unit that already has a destination and is outside the goal chunk.
    let probe = -1;
    let dest = NO_DEST;
    let ch = -1;
    let ux = 0;
    let uy = 0;
    for (const id of units) {
      if (!e.alive[id] || !e.moving[id]) continue;
      const d = sim.pathing.unitDest[id];
      if (d === NO_DEST) continue;
      const cx = e.posX[id] >> CELL_POS_SHIFT;
      const cy = e.posY[id] >> CELL_POS_SHIFT;
      const c = (cy >> CHUNK_SHIFT) * w.chunksX + (cx >> CHUNK_SHIFT);
      const goalCell = sim.pathing.dGoal[d];
      const gx = goalCell % w.width;
      const gy = (goalCell / w.width) | 0;
      const gc = (gy >> CHUNK_SHIFT) * w.chunksX + (gx >> CHUNK_SHIFT);
      if (c === gc) continue;
      if (sim.pathing.cache.find(d, c) >= 0) {
        probe = id;
        dest = d;
        ch = c;
        ux = (c % w.chunksX) * CHUNK + 8;
        uy = Math.floor(c / w.chunksX) * CHUNK + 8;
        break;
      }
    }
    if (probe < 0) {
      issueMarch();
      sim.step([]);
      continue;
    }

    const revBefore = sim.pathing.pathRev[ch];
    const editTick = sim.tick;
    const t0 = performance.now();
    sim.step([{ kind: CommandKind.Terraform, player: 0, unit: NO_UNIT, cx: ux, cy: uy, radius: 1, delta }]);
    stepMs.push(performance.now() - t0);
    delta = -delta;

    const committed = sim.events.some((ev) => ev.type === "terraform" && ev.ok);
    if (!committed || sim.pathing.pathRev[ch] === revBefore) continue;
    const targetRev = sim.pathing.pathRev[ch];

    // Step until the cache holds a current field for (dest, ch) matching targetRev & current routeVer.
    const isFresh = () => {
      const slot = sim.pathing.cache.find(dest, ch);
      if (slot < 0) return false;
      const cls = sim.pathing.dClass[dest];
      const g = sim.pathing.graphs[cls];
      const routeOk = !g || sim.pathing.dGraphEpoch[dest] === g.epoch;
      return (
        routeOk &&
        sim.pathing.cache.rev[slot] === targetRev &&
        sim.pathing.cache.routeVer[slot] === sim.pathing.dRouteVer[dest]
      );
    };

    let waited = 0;
    while (!isFresh() && waited < 10) {
      const ts = performance.now();
      sim.step([]);
      stepMs.push(performance.now() - ts);
      waited++;
    }
    // Edit ran on `editTick`; `sim.tick` is now `editTick + 1 + waited`, so elapsed ticks = waited (0 = same tick, 1 = next tick).
    latencies.push(sim.tick - editTick - 1);
  }

  const sortedLat = [...latencies].sort((a, b) => a - b);
  const sortedMs = [...stepMs].sort((a, b) => a - b);
  const p95Ticks = percentile(sortedLat, 95);
  return {
    scene: "terraform_path_2tick",
    simVersion: SIM_VERSION,
    edits: latencies.length,
    editToFieldTicksP50: percentile(sortedLat, 50),
    editToFieldTicksP95: p95Ticks,
    editToFieldTicksMax: sortedLat[sortedLat.length - 1] ?? 0,
    stepMsP50: percentile(sortedMs, 50),
    stepMsP95: percentile(sortedMs, 95),
    budgetTicks: EDIT_FIELD_BUDGET_TICKS,
    pass: latencies.length > 0 && p95Ticks <= EDIT_FIELD_BUDGET_TICKS,
  };
}

/**
 * Fog of war (ADR-0033): a fog-on skirmish, timing whole ticks and, on every update tick, one
 * extra rebuild of the visibility bitsets (idempotent, so it does not change the run).
 */
export function benchFog(o: BenchOptions = {}): FogBenchResult {
  const ticks = o.ticks ?? 1000;
  const warmup = o.warmup ?? Math.min(100, ticks);
  const every = o.reorderEvery ?? 100;
  const seed = o.seed ?? 1;
  const sim = newSim(seed, { width: o.width ?? 256, height: o.height ?? 256, players: o.players ?? 2, fog: true });
  const rng = new Rng(seed ^ 0x5eed);
  populate(sim, o.entities ?? 400, rng);
  const entities = countAlive(sim);
  const tickMs: number[] = [];
  const updateMs: number[] = [];
  for (let i = 0; i < warmup + ticks; i++) {
    const cmds = i % every === 0 ? moveOrders(sim, rng) : [];
    const updates = sim.tick % FOG_UPDATE_TICKS === 0;
    const t0 = performance.now();
    sim.step(cmds);
    const t1 = performance.now();
    if (i < warmup) continue;
    tickMs.push(t1 - t0);
    if (!updates) continue;
    // The tick counter has moved on by one; statuses and reveals are effectively unchanged.
    const u0 = performance.now();
    sim.vis.update(sim);
    updateMs.push(performance.now() - u0);
  }
  const ticksSorted = [...tickMs].sort((a, b) => a - b);
  const updates = [...updateMs].sort((a, b) => a - b);
  const total = updateMs.reduce((a, b) => a + b, 0);
  const amortizedMs = tickMs.length ? total / tickMs.length : 0;
  const updateP95Ms = percentile(updates, 95);
  const tickP95 = percentile(ticksSorted, 95);
  return {
    scene: "fog",
    simVersion: SIM_VERSION,
    entities,
    entitiesEnd: countAlive(sim),
    ticks,
    updateMeanMs: updateMs.length ? total / updateMs.length : 0,
    updateP95Ms,
    updateMaxMs: updates[updates.length - 1] ?? 0,
    amortizedMs,
    tickP50: percentile(ticksSorted, 50),
    tickP95,
    tickMax: ticksSorted[ticksSorted.length - 1] ?? 0,
    budgetAvgMs: FOG_BUDGET_AVG_MS,
    budgetUpdateMs: FOG_BUDGET_UPDATE_MS,
    budgetMs: TICK_BUDGET_P95_MS,
    pass: amortizedMs <= FOG_BUDGET_AVG_MS && updateP95Ms <= FOG_BUDGET_UPDATE_MS && tickP95 < TICK_BUDGET_P95_MS,
  };
}
