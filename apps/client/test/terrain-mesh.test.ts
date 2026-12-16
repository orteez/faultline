import { describe, expect, it } from "vitest";
import { buildChunkGeometry, type TerrainView } from "../src/terrain-mesh.ts";

function view(width: number, height: number, fill: number): TerrainView {
  const heights = new Uint8Array(width * height).fill(fill);
  return {
    width,
    height,
    heights,
    baseHeights: heights.slice(),
    terrain: new Uint8Array(width * height),
    flags: new Uint8Array(width * height),
  };
}

describe("buildChunkGeometry", () => {
  it("flat interior chunk = one quad per cell, no walls", () => {
    const v = view(48, 48, 3);
    const g = buildChunkGeometry(v, 1, 1, 16);
    expect(g.positions.length / 3).toBe(256 * 4);
    expect(g.indices.length).toBe(256 * 6);
    expect(g.colors.length).toBe(g.positions.length);
  });

  it("a raised cell adds one strata quad per level on each exposed side", () => {
    const v = view(48, 48, 3);
    v.heights[20 * 48 + 20] = 5; // +2 levels, 4 exposed sides → 8 wall quads
    const g = buildChunkGeometry(v, 1, 1, 16);
    expect(g.positions.length / 3).toBe((256 + 8) * 4);
  });

  it("fresh earth is tinted differently from untouched ground", () => {
    const v = view(16, 16, 3);
    const a = buildChunkGeometry(v, 0, 0, 16).colors.slice(0, 3);
    v.heights[0] = 2;
    const b = buildChunkGeometry(v, 0, 0, 16).colors.slice(0, 3);
    expect(Array.from(a)).not.toEqual(Array.from(b));
  });
});
