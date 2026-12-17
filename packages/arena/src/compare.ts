/**
 * compare(a, b): A/B diff of two batches (e.g. baseline vs. a balance override) with
 * significance: two-proportion z-tests on win / draw rates, Welch on durations.
 */
import { readFileSync } from "node:fs";
import { type Aggregate, aggregate } from "./aggregate.ts";
import type { MatchResult } from "./match.ts";
import { type TestResult, twoProportionTest, welchTest } from "./stats-math.ts";

export interface RateDiff extends TestResult {
  a: number;
  b: number;
  nA: number;
  nB: number;
}

export interface CompareResult {
  matches: { a: number; b: number };
  byLeader: Record<string, RateDiff>;
  byBot: Record<string, RateDiff>;
  drawRate: RateDiff;
  durationSec: TestResult & { a: number; b: number };
  firstFightSec: TestResult & { a: number; b: number };
  damagePerSupply: Record<string, { a: number; b: number; diff: number }>;
  /** Rows whose change is significant at p < 0.05. */
  significant: string[];
  aggregates: { a: Aggregate; b: Aggregate };
}

function rateDiffs(
  a: Record<string, { wins: number; games: number }>,
  b: Record<string, { wins: number; games: number }>,
): Record<string, RateDiff> {
  const out: Record<string, RateDiff> = {};
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const ra = a[k] ?? { wins: 0, games: 0 };
    const rb = b[k] ?? { wins: 0, games: 0 };
    const t = twoProportionTest(ra.wins, ra.games, rb.wins, rb.games);
    out[k] = {
      ...t,
      a: ra.games ? ra.wins / ra.games : 0,
      b: rb.games ? rb.wins / rb.games : 0,
      nA: ra.games,
      nB: rb.games,
    };
  }
  return out;
}

export function compare(a: readonly MatchResult[], b: readonly MatchResult[]): CompareResult {
  const A = aggregate(a);
  const B = aggregate(b);
  const byLeader = rateDiffs(A.byLeader, B.byLeader);
  const byBot = rateDiffs(A.byBot, B.byBot);
  const drawT = twoProportionTest(A.draws.k, A.matches, B.draws.k, B.matches);
  const dur = welchTest(
    a.map((r) => r.simSeconds),
    b.map((r) => r.simSeconds),
  );
  const ffA = a.filter((r) => r.firstFightSec !== null).map((r) => r.firstFightSec as number);
  const ffB = b.filter((r) => r.firstFightSec !== null).map((r) => r.firstFightSec as number);
  const ff = welchTest(ffA, ffB);
  const dps: CompareResult["damagePerSupply"] = {};
  for (const id of [...new Set([...Object.keys(A.units), ...Object.keys(B.units)])].sort()) {
    const x = A.units[id]?.damagePerSupply ?? 0;
    const y = B.units[id]?.damagePerSupply ?? 0;
    dps[id] = { a: x, b: y, diff: Math.round((y - x) * 100) / 100 };
  }
  const significant: string[] = [];
  for (const [k, v] of Object.entries(byLeader)) if (v.significant) significant.push(`leader ${k}`);
  for (const [k, v] of Object.entries(byBot)) if (v.significant) significant.push(`bot ${k}`);
  if (drawT.significant) significant.push("draw rate");
  if (dur.significant) significant.push("duration");
  if (ff.significant) significant.push("first fight");
  return {
    matches: { a: a.length, b: b.length },
    byLeader,
    byBot,
    drawRate: { ...drawT, a: A.draws.p, b: B.draws.p, nA: A.matches, nB: B.matches },
    durationSec: { ...dur, a: A.durationSec.mean, b: B.durationSec.mean },
    firstFightSec: { ...ff, a: A.firstFight.sec.mean, b: B.firstFight.sec.mean },
    damagePerSupply: dps,
    significant,
    aggregates: { a: A, b: B },
  };
}

/** Reads batch output: JSONL (one MatchResult per line), a JSON array, or { results: [...] }. */
export function readResults(path: string): MatchResult[] {
  const text = readFileSync(path, "utf8").trim();
  if (text.length === 0) return [];
  if (text.startsWith("[")) return JSON.parse(text) as MatchResult[];
  if (text.startsWith("{") && !text.includes("\n")) {
    const obj = JSON.parse(text) as { results?: MatchResult[] };
    if (Array.isArray(obj.results)) return obj.results;
    return [obj as unknown as MatchResult];
  }
  try {
    const obj = JSON.parse(text) as { results?: MatchResult[] };
    if (Array.isArray(obj.results)) return obj.results;
  } catch {
    // JSONL
  }
  return text
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as MatchResult);
}
