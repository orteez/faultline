/**
 * aggregate(results): balance and pacing summary of a batch.
 *
 * Win rates count one "appearance" per player slot; mirror matchups (same leader, or same
 * bot, on both sides) are excluded from that dimension's win rate because they always add
 * one win and one loss. Draws count as games without a win (win rate = wins / games).
 */
import { TICK_HZ } from "@faultline/sim";
import type { MatchResult } from "./match.ts";
import { contentFor } from "./match.ts";
import { mean, median, type Proportion, quantile, wilson } from "./stats-math.ts";

/** GDD pacing targets. */
export const TARGETS = {
  /** "No more than 90 seconds pass before the first fight." */
  firstFightMaxSec: 90,
  /** "12–15 minute matches." */
  matchMinSec: 12 * 60,
  matchMaxSec: 15 * 60,
} as const;

export interface WinRecord extends Proportion {
  games: number;
  wins: number;
  losses: number;
  draws: number;
}

export interface UnitEconomy {
  built: number;
  lost: number;
  damage: number;
  /** Supply spent on this unit (built × cost under each match's content). */
  supply: number;
  /** Damage dealt per Supply spent — the cost-effectiveness metric. */
  damagePerSupply: number;
}

export interface Distribution {
  n: number;
  mean: number;
  median: number;
  p10: number;
  p90: number;
  min: number;
  max: number;
}

export interface Aggregate {
  matches: number;
  decisive: number;
  draws: Proportion;
  reasons: Record<string, number>;
  durationSec: Distribution;
  byLeader: Record<string, WinRecord>;
  byBot: Record<string, WinRecord>;
  bySlot: Record<string, WinRecord>;
  /** 1v1 only: row leader vs column leader, from the row's perspective. */
  leaderMatchups: Record<string, Record<string, WinRecord>>;
  botMatchups: Record<string, Record<string, WinRecord>>;
  units: Record<string, UnitEconomy>;
  powersPerMatch: Record<string, number>;
  terraformEditsPerMatch: number;
  firstFight: {
    sec: Distribution;
    noFight: number;
    targetSec: number;
    withinTarget: Proportion;
    histogram: Record<string, number>;
  };
  pacing: {
    targetSec: [number, number];
    withinTarget: Proportion;
    shorter: number;
    longer: number;
  };
  tierTimesSec: { t2: Distribution; t3: Distribution };
  perf: { totalWallMs: number; totalTicks: number; ticksPerSec: number };
  simVersion: number[];
  contentVersions: number[];
  /** Disaster modes the matches were played with (results without the field count as "off"). */
  disasters: string[];
}

export function distribution(xs: readonly number[]): Distribution {
  if (xs.length === 0) return { n: 0, mean: 0, median: 0, p10: 0, p90: 0, min: 0, max: 0 };
  return {
    n: xs.length,
    mean: round(mean(xs)),
    median: round(median(xs)),
    p10: round(quantile(xs, 0.1)),
    p90: round(quantile(xs, 0.9)),
    min: round(Math.min(...xs)),
    max: round(Math.max(...xs)),
  };
}

const round = (x: number) => Math.round(x * 100) / 100;

function rec(): { games: number; wins: number; losses: number; draws: number } {
  return { games: 0, wins: 0, losses: 0, draws: 0 };
}

function finish(r: { games: number; wins: number; losses: number; draws: number }): WinRecord {
  return { ...r, ...wilson(r.wins, r.games) };
}

function tally(map: Map<string, ReturnType<typeof rec>>, key: string, outcome: "win" | "loss" | "draw"): void {
  const r = map.get(key) ?? rec();
  r.games++;
  if (outcome === "win") r.wins++;
  else if (outcome === "loss") r.losses++;
  else r.draws++;
  map.set(key, r);
}

function finishAll(map: Map<string, ReturnType<typeof rec>>): Record<string, WinRecord> {
  const out: Record<string, WinRecord> = {};
  for (const k of [...map.keys()].sort()) out[k] = finish(map.get(k) as ReturnType<typeof rec>);
  return out;
}

export function aggregate(results: readonly MatchResult[]): Aggregate {
  const leaders = new Map<string, ReturnType<typeof rec>>();
  const bots = new Map<string, ReturnType<typeof rec>>();
  const slots = new Map<string, ReturnType<typeof rec>>();
  const lm = new Map<string, Map<string, ReturnType<typeof rec>>>();
  const bm = new Map<string, Map<string, ReturnType<typeof rec>>>();
  const units = new Map<string, { built: number; lost: number; damage: number; supply: number }>();
  const powers = new Map<string, number>();
  const reasons: Record<string, number> = {};
  const durations: number[] = [];
  const fights: number[] = [];
  const t2: number[] = [];
  const t3: number[] = [];
  let noFight = 0;
  let draws = 0;
  let edits = 0;
  let wall = 0;
  let ticks = 0;
  const simVersions = new Set<number>();
  const contentVersions = new Set<number>();
  const disasters = new Set<string>();

  for (const r of results) {
    simVersions.add(r.simVersion);
    contentVersions.add(r.contentVersion);
    disasters.add(r.disasters ?? "off");
    reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
    durations.push(r.simSeconds);
    wall += r.wallMs;
    ticks += r.endTick;
    if (r.winner === null) draws++;
    if (r.firstFightSec === null) noFight++;
    else fights.push(r.firstFightSec);
    const outcomeOf = (slot: number): "win" | "loss" | "draw" =>
      r.winner === null ? "draw" : r.winners.includes(slot) ? "win" : "loss";
    const leaderMirror = new Set(r.players.map((p) => p.leader)).size === 1;
    const botMirror = new Set(r.players.map((p) => p.bot)).size === 1;
    r.players.forEach((p, slot) => {
      const o = outcomeOf(slot);
      if (!leaderMirror) tally(leaders, p.leader, o);
      if (!botMirror) tally(bots, p.bot, o);
      tally(slots, `slot${slot}`, o);
    });
    if (r.players.length === 2) {
      for (const slot of [0, 1]) {
        const me = r.players[slot];
        const them = r.players[1 - slot];
        const o = outcomeOf(slot);
        const row = lm.get(me.leader) ?? new Map();
        lm.set(me.leader, row);
        tally(row, them.leader, o);
        const brow = bm.get(me.bot) ?? new Map();
        bm.set(me.bot, brow);
        tally(brow, them.bot, o);
      }
    }
    const content = contentFor(r.contentOverrides).content;
    const cost = new Map(content.units.map((u) => [u.id, u.costSupply]));
    for (const s of r.stats) {
      edits += s.terraformEdits;
      if (s.tierTimes.t2 !== null) t2.push(s.tierTimes.t2);
      if (s.tierTimes.t3 !== null) t3.push(s.tierTimes.t3);
      for (const [id, n] of Object.entries(s.powersCast)) powers.set(id, (powers.get(id) ?? 0) + n);
      const ids = new Set([...Object.keys(s.unitsBuilt), ...Object.keys(s.unitsLost), ...Object.keys(s.damageByUnit)]);
      for (const id of ids) {
        const u = units.get(id) ?? { built: 0, lost: 0, damage: 0, supply: 0 };
        const built = s.unitsBuilt[id] ?? 0;
        u.built += built;
        u.lost += s.unitsLost[id] ?? 0;
        u.damage += s.damageByUnit[id] ?? 0;
        u.supply += built * (cost.get(id) ?? 0);
        units.set(id, u);
      }
    }
  }

  const unitsOut: Record<string, UnitEconomy> = {};
  for (const id of [...units.keys()].sort()) {
    const u = units.get(id) as { built: number; lost: number; damage: number; supply: number };
    unitsOut[id] = { ...u, damagePerSupply: u.supply > 0 ? round(u.damage / u.supply) : 0 };
  }
  const n = results.length;
  const powersOut: Record<string, number> = {};
  for (const id of [...powers.keys()].sort()) powersOut[id] = round((powers.get(id) as number) / Math.max(1, n));
  const matrix = (m: Map<string, Map<string, ReturnType<typeof rec>>>) => {
    const out: Record<string, Record<string, WinRecord>> = {};
    for (const a of [...m.keys()].sort()) out[a] = finishAll(m.get(a) as Map<string, ReturnType<typeof rec>>);
    return out;
  };
  const buckets: Record<string, number> = { "0-30": 0, "30-60": 0, "60-90": 0, "90-120": 0, "120+": 0, none: noFight };
  for (const f of fights) {
    const k = f < 30 ? "0-30" : f < 60 ? "30-60" : f < 90 ? "60-90" : f < 120 ? "90-120" : "120+";
    buckets[k]++;
  }
  // A timeout (hard cap) is never "on target", even when the cap equals 15:00.
  const within = results.filter(
    (r) => r.reason !== "timeout" && r.simSeconds >= TARGETS.matchMinSec && r.simSeconds <= TARGETS.matchMaxSec,
  ).length;
  return {
    matches: n,
    decisive: n - draws,
    draws: wilson(draws, n),
    reasons,
    durationSec: distribution(durations),
    byLeader: finishAll(leaders),
    byBot: finishAll(bots),
    bySlot: finishAll(slots),
    leaderMatchups: matrix(lm),
    botMatchups: matrix(bm),
    units: unitsOut,
    powersPerMatch: powersOut,
    terraformEditsPerMatch: round(edits / Math.max(1, n)),
    firstFight: {
      sec: distribution(fights),
      noFight,
      targetSec: TARGETS.firstFightMaxSec,
      withinTarget: wilson(fights.filter((f) => f <= TARGETS.firstFightMaxSec).length, n),
      histogram: buckets,
    },
    pacing: {
      targetSec: [TARGETS.matchMinSec, TARGETS.matchMaxSec],
      withinTarget: wilson(within, n),
      shorter: durations.filter((d) => d < TARGETS.matchMinSec).length,
      longer: results.filter((r) => r.simSeconds > TARGETS.matchMaxSec || r.reason === "timeout").length,
    },
    tierTimesSec: { t2: distribution(t2), t3: distribution(t3) },
    perf: {
      totalWallMs: round(wall),
      totalTicks: ticks,
      ticksPerSec: wall > 0 ? Math.round(ticks / (wall / 1000)) : 0,
    },
    simVersion: [...simVersions].sort(),
    contentVersions: [...contentVersions].sort((a, b) => a - b),
    disasters: [...disasters].sort(),
  };
}

/** Seconds → ticks helper for callers building specs. */
export const secondsToTicks = (s: number): number => Math.round(s * TICK_HZ);
