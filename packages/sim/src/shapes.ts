/**
 * Effect shapes → cell lists (row-major, deterministic). Integer-only.
 * Distances in content are metres; a cell is 2 m.
 */

import type { Shape } from "@faultline/content";
import { isqrt } from "@faultline/fixed";
import type { GridDims } from "./heightfield.ts";
import { cellsInDisc, cellsInSquare } from "./heightfield.ts";

const cellsOf = (m: number) => Math.max(0, Math.ceil(m / 2));

/**
 * Cells covered by `shape` placed at (cx, cy); lines run from (cx, cy) toward (cx2, cy2)
 * (a zero-length aim points +x).
 */
export function shapeCells(g: GridDims, shape: Shape, cx: number, cy: number, cx2: number, cy2: number): number[] {
  switch (shape.kind) {
    case "circle":
      return cellsInDisc(g, cx, cy, cellsOf(shape.radiusM));
    case "square":
      return cellsInSquare(g, cx, cy, cellsOf(shape.halfSizeM));
    case "global": {
      const out: number[] = [];
      for (let c = 0; c < g.width * g.height; c++) out.push(c);
      return out;
    }
    case "line":
      return lineCells(g, cx, cy, cx2, cy2, cellsOf(shape.lengthM), Math.max(1, cellsOf(shape.widthM / 2)));
  }
}

/**
 * Cells whose centre is within `half` cells of the segment of `len` cells from (x0,y0) toward
 * (x1,y1). Vectors carry 4 fractional bits; every product stays below 2^53 (len ≤ 256).
 */
export function lineCells(
  g: GridDims,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  len: number,
  half: number,
): number[] {
  let dx = x1 - x0;
  const dy = y1 - y0;
  if (dx === 0 && dy === 0) dx = 1;
  const L = Math.min(256, len);
  // |aim| in 1/16 cells; end offset (ex, ey) in 1/16 cells. isqrt floors; precision is ample.
  const n = Math.max(1, isqrt((dx * dx + dy * dy) * 256));
  const ex = Math.trunc((dx * L * 256) / n);
  const ey = Math.trunc((dy * L * 256) / n);
  const L2 = ex * ex + ey * ey;
  if (L2 === 0) return cellsInDisc(g, x0, y0, half);
  const exc = ex >> 4;
  const eyc = ey >> 4;
  const xa = Math.max(0, Math.min(x0, x0 + exc) - half);
  const xb = Math.min(g.width - 1, Math.max(x0, x0 + exc) + half);
  const ya = Math.max(0, Math.min(y0, y0 + eyc) - half);
  const yb = Math.min(g.height - 1, Math.max(y0, y0 + eyc) + half);
  const h2 = half * 16 * (half * 16);
  const out: number[] = [];
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      const px = (x - x0) * 16;
      const py = (y - y0) * 16;
      const t = px * ex + py * ey;
      if (t < 0 || t > L2) continue;
      const cross = px * ey - py * ex;
      if (cross * cross > h2 * L2) continue;
      out.push(y * g.width + x);
    }
  }
  return out;
}
