/**
 * Editor brushes. Pure integer operations on a map, in place; each returns the ascending list
 * of cell indices whose data actually changed (feed it to chunk-mesh rebuilds and undo).
 * The footprint is a disc: cells with dx² + dy² ≤ radius².
 *
 * `respectBedrock` (default false): skip cells flagged Bedrock, mirroring the in-game rule.
 */
import { clampInt, discCells, idx, inBounds } from "./grid.ts";
import { CellFlag, type CellPos, type FaultlineMap, MAP_MAX_HEIGHT, type TerrainType } from "./types.ts";

export interface BrushOptions {
  respectBedrock?: boolean;
}

function locked(m: FaultlineMap, c: number, opts: BrushOptions | undefined): boolean {
  return !!opts?.respectBedrock && (m.flags[c] & CellFlag.Bedrock) !== 0;
}

function setHeights(
  m: FaultlineMap,
  cells: readonly number[],
  f: (c: number) => number,
  opts?: BrushOptions,
): number[] {
  const changed: number[] = [];
  for (const c of cells) {
    if (locked(m, c, opts)) continue;
    const h = clampInt(f(c), 0, MAP_MAX_HEIGHT);
    if (h !== m.heights[c]) {
      m.heights[c] = h;
      changed.push(c);
    }
  }
  return changed;
}

/** Raise every cell in the disc by `amount` levels (default 1), clamped to 0..7. */
export function brushRaise(
  m: FaultlineMap,
  center: CellPos,
  radius: number,
  opts: BrushOptions & { amount?: number } = {},
): number[] {
  const a = opts.amount ?? 1;
  return setHeights(m, discCells(m, center.x, center.y, radius), (c) => m.heights[c] + a, opts);
}

/** Lower every cell in the disc by `amount` levels (default 1), clamped to 0..7. */
export function brushLower(
  m: FaultlineMap,
  center: CellPos,
  radius: number,
  opts: BrushOptions & { amount?: number } = {},
): number[] {
  const a = opts.amount ?? 1;
  return setHeights(m, discCells(m, center.x, center.y, radius), (c) => m.heights[c] - a, opts);
}

/** Set the disc to `height` (default: the height under the centre). */
export function brushFlatten(
  m: FaultlineMap,
  center: CellPos,
  radius: number,
  opts: BrushOptions & { height?: number } = {},
): number[] {
  if (!inBounds(m, center.x, center.y) && opts.height === undefined) return [];
  const h = opts.height ?? m.heights[idx(m, center.x, center.y)];
  return setHeights(m, discCells(m, center.x, center.y, radius), () => h, opts);
}

/**
 * Replace each cell with the rounded mean of its 3×3 neighbourhood (clipped at map edges),
 * computed from a snapshot so the result does not depend on iteration order.
 * `iterations` (default 1) repeats the pass.
 */
export function brushSmooth(
  m: FaultlineMap,
  center: CellPos,
  radius: number,
  opts: BrushOptions & { iterations?: number } = {},
): number[] {
  const cells = discCells(m, center.x, center.y, radius);
  const changedSet = new Set<number>();
  const W = m.width;
  for (let it = 0; it < (opts.iterations ?? 1); it++) {
    const snap = m.heights.slice();
    for (const c of setHeights(
      m,
      cells,
      (c) => {
        const y = (c / W) | 0;
        const x = c - y * W;
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!inBounds(m, x + dx, y + dy)) continue;
            sum += snap[(y + dy) * W + x + dx];
            n++;
          }
        }
        return ((sum * 2 + n) / (2 * n)) | 0; // round half up
      },
      opts,
    )) {
      changedSet.add(c);
    }
  }
  return [...changedSet].sort((a, b) => a - b);
}

/**
 * Build a ramp from `from` to `to`, `radius` cells either side of the segment (default 1).
 * Heights interpolate linearly from the height at `from` to the height at `to` (or the given
 * `fromHeight`/`toHeight`), and every ramp cell gets the Ramp flag, so steps of up to 2 levels
 * along the ramp stay passable.
 */
export function brushRamp(
  m: FaultlineMap,
  from: CellPos,
  to: CellPos,
  radius = 1,
  opts: BrushOptions & { fromHeight?: number; toHeight?: number } = {},
): number[] {
  const hA = opts.fromHeight ?? (inBounds(m, from.x, from.y) ? m.heights[idx(m, from.x, from.y)] : 0);
  const hB = opts.toHeight ?? (inBounds(m, to.x, to.y) ? m.heights[idx(m, to.x, to.y)] : 0);
  const vx = to.x - from.x;
  const vy = to.y - from.y;
  const len2 = vx * vx + vy * vy;
  const r2 = radius * radius;
  const x0 = Math.max(0, Math.min(from.x, to.x) - radius);
  const x1 = Math.min(m.width - 1, Math.max(from.x, to.x) + radius);
  const y0 = Math.max(0, Math.min(from.y, to.y) - radius);
  const y1 = Math.min(m.height - 1, Math.max(from.y, to.y) + radius);
  const changed: number[] = [];
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const px = x - from.x;
      const py = y - from.y;
      const raw = len2 === 0 ? 0 : px * vx + py * vy;
      const tNum = raw < 0 ? 0 : Math.min(raw, len2);
      let inside: boolean;
      if (raw <= 0) inside = px * px + py * py <= r2;
      else if (raw >= len2) inside = (x - to.x) * (x - to.x) + (y - to.y) * (y - to.y) <= r2;
      else {
        const cross = px * vy - py * vx;
        inside = cross * cross <= r2 * len2;
      }
      if (!inside) continue;
      const c = y * m.width + x;
      if (locked(m, c, opts)) continue;
      const dh = hB - hA;
      const h = len2 === 0 ? hA : hA + Math.floor((2 * dh * tNum + len2) / (2 * len2));
      const nh = clampInt(h, 0, MAP_MAX_HEIGHT);
      const nf = m.flags[c] | CellFlag.Ramp;
      if (nh !== m.heights[c] || nf !== m.flags[c]) {
        m.heights[c] = nh;
        m.flags[c] = nf;
        changed.push(c);
      }
    }
  }
  return changed;
}

/** Paint a terrain type over the disc. */
export function brushPaintTerrain(
  m: FaultlineMap,
  center: CellPos,
  radius: number,
  opts: BrushOptions & { terrain: TerrainType },
): number[] {
  const changed: number[] = [];
  for (const c of discCells(m, center.x, center.y, radius)) {
    if (locked(m, c, opts)) continue;
    if (m.terrain[c] !== opts.terrain) {
      m.terrain[c] = opts.terrain;
      changed.push(c);
    }
  }
  return changed;
}

/** Set (default) or clear a CellFlag bit over the disc. Bedrock flags ignore respectBedrock. */
export function brushFlag(
  m: FaultlineMap,
  center: CellPos,
  radius: number,
  opts: { flag: number; set?: boolean },
): number[] {
  const set = opts.set ?? true;
  const changed: number[] = [];
  for (const c of discCells(m, center.x, center.y, radius)) {
    const nf = set ? m.flags[c] | opts.flag : m.flags[c] & ~opts.flag;
    if (nf !== m.flags[c]) {
      m.flags[c] = nf;
      changed.push(c);
    }
  }
  return changed;
}
