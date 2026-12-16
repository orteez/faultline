import { Rng } from "@faultline/fixed";
import { describe, expect, it } from "vitest";
import { cellIndex, cellsInSquare } from "../src/heightfield.ts";
import { applyTerraform, levelCostHalves, terraformCost } from "../src/terraform.ts";
import { CellFlag, TerrainType } from "../src/terrain.ts";
import { bfsConnected, flatWorld } from "./helpers.ts";

describe("applyTerraform", () => {
  it("raises a 3x3 area and marks the chunk dirty", () => {
    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    const cells = cellsInSquare(w, 8, 8, 1);
    const res = applyTerraform(w, cells, +1);
    expect(res).toMatchObject({ ok: true, reason: "ok", changed: 9 });
    for (const c of cells) expect(w.heights[c]).toBe(4);
    expect(w.takeDirtyChunks()).toEqual([0]);
  });

  it("marks every chunk an edit straddles", () => {
    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    applyTerraform(w, cellsInSquare(w, 16, 16, 1), -1);
    expect(w.takeDirtyChunks()).toEqual([0, 1, 2, 3]);
  });

  it("clamps to 0..MAX_HEIGHT and reports no_change when nothing moves", () => {
    const w = flatWorld(
      32,
      32,
      [
        [2, 2],
        [29, 29],
      ],
      7,
    );
    expect(applyTerraform(w, [cellIndex(w, 10, 10)], +1).reason).toBe("no_change");
    expect(w.takeDirtyChunks()).toEqual([]);
  });

  it("rejects bedrock atomically (no partial edit)", () => {
    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    const cells = cellsInSquare(w, 10, 10, 1);
    w.flags[cells[8]] |= CellFlag.Bedrock;
    const before = w.heights.slice();
    const res = applyTerraform(w, cells, +1);
    expect(res).toMatchObject({ ok: false, reason: "bedrock", cell: cells[8] });
    expect(w.heights).toEqual(before);
    expect(w.takeDirtyChunks()).toEqual([]);
  });

  it("rejects bedrock terrain type too", () => {
    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    w.terrain[cellIndex(w, 5, 5)] = TerrainType.Bedrock;
    expect(applyTerraform(w, [cellIndex(w, 5, 5)], -1).reason).toBe("bedrock");
  });

  it("enforces enemy anchor zones but lets the owner and neutral edits through", () => {
    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    w.addAnchorZone(16, 16, 3, 0);
    const c = [cellIndex(w, 16, 16)];
    expect(applyTerraform(w, c, 1, { player: 1 }).reason).toBe("anchor_zone");
    expect(applyTerraform(w, c, 1, { player: 0 }).ok).toBe(true);
    expect(applyTerraform(w, c, 1).ok).toBe(true); // neutral (disaster)
  });

  it("rejects footprint cells", () => {
    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    w.flags[cellIndex(w, 3, 3)] |= CellFlag.Footprint;
    expect(applyTerraform(w, [cellIndex(w, 3, 3)], 1).reason).toBe("footprint");
  });

  it("rejects an edit that would wall a hub in, and rolls back exactly", () => {
    const w = flatWorld(32, 32, [
      [4, 16],
      [27, 16],
    ]);
    // Build a cliff wall (+2 = impassable) along x=12..13, leaving a gap at y=0..1.
    const wall: number[] = [];
    for (let y = 2; y < 32; y++) wall.push(cellIndex(w, 12, y), cellIndex(w, 13, y));
    expect(applyTerraform(w, wall, 2, { skipConnectivity: true }).ok).toBe(true);
    w.takeDirtyChunks();
    const hubA = cellIndex(w, 4, 16);
    const hubB = cellIndex(w, 27, 16);
    expect(w.regions.connected(hubA, hubB)).toBe(true);

    const heightsBefore = w.heights.slice();
    const regionsBefore = w.regions.cellRegion.slice();
    const revBefore = w.chunkRevision.slice();
    const gap = [cellIndex(w, 12, 0), cellIndex(w, 13, 0), cellIndex(w, 12, 1), cellIndex(w, 13, 1)];
    const res = applyTerraform(w, gap, 2, { player: 0 });
    expect(res).toMatchObject({ ok: false, reason: "walls_in_hub", cost: 0 });
    expect(w.heights).toEqual(heightsBefore);
    expect(w.regions.cellRegion).toEqual(regionsBefore);
    expect(w.chunkRevision).toEqual(revBefore);
    expect(w.takeDirtyChunks()).toEqual([]);
    expect(w.regions.connected(hubA, hubB)).toBe(true);

    // A ramp flag on the gap makes a +2 step walkable again, so the same edit is legal.
    for (const c of gap) w.flags[c] |= CellFlag.Ramp;
    expect(applyTerraform(w, gap, 2, { player: 0 }).ok).toBe(true);
  });

  it("charges supply with per-level cost scaling", () => {
    expect(levelCostHalves(3, 3, 4)).toBe(2); // 1st level away: 1x
    expect(levelCostHalves(3, 4, 5)).toBe(3); // 2nd: 1.5x
    expect(levelCostHalves(3, 5, 6)).toBe(4); // 3rd: 2x
    expect(levelCostHalves(3, 6, 5)).toBe(2); // back toward base: 1x
    expect(terraformCost(18)).toBe(30); // 3x3 at 1x = 30 Supply (GDD)
    expect(terraformCost(27)).toBe(45);

    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    w.supply[0] = 100 << 16;
    const cells = cellsInSquare(w, 10, 10, 1);
    expect(applyTerraform(w, cells, 1, { player: 0, charge: true }).cost).toBe(30);
    expect(applyTerraform(w, cells, 1, { player: 0, charge: true }).cost).toBe(45);
    expect(w.supply[0]).toBe(25 << 16);
    const before = w.heights.slice();
    expect(applyTerraform(w, cells, 1, { player: 0, charge: true }).reason).toBe("insufficient_supply");
    expect(w.heights).toEqual(before);
  });

  it("result does not depend on cell order or duplicates", () => {
    const a = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    const b = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    const cells = cellsInSquare(a, 10, 10, 2);
    applyTerraform(a, cells, 1);
    applyTerraform(b, [...cells].reverse().concat(cells), 1);
    expect(a.heights).toEqual(b.heights);
  });
});

describe("region graph", () => {
  it("agrees with a brute-force cell BFS under random edits", () => {
    const rng = new Rng(77);
    const w = flatWorld(64, 64, [
      [4, 4],
      [59, 59],
    ]);
    for (let i = 0; i < 200; i++) {
      const cx = rng.nextRange(0, 64);
      const cy = rng.nextRange(0, 64);
      const r = rng.nextRange(0, 4);
      const d = rng.nextRange(-3, 4);
      if (i % 7 === 0) for (const c of cellsInSquare(w, cx, cy, 0)) w.terrain[c] = TerrainType.Crystal;
      applyTerraform(w, cellsInSquare(w, cx, cy, r), d, { skipConnectivity: true });
      if (i % 7 === 0) w.regions.rebuildAll();
      if (i % 10 === 0) {
        for (let k = 0; k < 5; k++) {
          const a = rng.nextRange(0, w.cellCount);
          const b = rng.nextRange(0, w.cellCount);
          const blockedA = w.regions.nodeOfCell(a) < 0;
          const blockedB = w.regions.nodeOfCell(b) < 0;
          const expected = !blockedA && !blockedB && bfsConnected(w, a, b);
          expect(w.regions.connected(a, b)).toBe(expected);
        }
      }
    }
  });
});
