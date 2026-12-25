/**
 * What the terrain shader knows about each cell, as texels (pure, three-free).
 *
 * The ground's colour and pattern are looked up per fragment from these, which lets an edge between two
 * surfaces wander a little without moving any geometry. It only wanders where that cannot mislead: on a cell
 * whose eight neighbours are level with it, with no water, ramp or dug ground among them.
 */
import { fromLinear } from "@faultline/art-tokens";
import { defaultTerrainPalette, type TerrainPalette, type TerrainView, topColor } from "../terrain-mesh.ts";
import { RAMP_X_TILE, RAMP_Z_TILE } from "./terrain-decals.ts";

const WATER = 2;
const FLAG_BEDROCK = 1;
const FLAG_RAMP = 2;

/** Bits of the info texel's R byte, above the terrain type in bits 0–2. */
export const CellBit = {
  Ramp: 8,
  Dug: 16,
  /** The surface may blend into its neighbours. */
  Open: 32,
  /** A ramp climbing along Z rather than X. */
  RampAlongZ: 64,
  Lane: 128,
} as const;

/** Sides, in the order of the cliff masks: -X, +X, -Z, +Z. */
const SIDES = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
] as const;

export interface CellTexels {
  /** RGBA per cell: type and `CellBit`s, height, cliff mask (low 4 bits drop, high 4 rise), decal tile. */
  readonly info: Uint8Array;
  /** RGBA per cell: the top colour, sRGB-encoded. */
  readonly color: Uint8Array;
}

/** The decal tile of a cliff mask: per side, base 3, level, drop or rise. */
function edgeCode(mask: number): number {
  let code = 0;
  for (let s = 3; s >= 0; s--) code = code * 3 + (((mask >> s) & 1) | (((mask >> (s + 4)) & 1) << 1));
  return code;
}

export function createCellTexels(view: TerrainView): CellTexels {
  return {
    info: new Uint8Array(view.width * view.height * 4),
    color: new Uint8Array(view.width * view.height * 4),
  };
}

/**
 * Writes the texels of the cells in `[x0, x1) × [y0, y1)`, clipped to the map. Returns true if any of them
 * became or stopped being water.
 */
export function bakeCells(
  out: CellTexels,
  view: TerrainView,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  palette: TerrainPalette = defaultTerrainPalette(),
): boolean {
  const { width, height, heights, terrain, flags, baseHeights } = view;
  let waterChanged = false;
  for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) {
      const cell = y * width + x;
      const h = heights[cell] as number;
      const type = terrain[cell] as number;
      const flag = flags[cell] as number;
      const ramp = (flag & FLAG_RAMP) !== 0;

      let mask = 0;
      let alongZ = false;
      for (let s = 0; s < 4; s++) {
        const nx = x + (SIDES[s] as readonly [number, number])[0];
        const ny = y + (SIDES[s] as readonly [number, number])[1];
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const n = ny * width + nx;
        const dh = (heights[n] as number) - h;
        if (dh === 0) continue;
        // One level with a ramp on either side is walkable, so it is not drawn as a cliff (ADR-0008).
        if (Math.abs(dh) === 1 && (ramp || ((flags[n] as number) & FLAG_RAMP) !== 0)) {
          if (s >= 2) alongZ = true;
          continue;
        }
        mask |= 1 << (dh < 0 ? s : s + 4);
      }

      let open = true;
      for (let dy = -1; dy <= 1 && open; dy++) {
        for (let dx = -1; dx <= 1 && open; dx++) {
          const nx = Math.min(width - 1, Math.max(0, x + dx));
          const ny = Math.min(height - 1, Math.max(0, y + dy));
          const n = ny * width + nx;
          open =
            heights[n] === h &&
            baseHeights[n] === h &&
            terrain[n] !== WATER &&
            ((flags[n] as number) & FLAG_RAMP) === 0;
        }
      }

      const i = cell * 4;
      if ((((out.info[i] as number) & 7) === WATER) !== (type === WATER)) waterChanged = true;
      out.info[i] =
        (type & 7) |
        (ramp ? CellBit.Ramp : 0) |
        (h !== baseHeights[cell] ? CellBit.Dug : 0) |
        (open ? CellBit.Open : 0) |
        (ramp && alongZ ? CellBit.RampAlongZ : 0) |
        ((flag & FLAG_BEDROCK) !== 0 ? CellBit.Lane : 0);
      out.info[i + 1] = h;
      out.info[i + 2] = mask;
      out.info[i + 3] = ramp && mask === 0 ? (alongZ ? RAMP_Z_TILE : RAMP_X_TILE) : edgeCode(mask);
      const top = fromLinear(topColor(view, cell, palette));
      out.color[i] = Math.round(top[0] * 255);
      out.color[i + 1] = Math.round(top[1] * 255);
      out.color[i + 2] = Math.round(top[2] * 255);
      out.color[i + 3] = 255;
    }
  }
  return waterChanged;
}

/** Cells from the shore beyond which water is at its darkest. */
export const SHORE_REACH = 4;
export const SHORE_STEP = 60;

/**
 * One byte per cell: 0 on land, and `SHORE_STEP` × the distance in cells (1..`SHORE_REACH`) to land on water.
 * Sampled with linear filtering, so it crosses half a step exactly on the true shoreline.
 */
export function shoreField(terrain: Uint8Array, width: number, height: number, out: Uint8Array): void {
  for (let i = 0; i < out.length; i++) out[i] = terrain[i] === WATER ? SHORE_REACH * SHORE_STEP : 0;
  const relax = (i: number, x: number, y: number, dx: number, dy: number) => {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= width || ny >= height) return;
    const d = (out[ny * width + nx] as number) + SHORE_STEP;
    if (d < (out[i] as number)) out[i] = d;
  };
  // Two chamfer sweeps: forward takes from above and left, backward from below and right.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (out[i] === 0) continue;
      relax(i, x, y, -1, 0);
      relax(i, x, y, 0, -1);
      relax(i, x, y, -1, -1);
      relax(i, x, y, 1, -1);
    }
  }
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      if (out[i] === 0) continue;
      relax(i, x, y, 1, 0);
      relax(i, x, y, 0, 1);
      relax(i, x, y, 1, 1);
      relax(i, x, y, -1, 1);
    }
  }
}
