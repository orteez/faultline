/**
 * Pure (three-free) chunk mesh builder: blocky heightfield with flat cell tops and
 * vertical cliff walls coloured in per-level strata. Returns plain typed arrays so
 * it can be unit-tested and, later, moved into a mesher worker (ADR-0007).
 *
 * Colours come from `@faultline/art-tokens` (biome palette) and are emitted in
 * linear-light space, which is what three.js expects for vertex colours.
 *
 * Two passes (count quads, then fill exactly-sized typed arrays) keep a 16×16 chunk
 * well under 0.2 ms, so a crater's 1–4 dirty chunks remesh inside the 2 ms budget.
 */
import { BIOMES, type BiomeId, type BiomePalette, hexToRgb, mixHex, type Rgb, toLinear } from "@faultline/art-tokens";

export const CELL_SIZE = 2; // metres, matches sim CELL_M
export const LEVEL_HEIGHT = 1.25; // metres of rendered height per level
/** Height levels 0..MAX_LEVEL (sim MAX_HEIGHT). */
export const MAX_LEVEL = 7;

/** Sim TerrainType.Water. */
const TERRAIN_WATER = 2;
/** World flag bit for bedrock lanes (sim CellFlag.Bedrock). */
const FLAG_BEDROCK = 1;
/** World flag bit for ramps (sim CellFlag.Ramp). */
const FLAG_RAMP = 2;

export interface TerrainView {
  width: number;
  height: number;
  heights: Uint8Array;
  baseHeights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
}

export interface ChunkGeometry {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
  /** Index at which the water tops begin: everything before it is land and walls. */
  waterStart: number;
}

/** Precomputed linear-RGB colours for one biome. */
export interface TerrainPalette {
  readonly biome: BiomeId;
  /** [terrainType * (MAX_LEVEL + 1) + level] → top colour (untouched ground). */
  readonly tops: readonly Rgb[];
  /** Same layout, for cells dug/raised away from their starting height. */
  readonly dugTops: readonly Rgb[];
  /** Same layout, for bedrock-lane cells. */
  readonly laneTops: readonly Rgb[];
  /** Same layout, for player-built ramp cells (CellFlag.Ramp). */
  readonly rampTops: readonly Rgb[];
  /** Wall colour for the band between level i and i + 1 (strata, sampled by world height). */
  readonly strata: readonly Rgb[];
  /** Fresh-dirt tint target (linear), mixed in by the material while an edit is fresh. */
  readonly dugEarth: Rgb;
}

/** Terrain type ids (sim TerrainType) → biome palette key. */
const TERRAIN_KEYS = ["grass", "forest", "water", "mud", "bedrock", "crystal"] as const;
export const TERRAIN_TYPE_COUNT = TERRAIN_KEYS.length;
const LEVELS = MAX_LEVEL + 1;

/** How strongly each top picks up the strata colour of its level (height reads at a glance). */
const STRATA_TOP_MIX = 0.22;
/** Permanent tint for ground that no longer has its starting height. */
const DUG_TOP_MIX = 0.35;
const LANE_MIX = 0.3;
const RAMP_MIX = 0.45;
const RAMP_COLOR: Rgb = [0.68, 0.56, 0.34];

const lin = (hex: string): Rgb => toLinear(hexToRgb(hex));
const linMix = (a: string, b: string, t: number): Rgb => toLinear(mixHex(a, b, t));
const scale = (c: Rgb, k: number): Rgb => [c[0] * k, c[1] * k, c[2] * k];

export function makeTerrainPalette(biomeId: BiomeId = "canyon"): TerrainPalette {
  const b: BiomePalette = BIOMES[biomeId];
  const tops: Rgb[] = [];
  const dugTops: Rgb[] = [];
  const laneTops: Rgb[] = [];
  const rampTops: Rgb[] = [];
  for (let t = 0; t < TERRAIN_TYPE_COUNT; t++) {
    const base = b.terrain[TERRAIN_KEYS[t] as (typeof TERRAIN_KEYS)[number]];
    for (let h = 0; h < LEVELS; h++) {
      // Water stays water-coloured; everything else is banded by its level's stratum and
      // gets slightly brighter with height (sunlit highlands, shaded valleys).
      const strataMix = t === 2 ? 0 : STRATA_TOP_MIX;
      const light = 0.82 + (0.3 * h) / MAX_LEVEL;
      const top = scale(linMix(base, b.strata[h] as string, strataMix), light);
      tops.push(top);
      dugTops.push(mixLinear(top, lin(b.dugEarth), DUG_TOP_MIX));
      laneTops.push(mixLinear(top, lin(b.terrain.bedrock), LANE_MIX));
      rampTops.push(mixLinear(top, RAMP_COLOR, RAMP_MIX));
    }
  }
  return {
    biome: biomeId,
    tops,
    dugTops,
    laneTops,
    rampTops,
    strata: b.strata.map(lin),
    dugEarth: lin(b.dugEarth),
  };
}

function mixLinear(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

let defaultPalette: TerrainPalette | undefined;
export function defaultTerrainPalette(): TerrainPalette {
  defaultPalette ??= makeTerrainPalette("canyon");
  return defaultPalette;
}

/** Top colour of one cell: terrain type × height level, plus ramp / lane / dug variants. */
export function topColor(view: TerrainView, cell: number, palette = defaultTerrainPalette()): Rgb {
  const h = Math.min(MAX_LEVEL, view.heights[cell] as number);
  const t = Math.min(TERRAIN_TYPE_COUNT - 1, view.terrain[cell] as number);
  const i = t * LEVELS + h;
  if (((view.flags[cell] as number) & FLAG_RAMP) !== 0) return palette.rampTops[i] as Rgb;
  if (h !== view.baseHeights[cell]) return palette.dugTops[i] as Rgb;
  if (t === 0 && ((view.flags[cell] as number) & FLAG_BEDROCK) !== 0) return palette.laneTops[i] as Rgb;
  return palette.tops[i] as Rgb;
}

/** Wall colour for the band between `level - 1` and `level` (level ≥ 1). */
export function strataColor(level: number, palette = defaultTerrainPalette()): Rgb {
  return palette.strata[Math.max(0, Math.min(MAX_LEVEL, level - 1))] as Rgb;
}

// Side order: -X, +X, -Z, +Z.
const SIDE_DX = [-1, 1, 0, 0] as const;
const SIDE_DY = [0, 0, -1, 1] as const;

export function buildChunkGeometry(
  view: TerrainView,
  chunkX: number,
  chunkY: number,
  chunk = 16,
  palette: TerrainPalette = defaultTerrainPalette(),
): ChunkGeometry {
  const { width, height, heights } = view;
  const x0 = chunkX * chunk;
  const y0 = chunkY * chunk;
  const x1 = Math.min(width, x0 + chunk);
  const y1 = Math.min(height, y0 + chunk);
  const nb = (nx: number, ny: number) =>
    nx < 0 || ny < 0 || nx >= width || ny >= height ? -1 : (heights[ny * width + nx] as number);

  // Pass 1: count quads (1 top per cell + 1 wall quad per exposed level per side).
  let quads = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const h = heights[y * width + x] as number;
      quads++;
      for (let s = 0; s < 4; s++) {
        const nh = nb(x + SIDE_DX[s], y + SIDE_DY[s]);
        if (nh < h) quads += h - nh;
      }
    }
  }

  const positions = new Float32Array(quads * 12);
  const normals = new Float32Array(quads * 12);
  const colors = new Float32Array(quads * 12);
  const indices = new Uint32Array(quads * 6);
  let q = 0;
  // Water tops are indexed from the back, so that each material gets one run of indices.
  let landIndex = 0;
  let waterIndex = indices.length;
  let water = false;
  const quad = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    dx: number,
    dy: number,
    dz: number,
    nx: number,
    ny: number,
    nz: number,
    c: Rgb,
  ) => {
    const p = q * 12;
    positions[p] = ax;
    positions[p + 1] = ay;
    positions[p + 2] = az;
    positions[p + 3] = bx;
    positions[p + 4] = by;
    positions[p + 5] = bz;
    positions[p + 6] = cx;
    positions[p + 7] = cy;
    positions[p + 8] = cz;
    positions[p + 9] = dx;
    positions[p + 10] = dy;
    positions[p + 11] = dz;
    for (let k = 0; k < 12; k += 3) {
      normals[p + k] = nx;
      normals[p + k + 1] = ny;
      normals[p + k + 2] = nz;
      colors[p + k] = c[0];
      colors[p + k + 1] = c[1];
      colors[p + k + 2] = c[2];
    }
    const v = q * 4;
    let i = landIndex;
    if (water) {
      waterIndex -= 6;
      i = waterIndex;
    } else landIndex += 6;
    indices[i] = v;
    indices[i + 1] = v + 1;
    indices[i + 2] = v + 2;
    indices[i + 3] = v;
    indices[i + 4] = v + 2;
    indices[i + 5] = v + 3;
    q++;
  };

  const W = CELL_SIZE;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const cell = y * width + x;
      const h = heights[cell] as number;
      const top = h * LEVEL_HEIGHT;
      const wx = x * W;
      const wz = y * W;
      // Top face (counter-clockwise seen from +Y).
      water = view.terrain[cell] === TERRAIN_WATER;
      quad(wx, top, wz, wx, top, wz + W, wx + W, top, wz + W, wx + W, top, wz, 0, 1, 0, topColor(view, cell, palette));

      water = false;
      // Walls toward lower neighbours, one quad per level so strata show.
      for (let s = 0; s < 4; s++) {
        const sx = SIDE_DX[s];
        const sy = SIDE_DY[s];
        const nh = nb(x + sx, y + sy);
        if (nh >= h) continue;
        for (let lv = nh + 1; lv <= h; lv++) {
          const yb = (lv - 1) * LEVEL_HEIGHT;
          const yt = lv * LEVEL_HEIGHT;
          const c = strataColor(lv, palette);
          if (sx === -1) quad(wx, yb, wz, wx, yb, wz + W, wx, yt, wz + W, wx, yt, wz, -1, 0, 0, c);
          else if (sx === 1) quad(wx + W, yb, wz + W, wx + W, yb, wz, wx + W, yt, wz, wx + W, yt, wz + W, 1, 0, 0, c);
          else if (sy === -1) quad(wx + W, yb, wz, wx, yb, wz, wx, yt, wz, wx + W, yt, wz, 0, 0, -1, c);
          else quad(wx, yb, wz + W, wx + W, yb, wz + W, wx + W, yt, wz + W, wx, yt, wz + W, 0, 0, 1, c);
        }
      }
    }
  }
  return { positions, normals, colors, indices, waterStart: landIndex };
}
