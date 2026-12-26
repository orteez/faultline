/** The earthquake leaves a broken scarp along its fault line: one side up, the other down, with ways through. */
import { describe, expect, it } from "vitest";
import { SWEEP_STEP_TICKS } from "../src/constants.ts";
import type { Sim } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { allHubsConnected } from "../src/terraform.ts";
import { CellFlag } from "../src/terrain.ts";
import { bfsConnected, flatMatch, strikeNow } from "./helpers.ts";

/** Slices of the 4 s quake. */
const SLICES = 80 / SWEEP_STEP_TICKS;
/** A fault down the middle of the 64×64 map, from north to south. */
const FAULT = [32, 2, 32, 62] as const;

function quake(seed = 1): Sim {
  const sim = flatMatch(["terra", "mara"], seed);
  strikeNow(sim, "earthquake", ...FAULT);
  return sim;
}

const at = (sim: Sim, x: number, y: number) => sim.world.heights[y * sim.world.width + x] as number;
const changedRows = (sim: Sim) => {
  const rows: number[] = [];
  for (let c = 0; c < sim.world.cellCount; c++) {
    if (sim.world.heights[c] !== sim.world.baseHeights[c]) rows.push(Math.floor(c / sim.world.width));
  }
  return rows;
};

describe("earthquake", () => {
  it("leaves one side of the line raised and the other dropped, for good", () => {
    const sim = quake();
    sim.run(SLICES * SWEEP_STEP_TICKS + 1);
    expect(sim.peCount).toBe(0);
    let scarp = 0;
    let gaps = 0;
    for (let y = 4; y < 60; y++) {
      const row = [30, 31, 32, 33, 34].map((x) => at(sim, x, y));
      if (row.every((h) => h === 3)) gaps++;
      else {
        // Three cells one way (the line with them), two the other: a two-level cliff between.
        const high = row.filter((h) => h === 4).length;
        const low = row.filter((h) => h === 2).length;
        expect([high, low]).toEqual([3, 2]);
        scarp++;
      }
    }
    expect(scarp).toBeGreaterThan(25);
    expect(gaps).toBeGreaterThan(12);
    const after = sim.world.heights.slice();
    sim.run(200);
    expect(sim.world.heights).toEqual(after);
  });

  it("is a broken scarp, not a wall: the ground on both sides stays connected across it", () => {
    for (let seed = 1; seed <= 8; seed++) {
      const sim = quake(seed);
      sim.run(SLICES * SWEEP_STEP_TICKS + 1);
      for (const y of [10, 32, 54])
        expect(bfsConnected(sim.world, y * 64 + 24, y * 64 + 40), `seed ${seed}`).toBe(true);
    }
  });

  it("spreads along the line from its first end over 4 s", () => {
    const sim = quake();
    sim.step();
    const fronts = [Math.max(...changedRows(sim))];
    for (let k = 1; k < SLICES; k++) {
      sim.run(SWEEP_STEP_TICKS);
      fronts.push(Math.max(...changedRows(sim)));
    }
    expect(fronts[0]).toBeLessThan(8);
    expect(fronts[SLICES >> 1]).toBeGreaterThan(25);
    expect(fronts[SLICES >> 1]).toBeLessThan(40);
    expect(fronts[SLICES - 1]).toBeGreaterThan(55);
  });

  it("breaks the line at places the seed chooses, the same ones for the same seed", () => {
    const shape = (seed: number) => {
      const sim = quake(seed);
      sim.run(SLICES * SWEEP_STEP_TICKS + 1);
      return { heights: sim.world.heights.join(""), hash: sim.stateHash() };
    };
    expect(shape(3)).toEqual(shape(3));
    expect(shape(3).heights).not.toBe(shape(4).heights);
  });

  it("spares ground by a hub, bedrock and footprints", () => {
    const sim = flatMatch(["terra", "mara"]);
    const w = sim.world;
    // Straight over the west hub at (8, 32).
    strikeNow(sim, "earthquake", 8, 8, 8, 60);
    w.flags[12 * w.width + 8] |= CellFlag.Bedrock;
    w.flags[13 * w.width + 8] |= CellFlag.Footprint;
    sim.run(SLICES * SWEEP_STEP_TICKS + 1);
    for (let y = 22; y <= 42; y++) expect(at(sim, 8, y)).toBe(3);
    expect([at(sim, 8, 12), at(sim, 8, 13)]).toEqual([3, 3]);
    expect(changedRows(sim).length).toBeGreaterThan(0);
  });

  it("loses only the cells that would wall a hub in", () => {
    const sim = flatMatch(["terra", "mara"]);
    const w = sim.world;
    // A wall between the hubs with one narrow way through, and the fault down the wall.
    for (let y = 0; y < w.height; y++)
      if (y < 31 || y > 32) w.heights[y * w.width + 32] = w.baseHeights[y * w.width + 32] = 7;
    w.regions.rebuildAll();
    strikeNow(sim, "earthquake", ...FAULT);
    // The gaps are seeded: some seeds leave the way alone by chance, and the guard has to hold for all.
    sim.run(SLICES * SWEEP_STEP_TICKS + 1);
    expect(allHubsConnected(w)).toBe(true);
    const [a, b] = w.hubIds().map((id) => w.cellOfEntity(id)) as [number, number];
    expect(bfsConnected(w, a, b)).toBe(true);
    expect(changedRows(sim).some((y) => y < 15)).toBe(true);
    expect(changedRows(sim).some((y) => y > 50)).toBe(true);
  });

  it("goes on identically from a snapshot taken half-way", () => {
    const sim = quake();
    sim.run(SLICES * 2);
    expect(sim.peCount).toBeGreaterThan(0);
    const restored = deserializeSimState(serializeSimState(sim));
    for (let t = 0; t < SLICES * 3; t++) {
      sim.step();
      restored.step();
      expect(restored.stateHash(), `tick ${sim.tick}`).toBe(sim.stateHash());
    }
    expect(restored.world.heights).toEqual(sim.world.heights);
  });
});
