/**
 * Integer grid helpers shared by the validator, fairness report, brushes and generator.
 * Everything here is integer-only and iterates in row-major order, so results are
 * deterministic and identical on every engine.
 */
import { CellFlag, type CellPos, type FaultlineMap, TerrainType } from "./types.ts";

export function idx(m: { width: number }, x: number, y: number): number {
  return y * m.width + x;
}

export function inBounds(m: { width: number; height: number }, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < m.width && y < m.height;
}

export function posOf(m: { width: number }, cell: number): CellPos {
  const y = (cell / m.width) | 0;
  return { x: cell - y * m.width, y };
}

export function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : Math.min(v, hi);
}

/** Squared Euclidean distance between two cell positions. */
export function dist2(a: CellPos, b: CellPos): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return dx * dx + dy * dy;
}

/** Cells within Euclidean radius r (dx²+dy² ≤ r²) of (cx, cy), clipped, row-major (ascending). */
export function discCells(m: { width: number; height: number }, cx: number, cy: number, r: number): number[] {
  const out: number[] = [];
  if (r < 0) return out;
  const r2 = r * r;
  const y0 = Math.max(0, cy - r);
  const y1 = Math.min(m.height - 1, cy + r);
  const x0 = Math.max(0, cx - r);
  const x1 = Math.min(m.width - 1, cx + r);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) out.push(y * m.width + x);
    }
  }
  return out;
}

/** Same rule as @faultline/sim `isBlockingTerrain`: ground units cannot stand on crystal. */
export function isBlocking(t: number): boolean {
  return t === TerrainType.Crystal;
}

/**
 * PASSABILITY RULE — identical to @faultline/sim `edgePassable` (heightfield.ts):
 * an edge between orthogonal neighbours is passable iff neither cell is blocking and
 * |Δh| ≤ 1, or |Δh| = 2 and at least one of the two cells has the Ramp flag.
 */
export function edgePassable(m: FaultlineMap, a: number, b: number): boolean {
  if (isBlocking(m.terrain[a]) || isBlocking(m.terrain[b])) return false;
  const d = m.heights[a] - m.heights[b];
  const ad = d < 0 ? -d : d;
  if (ad <= 1) return true;
  if (ad === 2) return ((m.flags[a] | m.flags[b]) & CellFlag.Ramp) !== 0;
  return false;
}

/**
 * 4-neighbour BFS over passable edges. Returns an Int32Array of path lengths (in cells)
 * from the nearest source, -1 = unreachable. `allow` optionally restricts visitable cells.
 */
export function bfsDistances(
  m: FaultlineMap,
  sources: readonly number[],
  allow?: (cell: number) => boolean,
): Int32Array {
  const W = m.width;
  const H = m.height;
  const n = W * H;
  const dist = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (const s of sources) {
    if (s < 0 || s >= n || dist[s] !== -1) continue;
    if (isBlocking(m.terrain[s])) continue;
    if (allow && !allow(s)) continue;
    dist[s] = 0;
    queue[tail++] = s;
  }
  while (head < tail) {
    const c = queue[head++];
    const y = (c / W) | 0;
    const x = c - y * W;
    const d = dist[c] + 1;
    // Fixed neighbour order: up, left, right, down.
    for (let k = 0; k < 4; k++) {
      let nb: number;
      if (k === 0) {
        if (y === 0) continue;
        nb = c - W;
      } else if (k === 1) {
        if (x === 0) continue;
        nb = c - 1;
      } else if (k === 2) {
        if (x === W - 1) continue;
        nb = c + 1;
      } else {
        if (y === H - 1) continue;
        nb = c + W;
      }
      if (dist[nb] !== -1) continue;
      if (allow && !allow(nb)) continue;
      if (!edgePassable(m, c, nb)) continue;
      dist[nb] = d;
      queue[tail++] = nb;
    }
  }
  return dist;
}

/** Integer Bresenham line from a to b (inclusive), in drawing order. */
export function lineCells(a: CellPos, b: CellPos): CellPos[] {
  const out: CellPos[] = [];
  let x = a.x;
  let y = a.y;
  const dx = Math.abs(b.x - a.x);
  const dy = -Math.abs(b.y - a.y);
  const sx = a.x < b.x ? 1 : -1;
  const sy = a.y < b.y ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    out.push({ x, y });
    if (x === b.x && y === b.y) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
  return out;
}

/** FNV-1a 32-bit over bytes (same constants as @faultline/sim hash.ts). */
export function fnv1a(bytes: Uint8Array, seed = 0x811c9dc5): number {
  let h = seed | 0;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
