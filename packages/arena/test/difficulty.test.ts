import { fileURLToPath } from "node:url";
import { CONTENT } from "@faultline/content";
import { Rng } from "@faultline/fixed";
import { CommandKind } from "@faultline/protocol";
import { EntityType, Sim, TerrainType } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { hasEffectAt } from "../src/bots/common.ts";
import { BOT_NAMES, BOTS, type BotContext, DIFFICULTY_NAMES, getBot } from "../src/bots/index.ts";
import { loadMap } from "../src/maps.ts";
import { createMatchSim, runMatch } from "../src/match.ts";
import { BotView } from "../src/view.ts";

const cellCenter = (c: number) => (c * 2 * 65536 + 65536) | 0;

describe("AI difficulty ladder (easy, normal, hard, brutal)", () => {
  it("exports all four difficulties in DIFFICULTY_NAMES, BOTS, and BOT_NAMES", () => {
    expect(DIFFICULTY_NAMES).toEqual(["easy", "normal", "hard", "brutal"]);
    for (const name of DIFFICULTY_NAMES) {
      expect(BOT_NAMES).toContain(name);
      expect(typeof BOTS[name]).toBe("function");
      expect(getBot(name)).toBe(BOTS[name]);
    }
  });

  it.each(DIFFICULTY_NAMES)("bot %s is deterministic for the same seed", (difficulty) => {
    const spec = {
      seed: 1337,
      players: [
        { leader: "terra", bot: difficulty },
        { leader: "sylva", bot: "normal" },
      ],
      maxTicks: 4000,
      botInterval: 4,
    };
    const a = runMatch(spec);
    const b = runMatch(spec);
    expect(b.finalHash).toBe(a.finalHash);
    expect(b.endTick).toBe(a.endTick);
    expect(b.winner).toBe(a.winner);
    expect(b.reason).toBe(a.reason);
    expect(b.stats).toEqual(a.stats);
  });

  it.each(["normal", "hard", "brutal"] as const)("bot %s executes terraform edits", (difficulty) => {
    const r = runMatch({
      seed: 42,
      players: [
        { leader: "terra", bot: difficulty },
        { leader: "sylva", bot: "easy" },
      ],
      maxTicks: 8000,
      botInterval: 4,
    });
    expect(r.stats[0].terraformEdits).toBeGreaterThan(0);
  });

  it("hard and brutal adaptively queue anti-air units against enemy air", () => {
    for (const difficulty of ["hard", "brutal"] as const) {
      const sim = new Sim({
        seed: 77,
        width: 128,
        height: 128,
        players: [{ leader: "terra" }, { leader: "rook" }],
        startingSupply: 2000,
      });
      sim.world.supply[0] = 5000 * 65536;

      const e = sim.world.entities;
      let hubId = -1;
      for (let id = 0; id < e.highWater; id++) {
        if (e.alive[id] && e.type[id] === EntityType.Hub && e.owner[id] === 0) {
          hubId = id;
          break;
        }
      }
      expect(hubId).toBeGreaterThanOrEqual(0);

      // Build extractor, 2 reactors, and foundry via protocol commands so anti-air (vg_flak_walker) can train.
      const extDef = sim.content.buildingIndex.get("extractor");
      const rctDef = sim.content.buildingIndex.get("reactor");
      const fndDef = sim.content.buildingIndex.get("foundry");
      expect(extDef).toBeDefined();
      expect(rctDef).toBeDefined();
      expect(fndDef).toBeDefined();

      sim.applyCommand({ kind: CommandKind.Build, player: 0, hub: hubId, socket: 0, buildingType: extDef as number });
      sim.applyCommand({ kind: CommandKind.Build, player: 0, hub: hubId, socket: 1, buildingType: rctDef as number });
      sim.applyCommand({ kind: CommandKind.Build, player: 0, hub: hubId, socket: 2, buildingType: rctDef as number });
      sim.applyCommand({ kind: CommandKind.Build, player: 0, hub: hubId, socket: 3, buildingType: fndDef as number });
      sim.run(400);

      sim.players.tier[0] = 2;
      sim.world.supply[0] = 2000 * 65536;

      // Spawn 4 enemy flying gunships so air-heavy counter kicks in.
      const gunship = sim.content.unitIndex.get("vg_gunship") as number;
      for (let i = 0; i < 4; i++) {
        sim.spawnUnit(gunship, 1, cellCenter(90 + i), cellCenter(90));
      }

      const aaIdx = sim.content.unitIndex.get("vg_flak_walker") as number;
      const ctx: BotContext = { rng: new Rng(1234), params: {}, mem: {} };
      const cmds = getBot(difficulty)(new BotView(sim, 0), ctx);
      const trainsAa = cmds.some((c) => c.kind === CommandKind.Train && c.unitType === aaIdx);
      expect(trainsAa).toBe(true);
    }
  });

  it.each(["normal", "hard", "brutal"] as const)(
    "bot %s saves up for and builds a second base",
    (difficulty) => {
      // About four brutal players in ten expand in a mirror, so three matches can all miss.
      const hubs = [1, 2, 3, 4, 5, 6].flatMap((seed) =>
        runMatch({
          seed,
          players: [
            { leader: "terra", bot: difficulty },
            { leader: "terra", bot: difficulty },
          ],
        }).stats.map((s) => s.buildingsBuilt.hub ?? 0),
      );
      expect(Math.max(...hubs)).toBeGreaterThan(0);
    },
    30_000,
  );

  it("does not waste Mara's Freeze where there is no water", () => {
    const { sim } = createMatchSim({
      seed: 1,
      players: [
        { leader: "mara", bot: "normal" },
        { leader: "terra", bot: "normal" },
      ],
    });
    const view = new BotView(sim, 0);
    const freeze = CONTENT.powers.find((p) => p.id === "mara_freeze");
    const riptide = CONTENT.powers.find((p) => p.id === "mara_riptide");
    if (!freeze || !riptide) throw new Error("missing Mara powers");
    const at = { x: 10, y: 10 };
    const cell = at.y * sim.world.width + at.x;
    sim.world.terrain[cell] = TerrainType.Grass;
    expect(hasEffectAt(view, freeze.effects, at)).toBe(false);
    expect(hasEffectAt(view, riptide.effects, at)).toBe(true);
    sim.world.terrain[cell] = TerrainType.Water;
    expect(hasEffectAt(view, freeze.effects, at)).toBe(true);
  });

  it("hard beats easy >= 6/8 and brutal beats easy >= 5/6 across paired slots", () => {
    const runPaired = (strong: "hard" | "brutal", seeds: readonly number[]) => {
      let wins = 0;
      let total = 0;
      for (const seed of seeds) {
        const a = runMatch({
          seed,
          players: [
            { leader: "terra", bot: strong },
            { leader: "sylva", bot: "easy" },
          ],
          maxTicks: 15000,
          botInterval: 4,
        });
        total++;
        if (a.winner === 0) wins++;

        const b = runMatch({
          seed,
          players: [
            { leader: "terra", bot: "easy" },
            { leader: "sylva", bot: strong },
          ],
          maxTicks: 15000,
          botInterval: 4,
        });
        total++;
        if (b.winner === 1) wins++;
      }
      return { wins, total };
    };

    const hardRes = runPaired("hard", [1, 2, 3, 4]);
    expect(hardRes.wins).toBeGreaterThanOrEqual(6);

    const brutalRes = runPaired("brutal", [1, 2, 3]);
    expect(brutalRes.wins).toBeGreaterThanOrEqual(5);
  }, 30_000);

  // Brutal once lost this pairing (36.7% over 120 games): it spent on main tanks, extra terraform
  // and single-target power casts. botInterval is left at the hosts' default of 10 ticks.
  // Projectiles took some of brutal's edge (58/72 over seeds 5001..5012 before, 47/72 after): volleys now overshoot
  // targets that are already dead, and artillery shells can be walked away from.
  it("brutal beats hard >= 8/12 across paired slots", () => {
    const pairings = [
      ["terra", "sylva"],
      ["rook", "kade"],
      ["mara", "vex"],
    ] as const;
    let wins = 0;
    for (const [first, second] of pairings) {
      for (const seed of [5001, 5002]) {
        for (const brutalSlot of [0, 1]) {
          const r = runMatch({
            seed,
            players: [
              { leader: first, bot: brutalSlot === 0 ? "brutal" : "hard" },
              { leader: second, bot: brutalSlot === 1 ? "brutal" : "hard" },
            ],
          });
          if (r.winner === brutalSlot) wins++;
        }
      }
    }
    expect(wins).toBeGreaterThanOrEqual(8);
  }, 30_000);

  // Brutal once lost these maps to Hard: it waited for a large army before saving for its second base.
  it.each(["sunlit-canyon", "snow-ridge"])(
    "brutal beats hard >= 8/12 on %s",
    async (name) => {
      const map = fileURLToPath(new URL(`../../../maps/${name}.fmap`, import.meta.url));
      await loadMap(map);
      let wins = 0;
      for (const [first, second] of [
        ["terra", "sylva"],
        ["rook", "kade"],
        ["mara", "vex"],
      ]) {
        for (const seed of [5001, 5002]) {
          for (const brutalSlot of [0, 1]) {
            const r = runMatch({
              seed,
              map,
              players: [
                { leader: first, bot: brutalSlot === 0 ? "brutal" : "hard" },
                { leader: second, bot: brutalSlot === 1 ? "brutal" : "hard" },
              ],
            });
            if (r.winner === brutalSlot) wins++;
          }
        }
      }
      expect(wins).toBeGreaterThanOrEqual(8);
    },
    60_000,
  );
});
