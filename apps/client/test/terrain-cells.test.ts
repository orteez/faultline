import { describe, expect, it } from "vitest";
import {
  bakeCells,
  CellBit,
  createCellTexels,
  SHORE_REACH,
  SHORE_STEP,
  shoreField,
} from "../src/render/terrain-cells.ts";
import { NOISE_SIZE, noiseData } from "../src/render/terrain-noise.ts";
import type { TerrainView } from "../src/terrain-mesh.ts";

const SIZE = 8;
const WATER = 2;
const RAMP = 2;

function world(): TerrainView {
  const heights = new Uint8Array(SIZE * SIZE).fill(3);
  return {
    width: SIZE,
    height: SIZE,
    heights,
    baseHeights: heights.slice(),
    terrain: new Uint8Array(SIZE * SIZE),
    flags: new Uint8Array(SIZE * SIZE),
  };
}

function baked(view: TerrainView) {
  const texels = createCellTexels(view);
  bakeCells(texels, view, 0, 0, SIZE, SIZE);
  return (x: number, y: number) => {
    const i = (y * SIZE + x) * 4;
    const [bits = 0, height = 0, mask = 0] = texels.info.subarray(i, i + 3);
    return { bits, height, mask };
  };
}

const at = (x: number, y: number) => y * SIZE + x;

describe("cell texels", () => {
  it("lets only level, dry, untouched neighbourhoods blend", () => {
    const view = world();
    view.terrain[at(1, 1)] = WATER;
    view.heights[at(6, 6)] = 4;
    view.baseHeights[at(6, 6)] = 4;
    view.flags[at(6, 1)] = RAMP;
    const cell = baked(view);
    expect(cell(4, 4).bits & CellBit.Open).toBe(CellBit.Open);
    for (const [x, y] of [
      [1, 1],
      [2, 2],
      [5, 5],
      [6, 6],
      [5, 2],
    ] as const) {
      expect(cell(x, y).bits & CellBit.Open, `${x},${y}`).toBe(0);
    }
  });

  it("marks cliff edges per side: a drop on the higher cell, a rise on the lower", () => {
    const view = world();
    view.heights[at(4, 4)] = 5;
    const cell = baked(view);
    expect(cell(4, 4)).toMatchObject({ height: 5, mask: 0b0000_1111 });
    expect(cell(4, 4).bits & CellBit.Dug).toBe(CellBit.Dug);
    expect(cell(3, 4).mask).toBe(0b0010_0000); // rises toward +X
    expect(cell(4, 5).mask).toBe(0b0100_0000); // rises toward -Z
  });

  it("draws no cliff on a one-level step with a ramp, and notes which way the ramp climbs", () => {
    const view = world();
    view.heights[at(4, 4)] = 4;
    view.flags[at(4, 4)] = RAMP;
    const cell = baked(view);
    expect(cell(4, 4).mask).toBe(0);
    expect(cell(3, 4).mask).toBe(0);
    expect(cell(4, 4).bits & CellBit.RampAlongZ).toBe(CellBit.RampAlongZ);
    view.heights[at(4, 4)] = 5;
    expect(baked(view)(4, 4).mask).toBe(0b0000_1111);
  });

  it("reports when water appears or drains", () => {
    const view = world();
    const texels = createCellTexels(view);
    expect(bakeCells(texels, view, 0, 0, SIZE, SIZE)).toBe(false);
    view.terrain[at(3, 3)] = WATER;
    expect(bakeCells(texels, view, -1, -1, SIZE + 1, SIZE + 1)).toBe(true);
    expect(bakeCells(texels, view, 0, 0, SIZE, SIZE)).toBe(false);
    view.terrain[at(3, 3)] = 0;
    expect(bakeCells(texels, view, 0, 0, SIZE, SIZE)).toBe(true);
  });
});

describe("shore field", () => {
  it("is zero on land and counts cells to the shore on water", () => {
    const terrain = new Uint8Array(12 * 12);
    for (let y = 1; y < 11; y++) for (let x = 1; x < 11; x++) terrain[y * 12 + x] = WATER;
    const field = new Uint8Array(12 * 12);
    shoreField(terrain, 12, 12, field);
    const row = Array.from(field.subarray(6 * 12, 7 * 12), (v) => v / SHORE_STEP);
    expect(row).toEqual([0, 1, 2, 3, SHORE_REACH, SHORE_REACH, SHORE_REACH, SHORE_REACH, 3, 2, 1, 0]);
  });
});

describe("noise texture", () => {
  it("is the same every time and has no seam where it wraps", () => {
    const data = noiseData();
    expect(data).toEqual(noiseData());
    // Broad noise (red): the step across the wrap is no bigger than a step inside.
    const red = (x: number, y: number) => data[(y * NOISE_SIZE + x) * 4] as number;
    let inside = 0;
    let across = 0;
    for (let y = 0; y < NOISE_SIZE; y++) {
      inside = Math.max(inside, Math.abs(red(100, y) - red(101, y)));
      across = Math.max(across, Math.abs(red(NOISE_SIZE - 1, y) - red(0, y)));
    }
    expect(across).toBeLessThanOrEqual(inside * 2);
  });
});
