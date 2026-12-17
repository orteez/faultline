import { Sim, type SimMap } from "@faultline/sim";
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
