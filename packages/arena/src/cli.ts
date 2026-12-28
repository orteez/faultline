/**
 * `fl-sim` / `pnpm fl sim ...` — headless arena CLI.
 *
 *   sim match   [--seed N] [--leaders a,b] [--bots x,y] [--map M] [--replay] [--hash-every N]
 *   sim batch   [--seeds N] [--leaders a,b|all] [--bots x,y|all] [--workers N] [--out f.jsonl]
 *   sim sweep   --param path=lo..hi:step [--param ...] [--seeds N] [--leaders ..] [--bots ..]
 *   sim compare a.jsonl b.jsonl
 *   sim compare --base <git-ref> [batch flags]   (same batch at <ref> vs the working tree)
 *   sim bench   [--matches N] [--workers N]
 *
 * Common: --json (machine-readable stdout), --out file, --override path=value (repeatable),
 * --max-ticks N, --map procedural|path, --seed-start N, --fog (team fog of war, ADR-0033),
 * --disasters off|light|chaos (default off).
 */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTENT } from "@faultline/content";
import { SIM_VERSION } from "@faultline/sim";
import { type Aggregate, aggregate, type WinRecord } from "./aggregate.ts";
import { runBatch } from "./batch.ts";
import { BOT_NAMES, type BotParams } from "./bots/index.ts";
import { compare, readResults } from "./compare.ts";
import { prepareMaps } from "./maps.ts";
import {
  DEFAULT_MAX_TICKS,
  type MatchResult,
  type MatchSpec,
  type PlayerSpec,
  parseDisasters,
  runMatch,
} from "./match.ts";
import { type ContentPatch, mergePatches, parseOverride, parseSweepParam } from "./overrides.ts";
import { type SweepResult, sweep } from "./sweep.ts";

export interface CliIO {
  out(s: string): void;
  err(s: string): void;
}

const defaultIO: CliIO = {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
};

interface Args {
  _: string[];
  flags: Map<string, string[]>;
}

const BOOLEAN = new Set(["json", "replay", "help", "mirrors", "full", "fog"]);

export function parseArgs(argv: readonly string[]): Args {
  const out: Args = { _: [], flags: new Map() };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      out._.push(a);
      continue;
    }
    let key = a.slice(2);
    let val: string;
    const eq = key.indexOf("=");
    if (eq >= 0 && !key.startsWith("override") && !key.startsWith("param")) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (BOOLEAN.has(key)) val = "true";
    else {
      val = argv[++i];
      if (val === undefined) throw new Error(`--${key} needs a value`);
    }
    const list = out.flags.get(key) ?? [];
    list.push(val);
    out.flags.set(key, list);
  }
  return out;
}

const flag = (a: Args, k: string): string | undefined => a.flags.get(k)?.at(-1);
const flagAll = (a: Args, k: string): string[] => a.flags.get(k) ?? [];
const intFlag = (a: Args, k: string, d: number): number => {
  const v = flag(a, k);
  if (v === undefined) return d;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) throw new Error(`--${k} must be an integer`);
  return n;
};

const LEADER_IDS = CONTENT.leaders.map((l) => l.id);

function list(raw: string | undefined, all: readonly string[], dflt: string): string[] {
  const v = raw ?? dflt;
  const items =
    v === "all"
      ? [...all]
      : v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
  for (const x of items) if (!all.includes(x.split(":")[0])) throw new Error(`unknown "${x}" (have ${all.join(", ")})`);
  return items;
}

/** "scripted:path.json" → scripted with params.script loaded from the file. */
function botSpec(token: string): { bot: string; botParams?: BotParams } {
  const [bot, path] = token.split(/:(.*)/s);
  if (!path) return { bot };
  return { bot, botParams: { script: JSON.parse(readFileSync(path, "utf8")) } };
}

/** Ordered pairs: one entry → mirror; ≥ 2 entries → every ordered pair of distinct entries (+ mirrors with --mirrors). */
function pairs<T>(xs: readonly T[], mirrors: boolean): [T, T][] {
  if (xs.length === 1) return [[xs[0], xs[0]]];
  const out: [T, T][] = [];
  for (let i = 0; i < xs.length; i++)
    for (let j = 0; j < xs.length; j++) if (i !== j || mirrors) out.push([xs[i], xs[j]]);
  return out;
}

function overrides(a: Args): ContentPatch | undefined {
  const o = flagAll(a, "override");
  return o.length === 0 ? undefined : mergePatches(...o.map(parseOverride));
}

function common(a: Args): Omit<MatchSpec, "seed" | "players"> {
  return {
    map: flag(a, "map") ?? "procedural",
    maxTicks: intFlag(a, "max-ticks", DEFAULT_MAX_TICKS),
    contentOverrides: overrides(a),
    fog: flag(a, "fog") === "true" ? true : undefined,
    disasters: flag(a, "disasters") === undefined ? undefined : parseDisasters(flag(a, "disasters") as string),
    botInterval: flag(a, "bot-interval") ? intFlag(a, "bot-interval", 10) : undefined,
  };
}

function matchups(a: Args, dfltLeaders: string, dfltBots: string): PlayerSpec[][] {
  const mirrors = flag(a, "mirrors") === "true";
  const leaders = list(flag(a, "leaders"), LEADER_IDS, dfltLeaders);
  const bots = list(flag(a, "bots"), BOT_NAMES, dfltBots);
  const out: PlayerSpec[][] = [];
  for (const [la, lb] of pairs(leaders, mirrors))
    for (const [ba, bb] of pairs(bots, mirrors))
      out.push([
        { leader: la, ...botSpec(ba) },
        { leader: lb, ...botSpec(bb) },
      ]);
  return out;
}

function batchSpecs(a: Args): MatchSpec[] {
  const seeds = intFlag(a, "seeds", intFlag(a, "games", 10));
  const start = intFlag(a, "seed-start", 1);
  const base = common(a);
  const specs: MatchSpec[] = [];
  for (const players of matchups(a, "terra,sylva", "normal"))
    for (let s = 0; s < seeds; s++) specs.push({ ...base, seed: start + s, players });
  return specs;
}

// ------------------------------------------------------------------ formatting

const pct = (p: number) => `${(p * 100).toFixed(1)}%`;
const ci = (r: { lo: number; hi: number }) => `[${pct(r.lo)}, ${pct(r.hi)}]`;
const mmss = (sec: number) => {
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function table(rows: string[][]): string {
  const w = rows[0].map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length)));
  return rows.map((r) => r.map((x, c) => (c === 0 ? x.padEnd(w[c]) : x.padStart(w[c]))).join("  ")).join("\n");
}

function winTable(title: string, m: Record<string, WinRecord>): string {
  const rows = [[title, "games", "wins", "draws", "win rate", "95% CI"]];
  for (const [k, r] of Object.entries(m)) rows.push([k, `${r.games}`, `${r.wins}`, `${r.draws}`, pct(r.p), ci(r)]);
  return table(rows);
}

export function formatAggregate(a: Aggregate): string {
  const lines: string[] = [];
  lines.push(
    `${a.matches} matches · disasters ${a.disasters.join("+")} · decisive ${a.decisive} · draws ${pct(a.draws.p)} ${ci(a.draws)} · reasons ${JSON.stringify(a.reasons)}`,
  );
  lines.push(
    `duration mean ${mmss(a.durationSec.mean)} median ${mmss(a.durationSec.median)} (p10 ${mmss(a.durationSec.p10)}, p90 ${mmss(a.durationSec.p90)}) · on 12–15 min target ${pct(a.pacing.withinTarget.p)} (shorter ${a.pacing.shorter}, longer/timeout ${a.pacing.longer})`,
  );
  lines.push(
    `first fight median ${a.firstFight.sec.median}s (p90 ${a.firstFight.sec.p90}s) · ≤ ${a.firstFight.targetSec}s in ${pct(a.firstFight.withinTarget.p)} · histogram ${JSON.stringify(a.firstFight.histogram)}`,
  );
  lines.push(
    `tier 2 median ${a.tierTimesSec.t2.median}s (n=${a.tierTimesSec.t2.n}) · tier 3 median ${a.tierTimesSec.t3.median}s (n=${a.tierTimesSec.t3.n}) · terraform edits/match ${a.terraformEditsPerMatch}`,
  );
  if (Object.keys(a.byLeader).length > 0) lines.push("", winTable("leader", a.byLeader));
  if (Object.keys(a.byBot).length > 0) lines.push("", winTable("bot", a.byBot));
  lines.push("", winTable("slot", a.bySlot));
  const u = Object.entries(a.units).filter(([, x]) => x.built > 0);
  if (u.length > 0) {
    const rows = [["unit", "built", "lost", "damage", "supply", "dmg/supply"]];
    for (const [id, x] of u.sort((p, q) => q[1].damagePerSupply - p[1].damagePerSupply))
      rows.push([id, `${x.built}`, `${x.lost}`, `${Math.round(x.damage)}`, `${x.supply}`, `${x.damagePerSupply}`]);
    lines.push("", table(rows));
  }
  lines.push(
    "",
    `perf: ${a.perf.totalTicks} ticks in ${(a.perf.totalWallMs / 1000).toFixed(2)} s sim-thread time → ${a.perf.ticksPerSec} ticks/s per thread`,
  );
  return lines.join("\n");
}

function formatMatch(r: MatchResult): string {
  const lines = [
    `seed ${r.seed} · ${r.map} · disasters ${r.disasters} · ${r.players.map((p) => `${p.leader}/${p.bot}`).join(" vs ")}`,
    `${r.winner === null ? "DRAW" : `team ${r.winner} wins (${r.winnerLeaders.join(", ")})`} by ${r.reason} at ${mmss(r.simSeconds)} · first fight ${r.firstFightSec ?? "-"}s`,
    `${r.endTick} ticks in ${r.wallMs} ms → ${r.ticksPerSec} ticks/s · hash ${r.finalHash.toString(16)} · sim v${r.simVersion} content ${r.contentVersion.toString(16)}`,
    "",
  ];
  const rows = [["slot", "leader", "bot", "earned", "spent", "kills", "built", "lost", "powers", "edits", "t2", "t3"]];
  for (const s of r.stats) {
    const sum = (o: Record<string, number>) => Object.values(o).reduce((x, y) => x + y, 0);
    rows.push([
      `${s.slot}`,
      s.leader,
      s.bot,
      `${s.supplyEarned}`,
      `${s.supplySpent}`,
      `${s.kills}`,
      `${sum(s.unitsBuilt)}`,
      `${sum(s.unitsLost)}`,
      `${sum(s.powersCast)}`,
      `${s.terraformEdits}`,
      s.tierTimes.t2 === null ? "-" : mmss(s.tierTimes.t2),
      s.tierTimes.t3 === null ? "-" : mmss(s.tierTimes.t3),
    ]);
  }
  lines.push(table(rows));
  return lines.join("\n");
}

function formatSweep(s: SweepResult): string {
  const leaders = [...new Set(s.points.flatMap((p) => Object.keys(p.byLeader)))].sort();
  const bots = [...new Set(s.points.flatMap((p) => Object.keys(p.byBot)))].sort();
  const head = [
    ...s.params,
    "n",
    ...leaders.map((l) => `${l} win`),
    ...bots.map((b) => `${b} win`),
    "draw",
    "mean dur",
    "1st fight",
  ];
  const rows = [head];
  for (const p of s.points) {
    rows.push([
      ...s.params.map((k) => JSON.stringify(p.values[k])),
      `${p.matches}`,
      ...leaders.map((l) =>
        p.byLeader[l] ? `${pct(p.byLeader[l].p)} ±${pct((p.byLeader[l].hi - p.byLeader[l].lo) / 2)}` : "-",
      ),
      ...bots.map((b) => (p.byBot[b] ? `${pct(p.byBot[b].p)} ±${pct((p.byBot[b].hi - p.byBot[b].lo) / 2)}` : "-")),
      pct(p.drawRate.p),
      mmss(p.meanDurationSec),
      `${p.medianFirstFightSec}s`,
    ]);
  }
  return table(rows);
}

// ------------------------------------------------------------------ commands

const HELP = `fl-sim — Faultline headless arena (SIM_VERSION ${SIM_VERSION})

  sim match   [--seed N] [--leaders a,b] [--bots x,y] [--replay] [--hash-every N]
  sim batch   [--seeds N] [--leaders a,b,...|all] [--bots x,y,...|all] [--mirrors] [--workers N]
  sim sweep   --param path=lo..hi:step [--param ...] [--seeds N] [--leaders ...] [--bots ...]
  sim compare <a.jsonl> <b.jsonl>
  sim compare --base <git-ref> [batch flags]   same batch at <ref> (git worktree) vs this tree
  sim bench   [--matches N] [--workers N]

--games N is an alias of --seeds N (seeds per matchup).
common flags: --json  --out <file>  --override path=value (repeatable)  --max-ticks N  --fog
              --map procedural|<file.fmap|file.json>  --seed-start N  --bot-interval N
              --disasters off|light|chaos (default off)
leaders: ${LEADER_IDS.join(", ")}
bots:    ${BOT_NAMES.join(", ")}   (scripted:<build-order.json>)
overrides: units.vg_hammer_tank.hp=300 · units.hammer_tank.hp=300 (unique suffix) · rules.startingSupply=600
lists: one entry = mirror; several = every ordered pair (both sides); --mirrors adds a-vs-a.`;

async function cmdMatch(a: Args, io: CliIO): Promise<number> {
  const [la, lb] = list(flag(a, "leaders"), LEADER_IDS, "terra,sylva");
  const bots = (flag(a, "bots") ?? "normal,normal").split(",");
  const spec: MatchSpec = {
    ...common(a),
    seed: intFlag(a, "seed", 1),
    players: [
      { leader: la, ...botSpec(bots[0]) },
      { leader: lb ?? la, ...botSpec(bots[1] ?? bots[0]) },
    ],
    recordReplay: flag(a, "replay") === "true",
    hashEvery: intFlag(a, "hash-every", 0),
  };
  await prepareMaps([spec]);
  const r = runMatch(spec);
  const out = flag(a, "out");
  if (out) writeFileSync(out, `${JSON.stringify(r)}\n`);
  io.out(flag(a, "json") ? JSON.stringify(r) : formatMatch(r));
  return 0;
}

async function cmdBatch(a: Args, io: CliIO): Promise<number> {
  const specs = batchSpecs(a);
  const workers = intFlag(a, "workers", availableParallelism());
  const t0 = performance.now();
  const results = await runBatch(specs, {
    workers,
    out: flag(a, "out"),
    compact: flag(a, "full") !== "true",
    onResult: flag(a, "json")
      ? undefined
      : (_r, done, total) => {
          if (done % 25 === 0 || done === total) io.err(`  ${done}/${total}`);
        },
  });
  const wallMs = performance.now() - t0;
  const agg = aggregate(results);
  if (flag(a, "json"))
    io.out(
      JSON.stringify({
        matches: results.length,
        wallMs: Math.round(wallMs),
        workers,
        out: flag(a, "out") ?? null,
        aggregate: agg,
      }),
    );
  else {
    io.out(formatAggregate(agg));
    io.out(
      `wall ${(wallMs / 1000).toFixed(2)} s on ${workers} worker(s) → ${(results.length / (wallMs / 1000)).toFixed(1)} matches/s`,
    );
    if (flag(a, "out")) io.out(`results → ${flag(a, "out")}`);
  }
  return 0;
}

async function cmdSweep(a: Args, io: CliIO): Promise<number> {
  const params = flagAll(a, "param").map(parseSweepParam);
  if (params.length === 0) throw new Error("sweep needs at least one --param path=lo..hi:step");
  const res = await sweep({
    params,
    matchups: matchups(a, "terra,sylva", "normal"),
    seeds: intFlag(a, "seeds", 10),
    seedStart: intFlag(a, "seed-start", 1),
    base: common(a),
    workers: intFlag(a, "workers", availableParallelism()),
  });
  const out = flag(a, "out");
  if (out) writeFileSync(out, `${JSON.stringify(res, null, 2)}\n`);
  io.out(flag(a, "json") ? JSON.stringify(res) : formatSweep(res));
  return 0;
}

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Re-serialise flags (minus the ones compare --base owns) to forward to another fl-sim. */
function forwardFlags(a: Args, drop: readonly string[]): string[] {
  const out: string[] = [];
  for (const [k, vs] of a.flags) {
    if (drop.includes(k)) continue;
    for (const v of vs) out.push(...(BOOLEAN.has(k) ? [`--${k}`] : [`--${k}`, v]));
  }
  return out;
}

/**
 * Runs the batch described by the flags at git `ref` (in a temporary worktree that reuses this
 * checkout's installed node_modules) and in the working tree, and returns both result sets.
 */
async function baseAndHead(a: Args, ref: string, io: CliIO): Promise<[MatchResult[], MatchResult[]]> {
  const dir = mkdtempSync(join(tmpdir(), "fl-sim-base-"));
  const wt = join(dir, "tree");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
  git("worktree", "add", "--detach", wt, ref);
  try {
    if (!existsSync(join(wt, "packages/arena/bin/fl-sim.mjs")))
      throw new Error(
        `${ref} has no packages/arena; run "sim batch --out a.jsonl" on each side and "sim compare a.jsonl b.jsonl"`,
      );
    // pnpm workspace links are relative symlinks: copy them so they resolve inside the worktree;
    // the root store is shared by symlink.
    symlinkSync(join(REPO_ROOT, "node_modules"), join(wt, "node_modules"), "dir");
    for (const group of ["packages", "apps"]) {
      if (!existsSync(join(wt, group))) continue;
      for (const pkg of readdirSync(join(wt, group))) {
        const src = join(REPO_ROOT, group, pkg, "node_modules");
        if (existsSync(src) && !existsSync(join(wt, group, pkg, "node_modules")))
          cpSync(src, join(wt, group, pkg, "node_modules"), { recursive: true, verbatimSymlinks: true });
      }
    }
    const baseOut = join(dir, "base.jsonl");
    io.err(`running batch at ${ref} ...`);
    execFileSync(
      process.execPath,
      [
        join(wt, "packages/arena/bin/fl-sim.mjs"),
        "batch",
        ...forwardFlags(a, ["base", "out", "json"]),
        "--out",
        baseOut,
        "--json",
      ],
      {
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    const base = readResults(baseOut);
    // A ref from before --disasters ignores the flag, which would pass off vs. on as a code change.
    const mode = common(a).disasters ?? "off";
    if (base.some((r) => (r.disasters ?? "off") !== mode))
      throw new Error(`${ref} does not support --disasters ${mode}; compare two "batch --out" files instead`);
    io.err("running batch on the working tree ...");
    const head = await runBatch(batchSpecs(a), {
      workers: intFlag(a, "workers", availableParallelism()),
      compact: true,
    });
    return [base, head];
  } finally {
    try {
      git("worktree", "remove", "--force", wt);
    } catch {
      // best effort
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function cmdCompare(a: Args, io: CliIO): Promise<number> {
  const [pa, pb] = a._.slice(1);
  const ref = flag(a, "base");
  let A: MatchResult[];
  let B: MatchResult[];
  if (ref) [A, B] = await baseAndHead(a, ref, io);
  else if (pa && pb) [A, B] = [readResults(pa), readResults(pb)];
  else throw new Error("usage: sim compare <a.jsonl> <b.jsonl> | sim compare --base <git-ref> [batch flags]");
  const res = compare(A, B);
  const out = flag(a, "out");
  if (out) writeFileSync(out, `${JSON.stringify(res, null, 2)}\n`);
  if (flag(a, "json")) {
    io.out(JSON.stringify(res));
    return 0;
  }
  const rows = [["metric", "A", "B", "diff", "p", "sig"]];
  const add = (
    k: string,
    x: { a: number; b: number; diff: number; p: number; significant: boolean },
    fmt: (v: number) => string,
  ) => rows.push([k, fmt(x.a), fmt(x.b), fmt(x.diff), x.p.toFixed(3), x.significant ? "*" : ""]);
  for (const [k, v] of Object.entries(res.byLeader)) add(`leader ${k} win`, v, pct);
  for (const [k, v] of Object.entries(res.byBot)) add(`bot ${k} win`, v, pct);
  add("draw rate", { ...res.drawRate }, pct);
  add("mean duration (s)", res.durationSec, (v) => v.toFixed(1));
  add("mean first fight (s)", res.firstFightSec, (v) => v.toFixed(1));
  io.out(`A: ${res.matches.a} matches · B: ${res.matches.b} matches`);
  io.out(table(rows));
  io.out(
    res.significant.length
      ? `significant (p < 0.05): ${res.significant.join(", ")}`
      : "no significant differences (p < 0.05)",
  );
  return 0;
}

export interface BenchResult {
  single: { ticks: number; wallMs: number; ticksPerSec: number };
  batch: { matches: number; workers: number; wallMs: number; matchesPerSec: number; projected200on8Sec: number };
}

/** A 1v1 that always runs the full 15 minutes with armies fighting over control points. */
export function benchSpec(seed: number): MatchSpec {
  return {
    seed,
    players: [
      { leader: "terra", bot: "boom", botParams: { attackTick: 1e9, attackValue: 1e9 } },
      { leader: "sylva", bot: "boom", botParams: { attackTick: 1e9, attackValue: 1e9 } },
    ],
    maxTicks: DEFAULT_MAX_TICKS,
    contentOverrides: { rules: { sim: { controlWinAfterTick: 1_000_000_000 } } },
  };
}

async function cmdBench(a: Args, io: CliIO): Promise<number> {
  // Warm up the JIT, then time a full-length match on this thread.
  runMatch({ ...benchSpec(99), maxTicks: 2000 });
  const r = runMatch(benchSpec(1));
  const n = intFlag(a, "matches", 200);
  const workers = intFlag(a, "workers", availableParallelism());
  const specs: MatchSpec[] = [];
  const roster = ["rush", "boom", "turtle", "terraformer"];
  for (let i = 0; i < n; i++) {
    const L = LEADER_IDS;
    specs.push({
      seed: 1 + i,
      players: [
        { leader: L[i % L.length], bot: roster[i % roster.length] },
        { leader: L[(i + 3) % L.length], bot: roster[(i >> 2) % roster.length] },
      ],
    });
  }
  const t0 = performance.now();
  const results = await runBatch(specs, { workers, compact: true });
  const wallMs = performance.now() - t0;
  const res: BenchResult = {
    single: { ticks: r.endTick, wallMs: r.wallMs, ticksPerSec: r.ticksPerSec },
    batch: {
      matches: results.length,
      workers,
      wallMs: Math.round(wallMs),
      matchesPerSec: Math.round((results.length / (wallMs / 1000)) * 10) / 10,
      projected200on8Sec: Math.round((wallMs / 1000) * (200 / results.length) * (workers / 8) * 10) / 10,
    },
  };
  if (flag(a, "json")) io.out(JSON.stringify(res));
  else {
    io.out(
      `single core: 1v1 full match ${r.endTick} ticks in ${r.wallMs} ms → ${r.ticksPerSec} ticks/s (target ≥ 3000, ≤ 6 s)`,
    );
    io.out(
      `batch: ${res.batch.matches} matches on ${workers} workers in ${(wallMs / 1000).toFixed(2)} s → ${res.batch.matchesPerSec} matches/s · projected 200 on 8 cores ≈ ${res.batch.projected200on8Sec} s (target ≤ 60 s)`,
    );
  }
  return 0;
}

export async function cli(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let a: Args;
  try {
    a = parseArgs(argv);
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 2;
  }
  const cmd = a._[0] === "sim" ? a._.shift() && a._[0] : a._[0];
  if (flag(a, "help")) {
    io.out(HELP);
    return 0;
  }
  try {
    switch (cmd) {
      case "match":
        return await cmdMatch(a, io);
      case "batch":
        return await cmdBatch(a, io);
      case "sweep":
        return await cmdSweep(a, io);
      case "compare":
        return await cmdCompare(a, io);
      case "bench":
        return await cmdBench(a, io);
      case undefined:
      case "help":
        io.out(HELP);
        return 0;
      default:
        io.err(`unknown command "${cmd}"\n\n${HELP}`);
        return 2;
    }
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
