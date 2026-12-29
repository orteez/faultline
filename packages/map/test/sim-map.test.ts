import { CELL_POS_SHIFT, EntityType, Sim, type SimMap } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { generateMap, toSimMap } from "../src/index.ts";

describe("toSimMap", () => {
  it("orders starts by slot and loads into the sim", () => {
    const m = generateMap({ seed: 7, width: 128, height: 128, biome: "canyon", players: 2, symmetry: "rot-180" });
    const sm = toSimMap(m);
    expect(sm.starts).toHaveLength(2);
    expect(sm.controlPoints.length).toBeGreaterThan(0);
    const sim = new Sim({ seed: 1, map: sm satisfies SimMap, players: 2 });
    sim.run(20);
    expect(sim.world.width).toBe(128);
  });
});

describe("toSimMap on maps with more hubs than players", () => {
  const city = () =>
    generateMap({ seed: 4404, width: 256, height: 192, biome: "overgrown-city", players: 6, symmetry: "mirror-x" });
  const startsOf = (sim: Sim, players: number) => {
    const e = sim.world.entities;
    const out: { x: number; y: number }[] = [];
    for (let p = 0; p < players; p++)
      for (let id = 0; id < e.highWater; id++)
        if (e.alive[id] && e.type[id] === EntityType.Hub && e.owner[id] === p)
          out.push({ x: e.posX[id] >> CELL_POS_SHIFT, y: e.posY[id] >> CELL_POS_SHIFT });
    return out;
  };

  it("gives a 1v1 two hubs that mirror each other", () => {
    const sm = toSimMap(city());
    const [a, b] = startsOf(new Sim({ seed: 1, map: sm, players: 2 }), 2);
    expect(b).toEqual({ x: sm.width - 1 - a.x, y: a.y });
  });

  it("starts each team on its own side, whichever slots it holds", () => {
    const sm = toSimMap(city());
    const left = (teams: number[]) =>
      startsOf(new Sim({ seed: 1, map: sm, players: teams.map((team) => ({ team })) }), teams.length).map(
        (s) => s.x < sm.width / 2,
      );
    expect(left([0, 1, 0, 1])).toEqual([true, false, true, false]);
    expect(left([0, 0, 1, 1])).toEqual([true, true, false, false]);
    expect(left([1, 0])).toEqual([false, true]);
  });

  it("puts a self-symmetric control point on the true centre line", () => {
    const sm = toSimMap(city());
    expect(sm.controlPoints.filter((c) => c.x === (sm.width - 1) / 2)).toHaveLength(1);
  });
});
