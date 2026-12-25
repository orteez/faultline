/**
 * A small tileable noise texture, generated in code: the source of every grain, blotch and crack on the ground
 * and water. Mipmapped, so far zoom averages it out instead of shimmering. Pure apart from `noiseTexture`.
 *
 * R: broad value noise · G: fine value noise · B: distance to the border between two cells (cracks) ·
 * A: one random value per cell (facets).
 */
import { DataTexture, LinearFilter, LinearMipmapLinearFilter, RepeatWrapping } from "three/webgpu";

export const NOISE_SIZE = 256;

/** Integer hash to 0..1. */
function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 0xffffffff;
}

/** Tileable value noise with `period` lattice cells across the unit square. */
function valueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const at = (i: number, j: number) => hash(i % period, j % period, seed);
  const a = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx;
  const b = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
  return a + (b - a) * sy;
}

function fbm(u: number, v: number, period: number, seed: number): number {
  let sum = 0;
  let weight = 0;
  for (let o = 0; o < 4; o++) {
    const k = 0.5 ** o;
    sum += valueNoise(u, v, period << o, seed + o) * k;
    weight += k;
  }
  return sum / weight;
}

/** Tileable Worley noise: [gap between the two nearest feature points, the nearest one's random value]. */
function cells(u: number, v: number, period: number, seed: number): [number, number] {
  const x = u * period;
  const y = v * period;
  let first = 9;
  let second = 9;
  let id = 0;
  for (let j = Math.floor(y) - 1; j <= Math.floor(y) + 1; j++) {
    for (let i = Math.floor(x) - 1; i <= Math.floor(x) + 1; i++) {
      const wi = (i + period) % period;
      const wj = (j + period) % period;
      const d = Math.hypot(i + hash(wi, wj, seed) - x, j + hash(wi, wj, seed + 1) - y);
      if (d < first) {
        second = first;
        first = d;
        id = hash(wi, wj, seed + 2);
      } else if (d < second) second = d;
    }
  }
  return [Math.min(1, second - first), id];
}

export function noiseData(size = NOISE_SIZE): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const v = y / size;
      const [edge, id] = cells(u, v, 12, 71);
      const i = (y * size + x) * 4;
      // Value noise bunches around 0.5: stretch it so that the shader's thresholds have something to cut.
      const stretch = (n: number) => Math.round(Math.min(1, Math.max(0, (n - 0.5) * 1.8 + 0.5)) * 255);
      data[i] = stretch(fbm(u, v, 4, 11));
      data[i + 1] = stretch(fbm(u, v, 24, 37));
      data[i + 2] = Math.round(edge * 255);
      data[i + 3] = Math.round(id * 255);
    }
  }
  return data;
}

export function noiseTexture(): DataTexture {
  const tex = new DataTexture(noiseData(), NOISE_SIZE, NOISE_SIZE);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}
