/**
 * `fl bench sim` — tick-time distribution of a headless sim under load (ADR-0015: p95 < 8 ms
 * per tick in the worker). Wall-clock is measured here, never inside the sim.
 */
import { performance } from "node:perf_hooks";
import { fromInt, Rng } from "@faultline/fixed";
import { type Command, CommandKind, MAX_UNITS_PER_COMMAND } from "@faultline/protocol";
import { EntityType, NO_ENTITY, type Sim } from "@faultline/sim";
import { newSim } from "./sim-adapter.ts";

export const TICK_BUDGET_P95_MS = 8;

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

export function benchSim(o: BenchOptions = {}): BenchResult {
  const ticks = o.ticks ?? 1000;
  const warmup = o.warmup ?? Math.min(100, ticks);
  const every = o.reorderEvery ?? 100;
  const sim = newSim(o.seed ?? 1, { width: o.width ?? 128, height: o.height ?? 128, players: o.players ?? 2 });
  const rng = new Rng((o.seed ?? 1) ^ 0x5eed);
  populate(sim, o.entities ?? 400, rng);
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
