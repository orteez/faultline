import { describe, expect, it } from "vitest";
import { bakeCells, createCellTexels } from "../src/render/terrain-cells.ts";
import {
  DECAL_ONE,
  decalData,
  decalShade,
  RAMP_Z_TILE,
  STRATA_TEXELS,
  strataData,
  TILE,
  TILE_COLUMNS,
  TILE_ROWS,
} from "../src/render/terrain-decals.ts";
import type { TerrainView } from "../src/terrain-mesh.ts";

describe("lite ground decals", () => {
  it("leave a level cell alone, light the edge over a drop and shade the foot of a rise", () => {
    expect(decalShade(0, 1, 1)).toBe(1);
    // Code 1: a drop toward -X. Code 2: a rise toward -X.
    expect(decalShade(1, 0.2, 1)).toBeGreaterThan(1);
    expect(decalShade(1, 0.05, 1)).toBeLessThan(1);
    expect(decalShade(1, 1.5, 1)).toBe(1);
    expect(decalShade(2, 0.1, 1)).toBeLessThan(0.8);
    expect(decalShade(2, 1.5, 1)).toBe(1);
  });

  it("is the tile the cell texels point at", () => {
    const heights = new Uint8Array(9).fill(2);
    heights[4] = 3;
    const view: TerrainView = {
      width: 3,
      height: 3,
      heights,
      baseHeights: heights.slice(),
      terrain: new Uint8Array(9),
      flags: new Uint8Array(9),
    };
    const texels = createCellTexels(view);
    bakeCells(texels, view, 0, 0, 3, 3);
    const tile = (cell: number) => texels.info[cell * 4 + 3] as number;
    expect(tile(4)).toBe(1 + 3 + 9 + 27); // drops on all four sides
    expect(tile(3)).toBe(2 * 3); // a rise toward +X
    expect(tile(0)).toBe(0);
    view.flags[4] = 2;
    bakeCells(texels, view, 0, 0, 3, 3);
    expect(tile(4)).toBe(RAMP_Z_TILE); // a step on every side: Z wins

    const data = decalData();
    expect(data).toHaveLength(TILE * TILE_COLUMNS * TILE * TILE_ROWS);
    expect(data[0]).toBe(DECAL_ONE);
  });

  it("has one band of strata per height level", () => {
    const data = strataData("canyon");
    expect(data).toHaveLength(8 * STRATA_TEXELS * 4);
    const middle = (level: number) => Array.from(data.slice((level * STRATA_TEXELS + 5) * 4).slice(0, 3));
    expect(middle(0)).not.toEqual(middle(1));
    expect(middle(0)).toEqual([0x5e, 0x3a, 0x2b]);
  });
});
