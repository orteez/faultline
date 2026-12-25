import { Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { TerrainRenderer } from "../src/render/terrain-renderer.ts";
import type { TerrainView } from "../src/terrain-mesh.ts";

function world(size: number, fill: number): TerrainView {
  const heights = new Uint8Array(size * size).fill(fill);
  return {
    width: size,
    height: size,
    heights,
    baseHeights: heights.slice(),
    terrain: new Uint8Array(size * size),
    flags: new Uint8Array(size * size),
  };
}

describe("TerrainRenderer", () => {
  it("builds one mesh per chunk, then remeshes only dirty chunks on a crater", () => {
    const scene = new Scene();
    const v = world(64, 4);
    // No time budget here: a cold JIT in CI must not split the batch.
    const t = new TerrainRenderer(scene, v, { chunk: 16, chunksX: 4, chunksY: 4, frameBudgetMs: Infinity });
    expect(t.meshes).toHaveLength(16);
    const geos = t.meshes.map((m) => m.geometry);

    // Crater straddling the chunk 5 / chunk 6 border (x = 31 | 32), as the sim would report it.
    for (let y = 20; y <= 22; y++) for (let x = 30; x <= 32; x++) v.heights[y * 64 + x] = 2;
    t.onTerrain([5, 6], 1000);
    t.update(1000);

    const rebuilt = t.meshes.map((m, i) => (m.geometry !== geos[i] ? i : -1)).filter((i) => i >= 0);
    expect(rebuilt).toEqual([5, 6]);
    expect(t.stats.chunks).toBe(2);
    expect(t.fresh.activeCount).toBe(9);
    expect(t.fresh.data[20 * 64 + 31]).toBe(255);
    t.dispose();
  });

  it("settles every queued chunk at once after a catch-up, with no fresh-dirt tint left", () => {
    const v = world(64, 4);
    const t = new TerrainRenderer(new Scene(), v, { chunk: 16, chunksX: 4, chunksY: 4, maxChunksPerFrame: 4 });
    const geos = t.meshes.map((m) => m.geometry);
    for (let ch = 0; ch < 16; ch++) v.heights[(Math.floor(ch / 4) * 16 + 8) * 64 + (ch % 4) * 16 + 8] = 7;
    t.onTerrain(
      Array.from({ length: 16 }, (_, i) => i),
      0,
    );
    t.settle(0);
    expect(t.dirty.pending).toBe(0);
    expect(t.meshes.filter((m, i) => m.geometry === geos[i])).toEqual([]);
    expect(t.fresh.activeCount).toBe(0);
    expect(t.fresh.data.some((value) => value > 0)).toBe(false);
    t.dispose();
  });

  it("spreads large edits over frames (≤ maxChunksPerFrame per update)", () => {
    const v = world(64, 4);
    const t = new TerrainRenderer(new Scene(), v, { chunk: 16, chunksX: 4, chunksY: 4, maxChunksPerFrame: 4 });
    for (let ch = 0; ch < 16; ch++) {
      const x = (ch % 4) * 16 + 8;
      const y = Math.floor(ch / 4) * 16 + 8;
      v.heights[y * 64 + x] = 7;
    }
    t.onTerrain(
      Array.from({ length: 16 }, (_, i) => i),
      0,
    );
    t.update(0);
    expect(t.stats.chunks).toBeLessThanOrEqual(4);
    let frames = 1;
    while (t.dirty.pending > 0) {
      t.update(0);
      frames++;
    }
    expect(t.stats.total).toBe(16);
    expect(frames).toBeGreaterThanOrEqual(4);
  });
});

describe("water", () => {
  /** Cells drawn by the water material, read back from the index groups of every chunk. */
  function waterCells(t: TerrainRenderer, width: number): number[] {
    const cells: number[] = [];
    for (const mesh of t.meshes) {
      const index = mesh.geometry.index;
      const position = mesh.geometry.getAttribute("position");
      for (const group of mesh.geometry.groups.filter((g) => g.materialIndex === 1)) {
        for (let i = group.start; i < group.start + group.count; i += 6) {
          const v = index?.getX(i) as number;
          cells.push(Math.floor(position.getZ(v) / 2) * width + Math.floor(position.getX(v) / 2));
        }
      }
    }
    return cells.sort((a, b) => a - b);
  }

  it("is drawn on exactly the sim's water cells, floods and drains included", () => {
    const v = world(32, 2);
    for (const c of [33, 34, 500]) v.terrain[c] = 2;
    const t = new TerrainRenderer(new Scene(), v, { chunk: 16, chunksX: 2, chunksY: 2, frameBudgetMs: Infinity });
    expect(waterCells(t, 32)).toEqual([33, 34, 500]);
    expect(t.shore[33]).toBeGreaterThan(0);

    v.terrain[34] = 0;
    v.terrain[600] = 2;
    t.onTerrain([0, 3], 0);
    t.update(0);
    expect(waterCells(t, 32)).toEqual([33, 500, 600]);
    expect(t.shore[34]).toBe(0);
    expect(t.shore[600]).toBeGreaterThan(0);
    t.dispose();
  });

  it("holds still for reduced motion", () => {
    const t = new TerrainRenderer(new Scene(), world(16, 1), { chunk: 16, chunksX: 1, chunksY: 1 });
    t.update(0);
    t.update(50);
    expect(t.waterTime.value).toBeCloseTo(0.05);
    t.update(100, true);
    expect(t.waterTime.value).toBeCloseTo(0.05);
    t.dispose();
  });
});
