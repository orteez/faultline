/**
 * Pure (three-free) chunk mesh builder: blocky heightfield with flat cell tops and
 * vertical cliff walls coloured in per-level strata. Returns plain typed arrays so
 * it can be unit-tested and, later, moved into a mesh-building worker.
 */

export const CELL_SIZE = 2; // metres, matches sim CELL_M
export const LEVEL_HEIGHT = 1.25; // metres of rendered height per level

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
}

type RGB = readonly [number, number, number];
const hex = (h: number): RGB => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255];

/** Height bands for grass tops: low valleys → sunlit greens → ochre highlands. */
const GRASS_BANDS: RGB[] = [0x4f9a55, 0x5fae5a, 0x74bf5c, 0x8fcb5e, 0xb5c862, 0xd3b765, 0xdca36a, 0xe9c79a].map(hex);
/** Cliff strata (per level), warm earth / coral rock. */
const STRATA: RGB[] = [0x6b4a3a, 0x8a5a43, 0xa86a4c, 0xc27b55, 0xd08f63, 0xb8735a, 0xe0a174, 0xeab98f].map(hex);
const TERRAIN_TINT: Record<number, RGB> = {
  1: hex(0x2f7d4a), // forest
  2: hex(0x38d6f0), // water (bright cyan)
  3: hex(0x7a5a3c), // mud
  4: hex(0x9a8f80), // bedrock
  5: hex(0xff7fb0), // crystal
};
const BEDROCK_LANE = hex(0xc9b48a);
const FRESH_EARTH = hex(0x5a3a28);

function topColor(view: TerrainView, cell: number): RGB {
  const h = view.heights[cell];
  const t = view.terrain[cell];
  let c: RGB = TERRAIN_TINT[t] ?? GRASS_BANDS[h];
  if (t === 0 && view.flags[cell] & 1) c = mix(c, BEDROCK_LANE, 0.55);
  if (h !== view.baseHeights[cell]) c = mix(c, FRESH_EARTH, 0.45);
  return c;
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function buildChunkGeometry(view: TerrainView, chunkX: number, chunkY: number, chunk = 16): ChunkGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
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
    n: RGB,
    c: RGB,
  ) => {
    const base = pos.length / 3;
    pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
    for (let i = 0; i < 4; i++) {
      nrm.push(n[0], n[1], n[2]);
      col.push(c[0], c[1], c[2]);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  const { width, height, heights } = view;
  const x0 = chunkX * chunk;
  const y0 = chunkY * chunk;
  for (let y = y0; y < y0 + chunk; y++) {
    for (let x = x0; x < x0 + chunk; x++) {
      const cell = y * width + x;
      const h = heights[cell];
      const top = h * LEVEL_HEIGHT;
      const wx = x * CELL_SIZE;
      const wz = y * CELL_SIZE;
      const W = CELL_SIZE;
      // Top face (counter-clockwise seen from +Y).
      quad(wx, top, wz, wx, top, wz + W, wx + W, top, wz + W, wx + W, top, wz, [0, 1, 0], topColor(view, cell));

      // Walls toward lower neighbours, one quad per level so strata show.
      const nb = (nx: number, ny: number) =>
        nx < 0 || ny < 0 || nx >= width || ny >= height ? -1 : heights[ny * width + nx];
      const sides: [number, number, RGB][] = [
        [-1, 0, [-1, 0, 0]],
        [1, 0, [1, 0, 0]],
        [0, -1, [0, 0, -1]],
        [0, 1, [0, 0, 1]],
      ];
      for (const [sx, sy, n] of sides) {
        const nh = nb(x + sx, y + sy);
        if (nh >= h) continue;
        for (let lv = Math.max(nh, -1) + 1; lv <= h; lv++) {
          const yb = (lv - 1) * LEVEL_HEIGHT;
          const yt = lv * LEVEL_HEIGHT;
          const c = STRATA[Math.max(0, lv - 1)];
          if (sx === -1) quad(wx, yb, wz, wx, yb, wz + W, wx, yt, wz + W, wx, yt, wz, n, c);
          else if (sx === 1) quad(wx + W, yb, wz + W, wx + W, yb, wz, wx + W, yt, wz, wx + W, yt, wz + W, n, c);
          else if (sy === -1) quad(wx + W, yb, wz, wx, yb, wz, wx, yt, wz, wx + W, yt, wz, n, c);
          else quad(wx, yb, wz + W, wx + W, yb, wz + W, wx + W, yt, wz + W, wx, yt, wz + W, n, c);
        }
      }
    }
  }
  return {
    positions: Float32Array.from(pos),
    normals: Float32Array.from(nrm),
    colors: Float32Array.from(col),
    indices: Uint32Array.from(idx),
  };
}
