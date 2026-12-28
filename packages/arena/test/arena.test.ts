import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONTENT } from "@faultline/content";
import { describe, expect, it, vi } from "vitest";
import { aggregate } from "../src/aggregate.ts";
import { runBatch } from "../src/batch.ts";
import { BOT_NAMES } from "../src/bots/index.ts";
import { cli } from "../src/cli.ts";
import { compare } from "../src/compare.ts";
import { loadMap, mapPackage } from "../src/maps.ts";
import { createMatchSim, type MatchSpec, replayMatch, runMatch } from "../src/match.ts";
import { applyOverrides, parseOverride, parseRange } from "../src/overrides.ts";
import { twoProportionTest, wilson } from "../src/stats-math.ts";
import { sweep } from "../src/sweep.ts";

/** These tests play whole matches: seconds alone, and several times that beside the rest of the suite. */
vi.setConfig({ testTimeout: 30_000 });

const spec = (seed: number, a = "boom", b = "rush", extra: Partial<MatchSpec> = {}): MatchSpec => ({
  seed,
  players: [
    { leader: "terra", bot: a },
    { leader: "sylva", bot: b },
  ],
  maxTicks: 6000,
  ...extra,
});

const strip = (r: ReturnType<typeof runMatch>) => ({ ...r, wallMs: 0, ticksPerSec: 0, index: undefined });

describe("wilson / significance", () => {
  it("matches reference values", () => {
    const w = wilson(50, 100);
    expect(w.p).toBe(0.5);
    expect(w.lo).toBeCloseTo(0.4038, 3);
    expect(w.hi).toBeCloseTo(0.5962, 3);
    const z = wilson(0, 10);
    expect(z.lo).toBe(0);
    expect(z.hi).toBeCloseTo(0.2775, 3);
    expect(wilson(0, 0)).toMatchObject({ p: 0, lo: 0, hi: 1 });
    expect(twoProportionTest(70, 100, 50, 100).significant).toBe(true);
    expect(twoProportionTest(52, 100, 50, 100).significant).toBe(false);
  });
});

describe("overrides", () => {
  it("patches id-keyed tables by full id or unique suffix", () => {
    const c = applyOverrides(CONTENT, parseOverride("units.hammer_tank.hp=300"), { rules: { startingSupply: 777 } });
    expect(c.units.find((u) => u.id === "vg_hammer_tank")?.hp).toBe(300);
    expect(c.rules.startingSupply).toBe(777);
    expect(CONTENT.units.find((u) => u.id === "vg_hammer_tank")?.hp).not.toBe(300); // not mutated
    expect(() => applyOverrides(CONTENT, parseOverride("units.nope.hp=1"))).toThrow();
    expect(parseRange("200..400:50")).toEqual([200, 250, 300, 350, 400]);
  });

  it("rejects fields that do not exist, so a typo cannot pass for a change with no effect", () => {
    const bad = (expr: string) => () => applyOverrides(CONTENT, parseOverride(expr));
    expect(bad("units.hammer_tank.hpp=300")).toThrow(/units\.vg_hammer_tank\.hpp: no such field \(have .*\bhp\b/);
    expect(bad("unit.hammer_tank.hp=300")).toThrow(/no such field/);
    expect(bad("rules.startingSuply=1")).toThrow(/no such field/);
    expect(bad("rules.terrain.mudSlow=1")).toThrow(/no such field/);
    expect(bad("rules.sim.controlWinAfterTicks=1")).toThrow(/no such field/);
    expect(bad("rules.sim.structureWeapons.hubb.damage=1")).toThrow(/no such field/);
    expect(bad("rules.sim.structureWeapons.hub.dmg=1")).toThrow(/no such field/);
    expect(bad("damageMatrix.acid.vehicles=1")).toThrow(/no such field/);
    expect(bad("units.hammer_tank.constructor=1")).toThrow(/no such field/);
    expect(bad("powers.mara_riptide.effects.0.ticks=1")).toThrow(/is a list/);
    expect(bad("units.hammer_tank.hp.max=1")).toThrow(/has no fields/);
    expect(bad("rules.terrain=1")).toThrow(/must be an object/);
  });

  it("accepts optional fields the base content leaves out", () => {
    const tank = CONTENT.units.find((u) => u.id === "vg_hammer_tank");
    expect(tank).not.toHaveProperty("maxAlive");
    const c = applyOverrides(
      CONTENT,
      parseOverride("units.hammer_tank.maxAlive=2"),
      parseOverride("rules.sim.controlWinAfterTick=6000"),
      parseOverride("rules.sim.captureTicks=100"),
    );
    expect(c.units.find((u) => u.id === "vg_hammer_tank")?.maxAlive).toBe(2);
    expect(c.rules.sim).toEqual({ controlWinAfterTick: 6000, captureTicks: 100 });
  });

  it("change outcomes and content version", () => {
    const base = runMatch(spec(4));
    const buffed = runMatch(spec(4, "boom", "rush", { contentOverrides: { units: { rifle_squad: { damage: 200 } } } }));
    expect(buffed.contentVersion).not.toBe(base.contentVersion);
    expect(buffed.finalHash).not.toBe(base.finalHash);
  });
});

describe("runMatch", () => {
  it("is deterministic in-process", () => {
    const a = runMatch(spec(7, "boom", "terraformer", { hashEvery: 500 }));
    const b = runMatch(spec(7, "boom", "terraformer", { hashEvery: 500 }));
    expect(strip(b)).toEqual(strip(a));
  });

  it.each(BOT_NAMES)("bot %s completes a match within maxTicks", (bot) => {
    const r = runMatch(spec(2, bot, "boom", { maxTicks: 9000 }));
    expect(r.endTick).toBeLessThanOrEqual(9000);
    expect(["elimination", "control", "timeout"]).toContain(r.reason);
    if (r.reason === "timeout") expect(r.winner).toBeNull();
    else expect(r.winner === 0 || r.winner === 1).toBe(true);
    expect(r.stats[0].supplyEarned).toBeGreaterThan(0);
    expect(r.timeline.length).toBeGreaterThan(1);
  });

  it("ends with a winner or a draw at the default cap", () => {
    const r = runMatch({ ...spec(9, "rush", "rush"), maxTicks: undefined });
    expect(r.endTick).toBeLessThanOrEqual(18_000);
    expect(r.winner === null ? r.reason === "timeout" : r.reason !== "timeout").toBe(true);
  });

  it("scripted bot follows a JSON build order", () => {
    const script = {
      steps: [{ build: "extractor" }, { build: "barracks" }, { train: "starterInfantry", count: 4 }],
      after: "rush",
    };
    const r = runMatch({
      ...spec(3, "scripted", "boom"),
      players: [
        { leader: "terra", bot: "scripted", botParams: { script } },
        { leader: "sylva", bot: "boom" },
      ],
    });
    expect(r.stats[0].buildingsBuilt.extractor ?? 0).toBeGreaterThan(0);
  });

  it("replays reproduce the final hash", () => {
    const r = runMatch(spec(5, "random", "terraformer", { recordReplay: true, maxTicks: 3000 }));
    expect(r.replay).toBeDefined();
    const again = replayMatch(r.replay as NonNullable<typeof r.replay>);
    expect(again.finalHash).toBe(r.finalHash);
    expect(again.endTick).toBe(r.endTick);
  });

  it("is fast (smoke: ≥ 1000 ticks/s with a generous margin)", () => {
    runMatch(spec(1, "boom", "boom", { maxTicks: 1000 })); // warm-up
    const r = runMatch(spec(2, "boom", "boom", { maxTicks: 6000 }));
    expect(r.endTick / (r.wallMs / 1000)).toBeGreaterThan(1000);
  });
});

describe("batch, aggregate, compare, sweep", () => {
  it("worker threads give the same results as in-process", async () => {
    const specs = [spec(1), spec(2, "turtle", "boom"), spec(3, "terraformer", "rush")];
    const local = await runBatch(specs, { workers: 0 });
    const pooled = await runBatch(specs, { workers: 2 });
    expect(pooled.map((r) => r.finalHash)).toEqual(local.map((r) => r.finalHash));
    expect(pooled.map((r) => r.stats)).toEqual(local.map((r) => r.stats));
  });

  it("streams JSONL and aggregates win rates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "arena-"));
    const out = join(dir, "r.jsonl");
    try {
      const specs = [1, 2, 3, 4].map((s) => spec(s, s % 2 ? "boom" : "rush", s % 2 ? "rush" : "boom"));
      const results = await runBatch(specs, { workers: 2, out });
      const lines = readFileSync(out, "utf8").trim().split("\n");
      expect(lines).toHaveLength(4);
      const agg = aggregate(results);
      expect(agg.matches).toBe(4);
      const games = Object.values(agg.byBot).reduce((n, r) => n + r.games, 0);
      expect(games).toBe(8);
      expect(agg.firstFight.targetSec).toBe(90);
      const cmp = compare(results, results);
      expect(cmp.significant).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sweeps a parameter", async () => {
    const res = await sweep({
      params: [{ path: "units.vg_rifle_squad.hp", values: [40, 400] }],
      matchups: [spec(0).players],
      seeds: 2,
      base: { maxTicks: 3000 },
      workers: 0,
    });
    expect(res.points).toHaveLength(2);
    expect(res.points[0].matches).toBe(2);
  });
});

describe("cli", () => {
  it("runs match --json and rejects unknown commands", async () => {
    let out = "";
    const io = { out: (s: string) => (out += s), err: () => {} };
    expect(await cli(["match", "--seed", "2", "--max-ticks", "2000", "--json"], io)).toBe(0);
    expect(JSON.parse(out).endTick).toBeLessThanOrEqual(2000);
    expect(await cli(["frobnicate"], io)).toBe(2);
  });

  it("prints the help for <command> --help without playing a match", async () => {
    let out = "";
    const io = { out: (s: string) => (out += s), err: () => {} };
    expect(await cli(["batch", "--help"], io)).toBe(0);
    expect(out).toContain("sim batch");
    expect(out).not.toContain("win rate");
  });
});

describe("map files", () => {
  const path = fileURLToPath(new URL("../../../maps/sunlit-canyon.fmap", import.meta.url));
  it("plays an authored map when @faultline/map is available", async () => {
    if (!existsSync(path) || !(await mapPackage())) return;
    await loadMap(path);
    const r = runMatch({ ...spec(1), map: path, maxTicks: 2000 });
    expect(r.map).toBe(path);
    expect(r.endTick).toBeGreaterThan(0);
  });
});

describe("disasters", () => {
  const long = (disasters?: MatchSpec["disasters"]) =>
    spec(5, "turtle", "turtle", { maxTicks: 4000, disasters, recordReplay: true });

  it("is off by default, and off changes nothing", () => {
    const a = runMatch(long());
    const b = runMatch(long("off"));
    expect(a.disasters).toBe("off");
    expect(b.finalHash).toBe(a.finalHash);
  });

  it("plays and replays disasters", () => {
    const off = runMatch(long());
    // Chaos starts its first disaster by tick 1600, well inside this match.
    const on = runMatch(long("chaos"));
    expect(on.disasters).toBe("chaos");
    expect(on.finalHash).not.toBe(off.finalHash);
    const replay = on.replay as NonNullable<typeof on.replay>;
    expect(replay.disasters).toBe("chaos");
    expect(replayMatch(replay).finalHash).toBe(on.finalHash);
    expect(replayMatch({ ...replay, disasters: undefined }).finalHash).not.toBe(on.finalHash);
    expect(aggregate([off, on]).disasters).toEqual(["chaos", "off"]);
  });

  it("filters disasters by the map's biome", async () => {
    if (!(await mapPackage())) return;
    const map = fileURLToPath(new URL("../../../maps/snow-ridge.fmap", import.meta.url));
    expect((await loadMap(map)).biome).toBe("snow-ridge");
    expect(createMatchSim(spec(1, "boom", "rush", { map, disasters: "light" })).sim.disasters.biome).toBe("ridge");
  });

  it("takes --disasters on the command line and rejects unknown modes", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
    expect(await cli(["match", "--disasters", "light", "--max-ticks", "200", "--json"], io)).toBe(0);
    expect(JSON.parse(out[0]).disasters).toBe("light");
    expect(await cli(["match", "--disasters", "heavy"], io)).toBe(1);
    expect(err.join()).toContain('unknown disasters mode "heavy"');
  });
});
