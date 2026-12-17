import { describe, expect, it } from "vitest";
import {
  bfsDistances,
  brushFlag,
  brushFlatten,
  brushLower,
  brushPaintTerrain,
  brushRaise,
  brushRamp,
  brushSmooth,
  CellFlag,
  cloneMap,
  type FaultlineMap,
  idx,
  TerrainType,
} from "../src/index.ts";
import { flatMap } from "./helpers.ts";

/** Indices whose (height, terrain, flags) differ between two maps. */
function diff(a: FaultlineMap, b: FaultlineMap): number[] {
  const out: number[] = [];
  for (let i = 0; i < a.heights.length; i++) {
    if (a.heights[i] !== b.heights[i] || a.terrain[i] !== b.terrain[i] || a.flags[i] !== b.flags[i]) out.push(i);
  }
  return out;
}

function sortedUnique(xs: number[]): boolean {
  for (let i = 1; i < xs.length; i++) if (xs[i] <= xs[i - 1]) return false;
  return true;
}

describe("brushes return exactly the changed cells", () => {
  const ops: [string, (m: FaultlineMap) => number[]][] = [
    ["raise", (m) => brushRaise(m, { x: 10, y: 10 }, 3, { amount: 2 })],
    ["lower", (m) => brushLower(m, { x: 10, y: 10 }, 3)],
    ["flatten", (m) => brushFlatten(m, { x: 12, y: 10 }, 4, { height: 5 })],
    ["smooth", (m) => brushSmooth(m, { x: 10, y: 10 }, 5, { iterations: 2 })],
    ["ramp", (m) => brushRamp(m, { x: 2, y: 2 }, { x: 20, y: 12 }, 1, { fromHeight: 2, toHeight: 6 })],
    ["paint", (m) => brushPaintTerrain(m, { x: 10, y: 10 }, 2, { terrain: TerrainType.Mud })],
    ["flag", (m) => brushFlag(m, { x: 10, y: 10 }, 2, { flag: CellFlag.Bedrock })],
  ];
  for (const [name, op] of ops) {
    it(name, () => {
      const m = flatMap();
      // Some relief so smooth has something to do.
      for (let y = 8; y < 13; y++) for (let x = 8; x < 13; x++) m.heights[idx(m, x, y)] = 6;
      const before = cloneMap(m);
      const changed = op(m);
      expect(changed.length).toBeGreaterThan(0);
      expect(sortedUnique(changed)).toBe(true);
      expect(changed).toEqual(diff(before, m));
      // Re-applying an idempotent brush changes nothing.
      if (name === "flatten" || name === "paint" || name === "flag") expect(op(m)).toEqual([]);
    });
  }

  it("clamps heights to 0..7 and clips at the map edge", () => {
    const m = flatMap();
    brushRaise(m, { x: 0, y: 0 }, 2, { amount: 20 });
    expect(m.heights[0]).toBe(7);
    brushLower(m, { x: 0, y: 0 }, 2, { amount: 20 });
    expect(m.heights[0]).toBe(0);
    expect(brushRaise(m, { x: -50, y: -50 }, 3)).toEqual([]);
  });

  it("respectBedrock leaves bedrock cells untouched", () => {
    const m = flatMap();
    brushFlag(m, { x: 10, y: 10 }, 1, { flag: CellFlag.Bedrock });
    const changed = brushRaise(m, { x: 10, y: 10 }, 3, { respectBedrock: true });
    expect(changed).not.toContain(idx(m, 10, 10));
    expect(m.heights[idx(m, 10, 10)]).toBe(2);
  });

  it("flag can clear bits", () => {
    const m = flatMap();
    brushFlag(m, { x: 5, y: 5 }, 1, { flag: CellFlag.Ramp });
    const cleared = brushFlag(m, { x: 5, y: 5 }, 1, { flag: CellFlag.Ramp, set: false });
    expect(cleared.length).toBe(5);
    expect(m.flags.every((f) => f === 0)).toBe(true);
  });

  it("a ramp makes a plateau reachable", () => {
    const m = flatMap();
    for (let y = 30; y < 50; y++) for (let x = 30; x < 50; x++) m.heights[idx(m, x, y)] = 6;
    const start = idx(m, 5, 5);
    expect(bfsDistances(m, [start])[idx(m, 40, 40)]).toBe(-1);
    brushRamp(m, { x: 20, y: 40 }, { x: 33, y: 40 }, 1, { fromHeight: 2, toHeight: 6 });
    expect(bfsDistances(m, [start])[idx(m, 40, 40)]).toBeGreaterThan(0);
  });
});
