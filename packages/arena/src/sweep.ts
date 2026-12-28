/**
 * sweep: vary one or more content parameters over ranges × seeds × matchups and report the
 * metric curves (leader / bot win rates with CIs, duration, draw rate, first fight) per point.
 */
import { aggregate } from "./aggregate.ts";
import { type BatchOptions, runBatch } from "./batch.ts";
import type { MatchResult, MatchSpec, PlayerSpec } from "./match.ts";
import { type ContentPatch, mergePatches, pathPatch } from "./overrides.ts";
import type { Proportion } from "./stats-math.ts";

export interface SweepParam {
  path: string;
  values: unknown[];
}

export interface SweepOptions extends BatchOptions {
  params: SweepParam[];
  /** Player line-ups to play at every point. */
  matchups: PlayerSpec[][];
  seeds: number;
  seedStart?: number;
  /** Fields copied into every spec (map, maxTicks, ...). */
  base?: Omit<MatchSpec, "seed" | "players">;
}

export interface SweepPoint {
  values: Record<string, unknown>;
  matches: number;
  byLeader: Record<string, Proportion>;
  byBot: Record<string, Proportion>;
  drawRate: Proportion;
  meanDurationSec: number;
  medianFirstFightSec: number;
  units: Record<string, number>;
}

export interface SweepResult {
  params: string[];
  disasters: string[];
  points: SweepPoint[];
}

function cartesian(params: SweepParam[]): Record<string, unknown>[] {
  let out: Record<string, unknown>[] = [{}];
  for (const p of params) out = out.flatMap((acc) => p.values.map((v) => ({ ...acc, [p.path]: v })));
  return out;
}

export function sweepSpecs(opts: SweepOptions): MatchSpec[] {
  const specs: MatchSpec[] = [];
  const start = opts.seedStart ?? 1;
  for (const values of cartesian(opts.params)) {
    const patch: ContentPatch = mergePatches(
      opts.base?.contentOverrides,
      ...Object.entries(values).map(([k, v]) => pathPatch(k, v)),
    );
    for (const players of opts.matchups)
      for (let s = 0; s < opts.seeds; s++)
        specs.push({ ...opts.base, seed: start + s, players, contentOverrides: patch, tags: { sweep: values } });
  }
  return specs;
}

export function summarizeSweep(params: SweepParam[], results: readonly MatchResult[]): SweepResult {
  const groups = new Map<string, MatchResult[]>();
  for (const r of results) {
    const key = JSON.stringify(r.tags?.sweep ?? {});
    const g = groups.get(key) ?? [];
    g.push(r);
    groups.set(key, g);
  }
  const points: SweepPoint[] = [];
  for (const values of cartesian(params)) {
    const rs = groups.get(JSON.stringify(values)) ?? [];
    const a = aggregate(rs);
    const pick = <T extends Proportion>(m: Record<string, T>) => {
      const o: Record<string, Proportion> = {};
      for (const [k, v] of Object.entries(m)) o[k] = { k: v.k, n: v.n, p: v.p, lo: v.lo, hi: v.hi };
      return o;
    };
    const units: Record<string, number> = {};
    for (const [id, u] of Object.entries(a.units)) units[id] = u.damagePerSupply;
    points.push({
      values,
      matches: rs.length,
      byLeader: pick(a.byLeader),
      byBot: pick(a.byBot),
      drawRate: a.draws,
      meanDurationSec: a.durationSec.mean,
      medianFirstFightSec: a.firstFight.sec.median,
      units,
    });
  }
  return { params: params.map((p) => p.path), disasters: aggregate(results).disasters, points };
}

export async function sweep(opts: SweepOptions): Promise<SweepResult> {
  const results = await runBatch(sweepSpecs(opts), { ...opts, compact: true });
  return summarizeSweep(opts.params, results);
}
