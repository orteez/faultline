import { Rng } from "@faultline/fixed";
import { describe, expect, it } from "vitest";
import { TERRAFORM_RAMP_DELTA, UNIT_RADIUS_Q16 } from "../src/constants.ts";
import { EntityType } from "../src/entities.ts";
import { cellIndex, cellsInSquare } from "../src/heightfield.ts";
import { applyTerraform, levelCostHalves, previewTerraform, terraformCost } from "../src/terraform.ts";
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

  it("distinguishes allied vs enemy anchor zones in 2v2 and leaves the world byte-identical on reject (review R24)", () => {
    const w = flatWorld(32, 32, [
      [4, 4],
      [27, 4],
      [4, 27],
      [27, 27],
    ]);
    const teams = new Uint8Array([0, 1, 0, 1]);
    w.addAnchorZone(4, 27, 3, 2);
    w.addAnchorZone(27, 4, 3, 1);
    w.supply[0] = 100 << 16;
    w.supply[1] = 100 << 16;
    w.supply[3] = 100 << 16;

    const p2Cells = cellsInSquare(w, 4, 27, 1);
    const p1Cells = cellsInSquare(w, 27, 4, 1);

    const hBefore = w.heights.slice();
    const fBefore = w.flags.slice();
    const sBefore = w.supply.slice();
    const revBefore = w.chunkRevision.slice();
    const regBefore = w.regions.cellRegion.slice();

    // Teammate (player 0 -> player 2's anchor zone) is rejected with "allied_anchor_zone".
    const allyRes = applyTerraform(w, p2Cells, 1, { player: 0, teams, charge: true });
    expect(allyRes).toEqual({
      ok: false,
      reason: "allied_anchor_zone",
      cost: 0,
      changed: 0,
      cell: Math.min(...p2Cells),
    });
    expect(previewTerraform(w, p2Cells, 1, { player: 0, teams, charge: true }).reason).toBe("allied_anchor_zone");

    // Team 1 teammate (player 3 -> player 1's anchor zone) is also rejected with "allied_anchor_zone".
    expect(applyTerraform(w, p1Cells, 1, { player: 3, teams, charge: true }).reason).toBe("allied_anchor_zone");

    // Enemy (player 1 -> player 2's anchor zone) is rejected with "anchor_zone".
    const enemyRes = applyTerraform(w, p2Cells, 1, { player: 1, teams, charge: true });
    expect(enemyRes).toEqual({
      ok: false,
      reason: "anchor_zone",
      cost: 0,
      changed: 0,
      cell: Math.min(...p2Cells),
    });
    expect(previewTerraform(w, p2Cells, 1, { player: 1, teams, charge: true }).reason).toBe("anchor_zone");

    // World must remain byte-identical with no dirty chunks after all rejections.
    expect(w.heights).toEqual(hBefore);
    expect(w.flags).toEqual(fBefore);
    expect(w.supply).toEqual(sBefore);
    expect(w.chunkRevision).toEqual(revBefore);
    expect(w.regions.cellRegion).toEqual(regBefore);
    expect(w.takeDirtyChunks()).toEqual([]);

    // Owner (player 2) and neutral edits are still permitted inside player 2's anchor zone.
    expect(applyTerraform(w, [cellIndex(w, 4, 27)], 1, { player: 2, teams }).ok).toBe(true);
    expect(applyTerraform(w, [cellIndex(w, 4, 27)], -1, { teams }).ok).toBe(true);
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

  it("FL-019: rejects edits that wall in an allied hub (review R24)", () => {
    const w = flatWorld(32, 32, [
      [4, 4],
      [27, 27],
    ]);
    // Add a second hub owned by player 0 (ally/expansion) at (4, 27).
    w.entities.create(EntityType.Hub, 0, (4 * 2 + 1) << 16, (27 * 2 + 1) << 16, 1000);
    // Wall off corner (0..8, 22..31) leaving a single 2-cell gap at (8, 30..31).
    const wall: number[] = [];
    for (let x = 0; x <= 9; x++) wall.push(cellIndex(w, x, 21), cellIndex(w, x, 22));
    for (let y = 23; y <= 29; y++) wall.push(cellIndex(w, 8, y), cellIndex(w, 9, y));
    expect(applyTerraform(w, wall, 2, { skipConnectivity: true }).ok).toBe(true);
    // Closing the gap walls in the expansion hub even though hub 0 and hub 1 still reach each other.
    const gap = [cellIndex(w, 8, 30), cellIndex(w, 9, 30), cellIndex(w, 8, 31), cellIndex(w, 9, 31)];
    expect(applyTerraform(w, gap, 2, { player: 0 }).reason).toBe("walls_in_hub");
  });

  it("FL-019: skips global region-graph BFS when local regions and border edges do not shrink", () => {
    const w = flatWorld(64, 64, [
      [4, 4],
      [59, 59],
    ]);
    const skips0 = w.regions.fastSkips;
    const checks0 = w.regions.fullChecks;
    // Raising by +1 on flat ground keeps every edge passable (|Δh| ≤ 1) → fast-path skip.
    expect(applyTerraform(w, cellsInSquare(w, 20, 20, 1), 1, { player: 0 }).ok).toBe(true);
    expect(w.regions.fastSkips).toBe(skips0 + 1);
    expect(w.regions.fullChecks).toBe(checks0);
    expect(w.regions.lastVisited).toBe(0);

    // Raising the same 3x3 again to +2 creates a cliff split → triggers full region-graph BFS.
    expect(applyTerraform(w, cellsInSquare(w, 20, 20, 1), 1, { player: 0 }).ok).toBe(true);
    expect(w.regions.fullChecks).toBe(checks0 + 1);
    expect(w.regions.lastVisited).toBeGreaterThan(0);

    // Adding a ramp merges the cliff back into the surrounding region → fast-path skip.
    const skips1 = w.regions.fastSkips;
    const checks1 = w.regions.fullChecks;
    expect(applyTerraform(w, cellsInSquare(w, 20, 20, 1), TERRAFORM_RAMP_DELTA, { player: 0 }).ok).toBe(true);
    expect(w.regions.fastSkips).toBe(skips1 + 1);
    expect(w.regions.fullChecks).toBe(checks1);
  });

  it("FL-021: ramp mode (delta=0) sets CellFlag.Ramp, charges 1x supply, and bridges 2-level cliffs", () => {
    const w = flatWorld(32, 32, [
      [2, 2],
      [29, 29],
    ]);
    w.supply[0] = 100 << 16;
    const cells = cellsInSquare(w, 10, 10, 1);
    const res = applyTerraform(w, cells, TERRAFORM_RAMP_DELTA, { player: 0, charge: true });
    expect(res).toMatchObject({ ok: true, reason: "ok", cost: 30, changed: 9 });
    for (const c of cells) expect(w.flags[c] & CellFlag.Ramp).toBe(CellFlag.Ramp);
    // Ramping the same area again is a no-op.
    expect(applyTerraform(w, cells, TERRAFORM_RAMP_DELTA, { player: 0, charge: true }).reason).toBe("no_change");
  });

  it("FL-031: previewTerraform matches applyTerraform 100% across 500 random edits without mutating world", () => {
    const rng = new Rng(20261217);
    const w = flatWorld(64, 64, [
      [6, 6],
      [57, 57],
    ]);
    // Sprinkle bedrock, footprints, and anchor zones to exercise every rejection reason.
    w.addAnchorZone(6, 6, 6, 0);
    w.addAnchorZone(57, 57, 6, 1);
    for (let x = 28; x <= 32; x++) w.flags[cellIndex(w, x, 30)] |= CellFlag.Bedrock;
    for (let y = 10; y <= 14; y++) w.flags[cellIndex(w, 14, y)] |= CellFlag.Footprint;
    w.supply[0] = 2000 << 16;
    w.supply[1] = 2000 << 16;

    const deltas = [-1, 0, 1, 2];
    for (let i = 0; i < 500; i++) {
      const player = i & 1;
      const cx = rng.nextRange(0, 64);
      const cy = rng.nextRange(0, 64);
      const r = rng.nextRange(0, 2);
      const delta = deltas[rng.nextRange(0, deltas.length)];
      const cells = cellsInSquare(w, cx, cy, r);
      const opts = { player, charge: true };

      const hBefore = w.heights.slice();
      const fBefore = w.flags.slice();
      const sBefore = w.supply.slice();
      const revBefore = w.chunkRevision.slice();
      const regBefore = w.regions.cellRegion.slice();
      const prev = previewTerraform(w, cells, delta, opts);
      // Preview must leave world completely unchanged.
      expect(w.heights).toEqual(hBefore);
      expect(w.flags).toEqual(fBefore);
      expect(w.supply).toEqual(sBefore);
      expect(w.chunkRevision).toEqual(revBefore);
      expect(w.regions.cellRegion).toEqual(regBefore);

      const applied = applyTerraform(w, cells, delta, opts);
      expect({
        ok: prev.ok,
        reason: prev.reason,
        cost: prev.cost,
        changed: prev.changed,
        cell: prev.cell,
      }).toEqual(applied);
    }
    expect(UNIT_RADIUS_Q16).toBeGreaterThan(0);
  });
});
