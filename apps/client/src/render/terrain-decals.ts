/**
 * The lite ground shader's baked art: the lips, wall-foot shade and ramp treads of every kind of cell, and the
 * rock layers up a cliff. Looking these up costs far less per pixel than working them out, which is what lets
 * the lite shader fit an integrated GPU (ADR-0015). Pure apart from the two texture constructors.
 */
import { BIOMES, type BiomeId, fromLinear, hexToRgb, toLinear } from "@faultline/art-tokens";
import { ClampToEdgeWrapping, DataTexture, LinearFilter, RedFormat, SRGBColorSpace } from "three/webgpu";
import { CELL_SIZE, MAX_LEVEL } from "../terrain-mesh.ts";

export const TILE = 16;
export const TILE_COLUMNS = 16;
export const TILE_ROWS = 6;
/** Tiles 0..80 are the edge codes: per side (-X, +X, -Z, +Z), base 3: level, drop or rise. */
export const RAMP_X_TILE = 81;
export const RAMP_Z_TILE = 82;
/** A texel of this value leaves the colour unchanged; the shader reads it as `value / DECAL_ONE`. */
export const DECAL_ONE = 128;

/** Brightness multiplier at `(x, z)` metres into a cell of the given tile. */
export function decalShade(tile: number, x: number, z: number): number {
  if (tile === RAMP_X_TILE || tile === RAMP_Z_TILE) {
    const along = tile === RAMP_X_TILE ? x : z;
    return Math.floor(along / 0.25) % 2 === 0 ? 1.07 : 0.93;
  }
  const dist = [x, CELL_SIZE - x, z, CELL_SIZE - z];
  let drop = CELL_SIZE;
  let rise = CELL_SIZE;
  for (let s = 0, code = tile; s < 4; s++, code = Math.floor(code / 3)) {
    if (code % 3 === 1) drop = Math.min(drop, dist[s] as number);
    if (code % 3 === 2) rise = Math.min(rise, dist[s] as number);
  }
  let shade = drop < 0.34 ? 1.24 : 1;
  if (drop < 0.13) shade = 0.66;
  return shade * (1 - 0.3 * Math.max(0, 1 - rise / 0.75));
}

export function decalData(): Uint8Array {
  const width = TILE * TILE_COLUMNS;
  const data = new Uint8Array(width * TILE * TILE_ROWS).fill(DECAL_ONE);
  for (let tile = 0; tile <= RAMP_Z_TILE; tile++) {
    const left = (tile % TILE_COLUMNS) * TILE;
    const top = Math.floor(tile / TILE_COLUMNS) * TILE;
    for (let j = 0; j < TILE; j++) {
      for (let i = 0; i < TILE; i++) {
        const shade = decalShade(tile, ((i + 0.5) / TILE) * CELL_SIZE, ((j + 0.5) / TILE) * CELL_SIZE);
        data[(top + j) * width + left + i] = Math.min(255, Math.round(shade * DECAL_ONE));
      }
    }
  }
  return data;
}

/** Texels per height level of the strata ramp. */
export const STRATA_TEXELS = 16;

/** RGBA, one texel wide: the biome's layers from level 0 up, each with a seam below and a ledge on top. */
export function strataData(biome: BiomeId): Uint8Array {
  const data = new Uint8Array((MAX_LEVEL + 1) * STRATA_TEXELS * 4);
  for (let level = 0; level <= MAX_LEVEL; level++) {
    const base = toLinear(hexToRgb(BIOMES[biome].strata[level] as string));
    for (let t = 0; t < STRATA_TEXELS; t++) {
      const k = t < 2 ? 0.72 : t >= STRATA_TEXELS - 2 ? 1.16 : t === 8 ? 0.88 : 1;
      const srgb = fromLinear([base[0] * k, base[1] * k, base[2] * k]);
      const i = (level * STRATA_TEXELS + t) * 4;
      for (let c = 0; c < 3; c++) data[i + c] = Math.min(255, Math.round((srgb[c] as number) * 255));
      data[i + 3] = 255;
    }
  }
  return data;
}

function linear(tex: DataTexture): DataTexture {
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearFilter;
  tex.wrapS = ClampToEdgeWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export function decalTexture(): DataTexture {
  return linear(new DataTexture(decalData(), TILE * TILE_COLUMNS, TILE * TILE_ROWS, RedFormat));
}

export function strataTexture(biome: BiomeId): DataTexture {
  const tex = new DataTexture(strataData(biome), 1, (MAX_LEVEL + 1) * STRATA_TEXELS);
  tex.colorSpace = SRGBColorSpace;
  return linear(tex);
}
