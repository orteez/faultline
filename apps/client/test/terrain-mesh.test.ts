import { BIOMES, hexToRgb, toLinear } from "@faultline/art-tokens";
import { describe, expect, it } from "vitest";
import {
  buildChunkGeometry,
  makeTerrainPalette,
  strataColor,
  type TerrainView,
  topColor,
} from "../src/terrain-mesh.ts";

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

describe("strata colouring", () => {
  it("walls take the biome strata colour of their level band (from art-tokens)", () => {
    const pal = makeTerrainPalette("canyon");
    expect(pal.strata).toHaveLength(8);
    expect(strataColor(1, pal)).toEqual(toLinear(hexToRgb(BIOMES.canyon.strata[0])));
    expect(strataColor(5, pal)).toEqual(toLinear(hexToRgb(BIOMES.canyon.strata[4])));
  });

  it("tops are banded by height level: same terrain, different level → different colour", () => {
    const v = view(16, 16, 2);
    v.baseHeights.fill(2);
    const low = topColor(v, 0);
    v.heights[0] = 6;
    v.baseHeights[0] = 6;
    const high = topColor(v, 0);
    expect(high).not.toEqual(low);
    // Higher ground reads brighter.
    expect(high[0] + high[1] + high[2]).toBeGreaterThan(low[0] + low[1] + low[2]);
  });

  it("bedrock-lane cells are tinted differently from plain grass", () => {
    const v = view(16, 16, 3);
    const plain = topColor(v, 0);
    v.flags[0] = 1;
    expect(topColor(v, 0)).not.toEqual(plain);
  });
});

describe("remesh cost", () => {
  it("rebuilding the chunks a crater touches stays well under the 2 ms main-thread budget", () => {
    const W = 128;
    const v = view(W, W, 3);
    // Rough terrain so chunks carry plenty of wall quads.
    for (let i = 0; i < W * W; i++) v.heights[i] = (i * 7 + ((i / W) | 0) * 3) % 8;
    v.baseHeights.set(v.heights);
    // Worst case: a crater on a chunk corner → 4 chunks.
    const chunks: [number, number][] = [
      [1, 1],
      [2, 1],
      [1, 2],
      [2, 2],
    ];
    for (let i = 0; i < 20; i++) for (const [cx, cy] of chunks) buildChunkGeometry(v, cx, cy, 16); // warm up JIT
    const runs: number[] = [];
    for (let r = 0; r < 30; r++) {
      const t0 = performance.now();
      for (const [cx, cy] of chunks) buildChunkGeometry(v, cx, cy, 16);
      runs.push(performance.now() - t0);
    }
    runs.sort((a, b) => a - b);
    // Wall-clock budget: asserted by `pnpm test:perf` (serial), not under the parallel unit run.
    if (process.env.FAULTLINE_PERF === "1") expect(runs[runs.length >> 1]).toBeLessThan(2);
  });
});
