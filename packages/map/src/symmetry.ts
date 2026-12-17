/**
 * Map symmetry: point transforms, the source ("fundamental") domain of each mode, and
 * applySymmetry, which copies cells and objects from the source domain onto their images.
 *
 * Transforms (W×H map, integer cells):
 *   mirror-x     (x, y) → (W-1-x, y)          order 2   left half is the source
 *   mirror-y     (x, y) → (x, H-1-y)          order 2   top half is the source
 *   mirror-diag  (x, y) → (y, x)              order 2   cells with x ≤ y (square maps only)
 *   rot-180      (x, y) → (W-1-x, H-1-y)      order 2   top half is the source
 *   rot-90       (x, y) → (W-1-y, x) (cw)     order 4   top-left quadrant (square maps only)
 *   none         identity                     order 1
 *
 * Objects whose images all lie within 1 cell (Chebyshev) of themselves are "self-symmetric"
 * (e.g. the centre control point on an even-sized map) and are kept once, not duplicated.
 *
 * Start hubs are remapped: image j of a hub in slot s gets slot (s + j·players/order) mod
 * players, and its team is shifted so that images belong to the opposing side(s). The
 * source domain is therefore expected to hold slots 0 .. players/order − 1.
 */
import { cloneObject } from "./create.ts";
import type { CellPos, FaultlineMap, MapObject, Symmetry } from "./types.ts";

export interface SymmetryRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Number of images in the symmetry group (including the identity). */
export function symmetryOrder(s: Symmetry): 1 | 2 | 4 {
  return s === "none" ? 1 : s === "rot-90" ? 4 : 2;
}

export function symmetryRequiresSquare(s: Symmetry): boolean {
  return s === "mirror-diag" || s === "rot-90";
}

/** The j-th image (0 ≤ j < order) of a cell position. j = 0 is the identity. */
export function transformPos(m: { width: number; height: number }, s: Symmetry, p: CellPos, j: number): CellPos {
  const W = m.width;
  const H = m.height;
  if (j === 0) return { x: p.x, y: p.y };
  switch (s) {
    case "none":
      return { x: p.x, y: p.y };
    case "mirror-x":
      return { x: W - 1 - p.x, y: p.y };
    case "mirror-y":
      return { x: p.x, y: H - 1 - p.y };
    case "mirror-diag":
      return { x: p.y, y: p.x };
    case "rot-180":
      return { x: W - 1 - p.x, y: H - 1 - p.y };
    case "rot-90": {
      let x = p.x;
      let y = p.y;
      for (let k = 0; k < (j & 3); k++) {
        const nx = W - 1 - y;
        y = x;
        x = nx;
      }
      return { x, y };
    }
  }
}

/** True if (x, y) belongs to the default source domain of `s`. */
export function inSourceDomain(m: { width: number; height: number }, s: Symmetry, x: number, y: number): boolean {
  switch (s) {
    case "none":
      return true;
    case "mirror-x":
      return x * 2 < m.width;
    case "mirror-y":
    case "rot-180":
      return y * 2 < m.height;
    case "mirror-diag":
      return x <= y;
    case "rot-90":
      return x * 2 < m.width && y * 2 < m.height;
  }
}

function near(a: CellPos, b: CellPos): boolean {
  return Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1;
}

/** True if every image of p lies within 1 cell of p (object is its own counterpart). */
export function isSelfSymmetric(m: { width: number; height: number }, s: Symmetry, p: CellPos): boolean {
  const k = symmetryOrder(s);
  for (let j = 1; j < k; j++) if (!near(transformPos(m, s, p, j), p)) return false;
  return true;
}

function inRect(r: SymmetryRegion, p: CellPos): boolean {
  return p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;
}

/** Shift applied to a hub's slot for image j, or -1 if that image carries no hub. */
function slotShift(players: number, k: number, j: number): number {
  return (j * players) % k === 0 ? (j * players) / k : -1;
}

function teamShift(players: number, teams: number, k: number, j: number): number {
  if (players % k !== 0) return (j * players) / k;
  if (teams % k === 0) return (j * teams) / k;
  return j;
}

/** Rotation (quarter turns) of a prop after image j. Mirrors reflect the facing. */
function mapRotation(s: Symmetry, r: number, j: number): 0 | 1 | 2 | 3 {
  let out: number;
  switch (s) {
    case "mirror-x":
      out = 4 - r;
      break;
    case "mirror-y":
      out = 6 - r;
      break;
    case "mirror-diag":
      out = 5 - r;
      break;
    case "rot-180":
      out = r + 2;
      break;
    case "rot-90":
      out = r + j;
      break;
    default:
      out = r;
  }
  return (out & 3) as 0 | 1 | 2 | 3;
}

/** The j-th symmetric image of an object (new id, position, slot/team, rotation); null if none. */
export function imageObject(m: FaultlineMap, o: MapObject, j: number): MapObject | null {
  const s = m.meta.symmetry;
  const k = symmetryOrder(s);
  const c = cloneObject(o);
  c.id = `${o.id}~${j}`;
  c.pos = transformPos(m, s, o.pos, j);
  if (c.kind === "startHub" && o.kind === "startHub") {
    const players = m.meta.players;
    const shift = slotShift(players, k, j);
    if (shift < 0) return null;
    const teams = Math.max(1, m.meta.teams);
    c.slot = (o.slot + shift) % players;
    c.team = (o.team + teamShift(players, teams, k, j)) % teams;
  }
  if (c.kind === "prop" && o.kind === "prop" && o.rotation !== undefined) {
    c.rotation = mapRotation(s, o.rotation, j);
  }
  return c;
}

/**
 * Makes the map symmetric per `m.meta.symmetry`, in place.
 *
 * Without `sourceRegion`, the default source domain (see module doc) is copied over the rest
 * of the map and every object outside it is replaced by images of the source objects.
 * With `sourceRegion` (an editor selection), only cells/objects inside the rectangle are
 * copied to their images; objects lying in the images of the rectangle are replaced.
 * Image objects get ids `${sourceId}~${j}`, so re-applying is idempotent and ids stay stable.
 */
export function applySymmetry(m: FaultlineMap, sourceRegion?: SymmetryRegion): void {
  const s = m.meta.symmetry;
  const k = symmetryOrder(s);
  if (k === 1) return;
  if (symmetryRequiresSquare(s) && m.width !== m.height) {
    throw new RangeError(`symmetry ${s} requires a square map (got ${m.width}x${m.height})`);
  }
  const W = m.width;
  const inSrc = (p: CellPos): boolean =>
    sourceRegion ? inRect(sourceRegion, p) : inSourceDomain(m, s, p.x, p.y) || isSelfSymmetric(m, s, p);

  // Cells.
  const x0 = sourceRegion ? Math.max(0, sourceRegion.x) : 0;
  const y0 = sourceRegion ? Math.max(0, sourceRegion.y) : 0;
  const x1 = sourceRegion ? Math.min(W, sourceRegion.x + sourceRegion.width) : W;
  const y1 = sourceRegion ? Math.min(m.height, sourceRegion.y + sourceRegion.height) : m.height;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!sourceRegion && !inSourceDomain(m, s, x, y)) continue;
      const src = y * W + x;
      for (let j = 1; j < k; j++) {
        const t = transformPos(m, s, { x, y }, j);
        if (!sourceRegion && inSourceDomain(m, s, t.x, t.y)) continue; // diagonal fixed points
        const dst = t.y * W + t.x;
        m.heights[dst] = m.heights[src];
        m.terrain[dst] = m.terrain[src];
        m.flags[dst] = m.flags[src];
      }
    }
  }

  // Objects.
  const sources = m.objects.filter((o) => inSrc(o.pos));
  const inTarget = (p: CellPos): boolean => {
    if (inSrc(p)) return false;
    if (!sourceRegion) return true;
    for (let j = 1; j < k; j++) if (inRect(sourceRegion, transformPos(m, s, p, j))) return true;
    return false;
  };
  const images: MapObject[] = [];
  for (const o of sources) {
    if (isSelfSymmetric(m, s, o.pos)) continue;
    for (let j = 1; j < k; j++) {
      const img = imageObject(m, o, j);
      if (img) images.push(img);
    }
  }
  const imageIds = new Set(images.map((o) => o.id));
  const kept = m.objects.filter((o) => !inTarget(o.pos) && !imageIds.has(o.id));
  m.objects = [...kept, ...images];
}

/** Number of cells whose (height, terrain, saved flags) differ from their symmetric images. */
export function symmetryCellMismatches(m: FaultlineMap): { count: number; first?: CellPos } {
  const s = m.meta.symmetry;
  const k = symmetryOrder(s);
  let count = 0;
  let first: CellPos | undefined;
  if (k === 1) return { count };
  if (symmetryRequiresSquare(s) && m.width !== m.height) return { count };
  const W = m.width;
  for (let y = 0; y < m.height; y++) {
    for (let x = 0; x < W; x++) {
      if (!inSourceDomain(m, s, x, y)) continue;
      const a = y * W + x;
      for (let j = 1; j < k; j++) {
        const t = transformPos(m, s, { x, y }, j);
        const b = t.y * W + t.x;
        if (
          m.heights[a] !== m.heights[b] ||
          m.terrain[a] !== m.terrain[b] ||
          (m.flags[a] & 0xfb) !== (m.flags[b] & 0xfb)
        ) {
          count++;
          if (!first) first = { x, y };
        }
      }
    }
  }
  return first ? { count, first } : { count };
}
