/**
 * Ray → heightfield picking by grid traversal (Amanatides–Woo DDA over cells). Independent of the
 * terrain meshes, so it keeps working while the renderer remeshes chunks, and costs O(cells crossed).
 *
 * The terrain is a set of flat-topped cell columns (top = topAt(cx, cy) metres). The first column the
 * ray enters below its top is the hit: either through its top face or through a cliff wall (a wall
 * belongs to the higher cell, matching the terraform brush's "the cell you clicked on" semantics).
 */

export interface GroundHit {
  x: number;
  y: number;
  z: number;
  cx: number;
  cy: number;
}

export interface HeightGrid {
  /** Cells. */
  width: number;
  height: number;
  /** Metres per cell. */
  cellSize: number;
  /** Highest possible top (metres): rays start being tested once below it. */
  maxTop: number;
  topAt(cx: number, cy: number): number;
}

export function pickGround(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  g: HeightGrid,
): GroundHit | null {
  const W = g.width * g.cellSize;
  const H = g.height * g.cellSize;
  // Clip to the map's x/z slab.
  let t0 = 0;
  let t1 = Number.POSITIVE_INFINITY;
  for (const [o, d, max] of [
    [ox, dx, W],
    [oz, dz, H],
  ] as const) {
    if (Math.abs(d) < 1e-12) {
      if (o < 0 || o >= max) return null;
      continue;
    }
    let a = (0 - o) / d;
    let b = (max - o) / d;
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
  }
  // Skip the part of the ray above the tallest column.
  if (oy > g.maxTop) {
    if (dy >= 0) return null;
    t0 = Math.max(t0, (g.maxTop - oy) / dy);
  }
  if (dy < 0) t1 = Math.min(t1, (0 - oy) / dy + 1e-6);
  if (!(t0 <= t1)) return null;

  const cs = g.cellSize;
  const eps = 1e-7;
  let cx = Math.min(g.width - 1, Math.max(0, Math.floor((ox + dx * (t0 + eps)) / cs)));
  let cy = Math.min(g.height - 1, Math.max(0, Math.floor((oz + dz * (t0 + eps)) / cs)));
  const stepX = dx > 0 ? 1 : -1;
  const stepY = dz > 0 ? 1 : -1;
  const tDeltaX = Math.abs(dx) < 1e-12 ? Number.POSITIVE_INFINITY : cs / Math.abs(dx);
  const tDeltaY = Math.abs(dz) < 1e-12 ? Number.POSITIVE_INFINITY : cs / Math.abs(dz);
  let tMaxX = Math.abs(dx) < 1e-12 ? Number.POSITIVE_INFINITY : ((dx > 0 ? (cx + 1) * cs : cx * cs) - ox) / dx;
  let tMaxY = Math.abs(dz) < 1e-12 ? Number.POSITIVE_INFINITY : ((dz > 0 ? (cy + 1) * cs : cy * cs) - oz) / dz;
  let t = t0;
  const maxSteps = g.width + g.height + 2;
  for (let s = 0; s < maxSteps && t <= t1; s++) {
    const tExit = Math.min(tMaxX, tMaxY, t1);
    const top = g.topAt(cx, cy);
    const yIn = oy + dy * t;
    const yOut = oy + dy * tExit;
    if (yIn <= top) return { x: ox + dx * t, y: yIn, z: oz + dz * t, cx, cy };
    if (yOut <= top) {
      const th = (top - oy) / dy;
      return { x: ox + dx * th, y: top, z: oz + dz * th, cx, cy };
    }
    if (tMaxX < tMaxY) {
      cx += stepX;
      t = tMaxX;
      tMaxX += tDeltaX;
    } else {
      cy += stepY;
      t = tMaxY;
      tMaxY += tDeltaY;
    }
    if (cx < 0 || cy < 0 || cx >= g.width || cy >= g.height) return null;
  }
  return null;
}
