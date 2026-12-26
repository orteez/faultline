/** Forest is cover: ground units in it take less weapon damage (rules.terrain.forestCoverPct). */
import { RULES } from "@faultline/content";
import { describe, expect, it } from "vitest";
import { EntityType } from "../src/entities.ts";
import { TerrainType } from "../src/terrain.ts";
import { flatMatch, put } from "./helpers.ts";

/** Damage of the first hit one hammer tank lands on a target, in forest or not, from below or level. */
function firstHit(target: string, forest: boolean, uphill: boolean): number {
  const sim = flatMatch();
  const w = sim.world;
  const e = w.entities;
  if (forest) w.terrain[20 * w.width + 36] = TerrainType.Forest;
  if (uphill) w.heights[20 * w.width + 36] = 4;
  put(sim, "vg_hammer_tank", 0, 32, 20);
  const t = put(sim, target, 1, 36, 20);
  e.maxHp[t] = e.hp[t] = 100_000;
  for (let i = 0; i < 100 && e.hp[t] === 100_000; i++) {
    // The target stays put and does not fire back.
    e.cooldown[t] = sim.tick + 100;
    sim.step();
  }
  return 100_000 - e.hp[t];
}

describe("forest cover", () => {
  it("takes a quarter off weapon damage to ground units", () => {
    expect(RULES.terrain.forestCoverPct).toBe(25);
    const open = firstHit("vd_carapace", false, false);
    expect(open).toBeGreaterThan(0);
    expect(firstHit("vd_carapace", true, false)).toBe(open - Math.trunc((open * 25) / 100));
  });

  it("comes after high ground, each taking its share of what is left", () => {
    const open = firstHit("vd_carapace", false, false);
    const high = open - Math.trunc((open * RULES.terrain.highGroundDamageReductionPct) / 100);
    expect(firstHit("vd_carapace", false, true)).toBe(high);
    expect(firstHit("vd_carapace", true, true)).toBe(high - Math.trunc((high * 25) / 100));
  });

  it("does not cover aircraft", () => {
    const hp = [false, true].map((forest) => {
      const run = flatMatch();
      if (forest) run.world.terrain[20 * run.world.width + 36] = TerrainType.Forest;
      put(run, "vg_flak_walker", 0, 32, 20);
      const t = put(run, "vd_glider", 1, 36, 20);
      run.world.entities.maxHp[t] = run.world.entities.hp[t] = 100_000;
      for (let i = 0; i < 40; i++) run.step();
      return run.world.entities.hp[t];
    });
    expect(hp[0]).toBeLessThan(100_000);
    expect(hp[1]).toBe(hp[0]);
  });

  it("does not cover structures", () => {
    const hp = [false, true].map((forest) => {
      const sim = flatMatch();
      const w = sim.world;
      if (forest) w.terrain[20 * w.width + 36] = TerrainType.Forest;
      put(sim, "vg_hammer_tank", 0, 32, 20);
      const turret = sim.content.buildingIndex.get("turret_air") as number;
      const t = sim.spawnStructure(turret, 1, 73 * 65536, 41 * 65536, 0);
      expect(w.entities.type[t]).toBe(EntityType.Building);
      w.entities.maxHp[t] = w.entities.hp[t] = 100_000;
      sim.run(40);
      return w.entities.hp[t];
    });
    expect(hp[0]).toBeLessThan(100_000);
    expect(hp[1]).toBe(hp[0]);
  });
});
