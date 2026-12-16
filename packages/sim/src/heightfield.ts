/**
 * Heightfield helpers. Cells are indexed row-major: idx = y * width + x.
 * Chunks are CHUNK x CHUNK cells, also row-major: chunk = cy * chunksX + cx.
 */
import { CHUNK_SHIFT, MAX_HEIGHT } from "./constants.ts";
import { CellFlag, isBlockingTerrain } from "./terrain.ts";

export interface GridDims {
  readonly width: number;
  readonly height: number;
  readonly chunksX: number;
  readonly chunksY: number;
}

export function cellIndex(g: GridDims, x: number, y: number): number {
  return y * g.width + x;
}

export function inBounds(g: GridDims, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < g.width && y < g.height;
}

export function chunkOfXY(g: GridDims, x: number, y: number): number {
  return (y >> CHUNK_SHIFT) * g.chunksX + (x >> CHUNK_SHIFT);
}

export function chunkOfCell(g: GridDims, cell: number): number {
  const y = (cell / g.width) | 0;
  const x = cell - y * g.width;
  return chunkOfXY(g, x, y);
}

/**
 * Cells of a (2r+1)x(2r+1) square around (cx, cy), clipped to the map,
 * in deterministic row-major order.
 */
export function cellsInSquare(g: GridDims, cx: number, cy: number, r: number): number[] {
  const out: number[] = [];
  const x0 = Math.max(0, cx - r);
  const x1 = Math.min(g.width - 1, cx + r);
  const y0 = Math.max(0, cy - r);
  const y1 = Math.min(g.height - 1, cy + r);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push(y * g.width + x);
  return out;
}

/** Cells within Euclidean radius r (integer test dx²+dy² ≤ r²), row-major. */
export function cellsInDisc(g: GridDims, cx: number, cy: number, r: number): number[] {
  const out: number[] = [];
  const r2 = r * r;
  for (let y = Math.max(0, cy - r); y <= Math.min(g.height - 1, cy + r); y++) {
    for (let x = Math.max(0, cx - r); x <= Math.min(g.width - 1, cx + r); x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) out.push(y * g.width + x);
    }
  }
  return out;
}

export function clampHeight(h: number): number {
  return h < 0 ? 0 : Math.min(h, MAX_HEIGHT);
}

/**
 * PASSABILITY RULE (ground units, 4-neighbour moves) — part of the sim contract:
 *
 *   An edge between orthogonal neighbours a and b is passable iff
 *     1. neither cell has blocking terrain (crystal), and
 *     2. |height[a] - height[b]| <= 1, OR
 *        |height[a] - height[b]| == 2 and at least one of them has the Ramp flag.
 *
 *   A height difference of 2+ without a ramp is a cliff. Water, mud and forest are
 *   passable (they only change speed / sight). Aircraft ignore all of this.
 */
export function edgePassable(
  heights: Uint8Array,
  terrain: Uint8Array,
  flags: Uint8Array,
  a: number,
  b: number,
): boolean {
  if (isBlockingTerrain(terrain[a]) || isBlockingTerrain(terrain[b])) return false;
  const d = heights[a] - heights[b];
  const ad = d < 0 ? -d : d;
  if (ad <= 1) return true;
  if (ad === 2) return ((flags[a] | flags[b]) & CellFlag.Ramp) !== 0;
  return false;
}
