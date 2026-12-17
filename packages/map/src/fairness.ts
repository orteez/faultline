/**
 * Fairness report: compares what each start position gets. Metrics per slot (distances are
 * ground-path lengths in cells, using the sim's passability rule):
 *
 *   pathToEnemy        shortest path to the nearest enemy hub (-1 = unreachable)
 *   nearbySupply       Σ supply of resource nodes (+ prop dropsSupply) within 40 path cells
 *   nearbyHighGround   cells within 24 cells (Euclidean) of the hub that are higher than it
 *   expansionsWithin60 expansion pads within 60 path cells
 *
 * The score compares teams, not individual slots, so that a 3v3 with a "middle" and two
 * "flank" positions per side is fair as long as both sides get the same set of positions:
 * per metric, each team's slot values are sorted and compared rank by rank (min / max),
 * and the worst rank ratio is that metric's score. Final score = weighted mean
 * (path 0.4, supply 0.3, expansions 0.2, high ground 0.1). With teams = players it reduces
 * to a per-slot comparison. Unreachable enemies give 0.
 *
 * Float maths is fine here: this is an authoring/report tool, never part of the sim.
 */
import { bfsDistances, dist2, idx } from "./grid.ts";
import type { FairnessReport, FaultlineMap, MapObject } from "./types.ts";

export const SUPPLY_RADIUS = 40;
export const HIGH_GROUND_RADIUS = 24;
export const EXPANSION_RADIUS = 60;
const WEIGHTS = { path: 0.4, supply: 0.3, expansions: 0.2, highGround: 0.1 } as const;

type Hub = Extract<MapObject, { kind: "startHub" }>;
type SlotRow = FairnessReport["perSlot"][number];

export function fairness(m: FaultlineMap): FairnessReport {
  const hubs = m.objects
    .filter((o): o is Hub => o.kind === "startHub")
    .slice()
    .sort((a, b) => a.slot - b.slot || (a.id < b.id ? -1 : 1));
  const perSlot: SlotRow[] = [];
  const W = m.width;
  for (const h of hubs) {
    const c = idx(m, h.pos.x, h.pos.y);
    const d = bfsDistances(m, [c]);
    let pathToEnemy = -1;
    for (const e of hubs) {
      if (e.team === h.team) continue;
      const de = d[idx(m, e.pos.x, e.pos.y)];
      if (de >= 0 && (pathToEnemy < 0 || de < pathToEnemy)) pathToEnemy = de;
    }
    let nearbySupply = 0;
    let expansionsWithin60 = 0;
    for (const o of m.objects) {
      const od = d[idx(m, o.pos.x, o.pos.y)];
      if (od < 0) continue;
      if (od <= SUPPLY_RADIUS) {
        if (o.kind === "resourceNode") nearbySupply += o.supply;
        else if (o.kind === "prop" && o.dropsSupply) nearbySupply += o.dropsSupply;
      }
      if (o.kind === "expansionPad" && od <= EXPANSION_RADIUS) expansionsWithin60++;
    }
    let nearbyHighGround = 0;
    const h0 = m.heights[c];
    const r = HIGH_GROUND_RADIUS;
    for (let y = Math.max(0, h.pos.y - r); y <= Math.min(m.height - 1, h.pos.y + r); y++) {
      for (let x = Math.max(0, h.pos.x - r); x <= Math.min(W - 1, h.pos.x + r); x++) {
        if (dist2({ x, y }, h.pos) <= r * r && m.heights[y * W + x] > h0) nearbyHighGround++;
      }
    }
    perSlot.push({ slot: h.slot, pathToEnemy, nearbySupply, nearbyHighGround, expansionsWithin60 });
  }
  return { perSlot, score: scoreOf(hubs, perSlot) };
}

function ratio(a: number, b: number): number {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  if (hi <= 0) return 1;
  return lo < 0 ? 0 : lo / hi;
}

function metricScore(hubs: readonly Hub[], rows: readonly SlotRow[], pick: (r: SlotRow) => number): number {
  const byTeam = new Map<number, number[]>();
  rows.forEach((row, i) => {
    const t = hubs[i].team;
    const list = byTeam.get(t) ?? [];
    list.push(pick(row));
    byTeam.set(t, list);
  });
  const teams = [...byTeam.keys()].sort((a, b) => a - b).map((t) => (byTeam.get(t) ?? []).sort((a, b) => a - b));
  if (teams.length < 2) return 1;
  const ranks = Math.min(...teams.map((t) => t.length));
  if (teams.some((t) => t.length !== ranks)) return 0;
  let worst = 1;
  for (let r = 0; r < ranks; r++) {
    for (let a = 0; a < teams.length; a++) {
      for (let b = a + 1; b < teams.length; b++) worst = Math.min(worst, ratio(teams[a][r], teams[b][r]));
    }
  }
  return worst;
}

function scoreOf(hubs: readonly Hub[], rows: readonly SlotRow[]): number {
  if (rows.length < 2) return 1;
  if (rows.some((r) => r.pathToEnemy < 0)) return 0;
  const s =
    WEIGHTS.path * metricScore(hubs, rows, (r) => r.pathToEnemy) +
    WEIGHTS.supply * metricScore(hubs, rows, (r) => r.nearbySupply) +
    WEIGHTS.expansions * metricScore(hubs, rows, (r) => r.expansionsWithin60) +
    WEIGHTS.highGround * metricScore(hubs, rows, (r) => r.nearbyHighGround);
  return Math.round(s * 10000) / 10000;
}
