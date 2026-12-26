/** Effects with `overTicks` are applied a slice at a time, and the unfinished part is simulation state. */
import { describe, expect, it } from "vitest";
import { SWEEP_STEP_TICKS } from "../src/constants.ts";
import { dumpState, hashDump } from "../src/dump.ts";
import { shapeCells } from "../src/shapes.ts";
import type { Sim } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { allHubsConnected, previewTerraform } from "../src/terraform.ts";
import { bfsConnected, cast, flatMatch, put } from "./helpers.ts";

const LANCE_TELEGRAPH = 60;
/** Slices of the 6 s lance. */
const LANCE_SLICES = 120 / SWEEP_STEP_TICKS;

/** The lance from (12, 10) toward the south-east of a flat map, ready to strike on the next step after this. */
function lance(sim: Sim, from: [number, number] = [32, 4], to: [number, number] = [32, 60]): void {
  cast(sim, 0, 3, from[0], from[1], to[0], to[1]);
  sim.run(LANCE_TELEGRAPH);
}

const lowered = (sim: Sim): number[] => {
  const out: number[] = [];
  for (let c = 0; c < sim.world.cellCount; c++) if (sim.world.heights[c] < sim.world.baseHeights[c]) out.push(c);
  return out;
};
const row = (sim: Sim, c: number) => Math.floor(c / sim.world.width);

describe("Orbital Lance carves its trench along the line", () => {
  it("cuts from the first point to the second, a slice every few ticks", () => {
    const sim = flatMatch();
    lance(sim);
    expect(lowered(sim)).toEqual([]);
    const fronts: number[] = [];
    const counts: number[] = [];
    for (let k = 0; k < LANCE_SLICES; k++) {
      sim.step();
      const cells = lowered(sim);
      fronts.push(Math.max(...cells.map((c) => row(sim, c))));
      counts.push(cells.length);
      expect(cells.every((c) => sim.world.heights[c] === 1)).toBe(true);
      sim.run(SWEEP_STEP_TICKS - 1);
      expect(lowered(sim).length).toBe(counts[k]);
    }
    expect(fronts[0]).toBeLessThan(10);
    for (let k = 1; k < fronts.length; k++) expect(fronts[k]).toBeGreaterThanOrEqual(fronts[k - 1] as number);
    expect(fronts[LANCE_SLICES - 1]).toBeGreaterThan(50);
    expect(counts[LANCE_SLICES - 1]).toBeGreaterThan(counts[0] as number);
    expect(sim.peCount).toBe(0);
    // Every cell of the line, in the end, and one edit in the books.
    const shape = { kind: "line", lengthM: 200, widthM: 4 } as const;
    expect(lowered(sim)).toEqual(shapeCells(sim.world, shape, 32, 4, 32, 60));
    expect(sim.stats.terraformEdits[0]).toBe(1);
    expect(sim.stats.terraformCells[0]).toBe(lowered(sim).length);
  });

  it("works on top of a cell somebody else changed meanwhile", () => {
    const sim = flatMatch();
    lance(sim);
    sim.step();
    const ahead = 40 * sim.world.width + 32;
    sim.world.heights[ahead] = 6;
    sim.run(LANCE_SLICES * SWEEP_STEP_TICKS);
    expect(sim.world.heights[ahead]).toBe(4);
  });

  it("damages where the beam is, and each target once, however it moves", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const near = put(sim, "vd_spore_walker", 1, 32, 8);
    const far = put(sim, "vd_spore_walker", 1, 32, 50);
    const mine = put(sim, "vg_hammer_tank", 0, 33, 29);
    for (const id of [near, far, mine]) e.hp[id] = e.maxHp[id] = 5000;
    lance(sim);
    sim.run(2 * SWEEP_STEP_TICKS + 1);
    expect(e.hp[near]).toBe(4800);
    expect(e.hp[far]).toBe(5000);
    // Push the hit unit on ahead of the beam: the same sweep does not hit it again.
    e.posY[near] = (45 * 2 + 1) * 65536;
    sim.run(LANCE_SLICES * SWEEP_STEP_TICKS);
    expect(e.hp[near]).toBe(4800);
    expect(e.hp[far]).toBe(4800);
    expect(e.hp[mine]).toBe(5000);
  });

  it("drops only the part that would wall a hub in", () => {
    const sim = flatMatch();
    const w = sim.world;
    // A wall between the hubs with one gap, and the lance down the wall.
    for (let y = 0; y < w.height; y++)
      if (y < 30 || y > 33) w.heights[y * w.width + 32] = w.baseHeights[y * w.width + 32] = 7;
    w.regions.rebuildAll();
    lance(sim);
    sim.run(LANCE_SLICES * SWEEP_STEP_TICKS);
    expect(allHubsConnected(w)).toBe(true);
    const [a, b] = w.hubIds().map((id) => w.cellOfEntity(id)) as [number, number];
    // From beside the hub footprints, which the passability rule of cells does not block.
    expect(bfsConnected(w, a, b)).toBe(true);
    // The rest of the trench was cut, beyond the gap too.
    expect(lowered(sim).some((c) => row(sim, c) < 20)).toBe(true);
    expect(lowered(sim).some((c) => row(sim, c) > 45)).toBe(true);
    // Only the cells that cannot go were kept: any other cell of the trench, rejected with its slice, was cut alone.
    const open = flatMatch();
    lance(open);
    open.run(LANCE_SLICES * SWEEP_STEP_TICKS);
    const cut = new Set(lowered(sim));
    const kept = lowered(open).filter((c) => !cut.has(c));
    expect(kept.length).toBeGreaterThan(0);
    for (const c of kept)
      expect(previewTerraform(w, [c], -2, { charge: false }).reason, `cell ${c}`).toBe("walls_in_hub");
  });
});

describe("Tectonic Shift rises in steps", () => {
  it("goes up from the centre outward, one level a pass, and carries its units", () => {
    const sim = flatMatch(["terra", "mara"]);
    const w = sim.world;
    const e = w.entities;
    const rider = put(sim, "vg_rifle_squad", 0, 32, 32);
    cast(sim, 0, 3, 32, 32);
    sim.run(60);
    const at = (x: number) => w.heights[32 * w.width + x] as number;
    sim.step();
    expect([at(32), at(37), at(42)]).toEqual([4, 3, 3]);
    sim.run(4 * SWEEP_STEP_TICKS);
    expect([at(32), at(37), at(42)]).toEqual([4, 4, 4]);
    sim.run(SWEEP_STEP_TICKS);
    expect([at(32), at(42)]).toEqual([5, 4]);
    sim.run(4 * SWEEP_STEP_TICKS);
    expect([at(32), at(37), at(42), at(43)]).toEqual([5, 5, 5, 3]);
    expect(sim.peCount).toBe(0);
    expect(w.heights[w.cellOfEntity(rider)]).toBe(5);
    expect(e.alive[rider]).toBe(1);
  });
});

describe("a sweep is simulation state", () => {
  it("is the same for the same seed", () => {
    const hashes = [0, 1].map(() => {
      const sim = flatMatch();
      lance(sim);
      sim.run(50);
      return sim.stateHash();
    });
    expect(hashes[0]).toBe(hashes[1]);
  });

  it("goes on identically from a snapshot taken half-way", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const target = put(sim, "vd_carapace", 1, 32, 8);
    e.hp[target] = e.maxHp[target] = 5000;
    lance(sim);
    sim.run(LANCE_SLICES * 2);
    expect(sim.peCount).toBeGreaterThan(0);
    const restored = deserializeSimState(serializeSimState(sim));
    expect(restored.stateHash()).toBe(sim.stateHash());
    expect(hashDump(dumpState(restored))).toBe(hashDump(dumpState(sim)));
    for (let t = 0; t < LANCE_SLICES * 3; t++) {
      sim.step();
      restored.step();
      expect(restored.stateHash(), `tick ${sim.tick}`).toBe(sim.stateHash());
    }
    expect([...restored.world.heights]).toEqual([...sim.world.heights]);
    expect(sim.peCount).toBe(0);
  });

  it("hashes what is left of it", () => {
    const sim = flatMatch();
    lance(sim);
    sim.run(9);
    const before = sim.stateHash();
    sim.peStep[0]++;
    expect(sim.stateHash()).not.toBe(before);
  });
});
