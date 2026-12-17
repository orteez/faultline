/**
 * Symmetry math for live mirrored editing (pure; unit-tested).
 *
 * Coordinates are cell space: integer cells (x,y) with x → right, y → down, and continuous points
 * where cell (x,y) covers [x, x+1) × [y, y+1) (so a cell centre is x + 0.5).
 *
 * Image k = 0 is always the identity. Mirrors have 2 images, rot-90 has 4.
 * The mapping must agree with @faultline/map applySymmetry and the validator's symmetry check:
 *   mirror-x    : flip across the vertical centre line   (x, y) → (W-1-x, y)
 *   mirror-y    : flip across the horizontal centre line (x, y) → (x, H-1-y)
 *   mirror-diag : flip across the main diagonal          (x, y) → (y, x)            (square maps)
 *   rot-180     : point symmetry about the centre        (x, y) → (W-1-x, H-1-y)
 *   rot-90      : 4-fold rotation, clockwise steps       (x, y) → (W-1-y, x) → …    (square maps)
 */
import type { CellPos, MapObject, Symmetry } from "@faultline/map";

export interface Dims {
  width: number;
  height: number;
}

export const SYMMETRIES: readonly Symmetry[] = ["none", "mirror-x", "mirror-y", "mirror-diag", "rot-180", "rot-90"];

export const SYMMETRY_LABEL: Record<Symmetry, string> = {
  none: "None",
  "mirror-x": "Mirror X (left | right)",
  "mirror-y": "Mirror Y (top / bottom)",
  "mirror-diag": "Mirror diagonal",
  "rot-180": "Rotate 180°",
  "rot-90": "Rotate 90° (4-way)",
};

export function imageCount(sym: Symmetry): number {
  switch (sym) {
    case "none":
      return 1;
    case "rot-90":
      return 4;
    default:
      return 2;
  }
}

/** True when the symmetry needs a square map (diag / rot-90). */
export function needsSquare(sym: Symmetry): boolean {
  return sym === "mirror-diag" || sym === "rot-90";
}

/** Continuous-point image k of (x, y) in a W×H map. */
export function imagePoint(sym: Symmetry, k: number, x: number, y: number, d: Dims): { x: number; y: number } {
  if (k === 0) return { x, y };
  const W = d.width;
  const H = d.height;
  switch (sym) {
    case "none":
      return { x, y };
    case "mirror-x":
      return { x: W - x, y };
    case "mirror-y":
      return { x, y: H - y };
    case "mirror-diag":
      return { x: y, y: x };
    case "rot-180":
      return { x: W - x, y: H - y };
    case "rot-90": {
      let px = x;
      let py = y;
      for (let i = 0; i < (k & 3); i++) {
        const nx = W - py;
        const ny = px;
        px = nx;
        py = ny;
      }
      return { x: px, y: py };
    }
  }
}

/** Integer-cell image k of cell (x, y). */
export function imageCell(sym: Symmetry, k: number, p: CellPos, d: Dims): CellPos {
  const q = imagePoint(sym, k, p.x + 0.5, p.y + 0.5, d);
  return { x: Math.floor(q.x), y: Math.floor(q.y) };
}

/** All images of a continuous point (ghost cursors). Index 0 is the primary. */
export function ghostPoints(sym: Symmetry, x: number, y: number, d: Dims): { x: number; y: number }[] {
  const n = imageCount(sym);
  const out: { x: number; y: number }[] = [];
  for (let k = 0; k < n; k++) out.push(imagePoint(sym, k, x, y, d));
  return out;
}

/**
 * All distinct integer-cell images of a cell (brush centres). Images closer than `minSeparation`
 * cells to an earlier image are dropped so a stamp on the mirror line is applied once, not twice.
 */
export function imageCells(sym: Symmetry, p: CellPos, d: Dims, minSeparation = 1): CellPos[] {
  const n = imageCount(sym);
  const out: CellPos[] = [];
  for (let k = 0; k < n; k++) {
    const q = imageCell(sym, k, p, d);
    if (out.some((o) => Math.abs(o.x - q.x) < minSeparation && Math.abs(o.y - q.y) < minSeparation)) continue;
    out.push(q);
  }
  return out;
}

/** Like imageCells but keeps the image index (needed for slot remapping / rotations). */
export function indexedImageCells(sym: Symmetry, p: CellPos, d: Dims): { k: number; pos: CellPos }[] {
  const n = imageCount(sym);
  const out: { k: number; pos: CellPos }[] = [];
  for (let k = 0; k < n; k++) {
    const q = imageCell(sym, k, p, d);
    if (out.some((o) => o.pos.x === q.x && o.pos.y === q.y)) continue;
    out.push({ k, pos: q });
  }
  return out;
}

/**
 * Slot of image k (same rule as @faultline/map applySymmetry): image k of slot s is
 * (s + k·players/images) mod players, or -1 when k·players isn't divisible by the image count
 * (that image carries no hub, e.g. a 2-player map with rot-90 symmetry).
 */
export function remapSlot(slot: number, k: number, sym: Symmetry, players: number): number {
  const n = imageCount(sym);
  if (k === 0) return slot;
  if ((k * players) % n !== 0) return -1;
  return (slot + (k * players) / n) % players;
}

export function remapTeam(team: number, k: number, sym: Symmetry, players: number, teams: number): number {
  if (k === 0 || teams <= 1) return team;
  const n = imageCount(sym);
  let shift: number;
  if (players % n !== 0) shift = (k * players) / n;
  else if (teams % n === 0) shift = (k * teams) / n;
  else shift = k;
  return Math.floor(team + shift) % teams;
}

function remapRotation(r: 0 | 1 | 2 | 3, k: number, sym: Symmetry): 0 | 1 | 2 | 3 {
  if (k === 0) return r;
  let out: number;
  switch (sym) {
    case "rot-90":
      out = r + k;
      break;
    case "rot-180":
      out = r + 2;
      break;
    case "mirror-x":
      out = 4 - r;
      break;
    case "mirror-y":
      out = 6 - r;
      break;
    case "mirror-diag":
      out = 5 - r;
      break;
    default:
      out = r;
  }
  return (out & 3) as 0 | 1 | 2 | 3;
}

/** Mirror image k of an object (new id supplied by the caller); null if that image carries no copy. */
export function mirrorObject(
  o: MapObject,
  k: number,
  sym: Symmetry,
  d: Dims,
  players: number,
  teams: number,
  id: string,
): MapObject | null {
  const pos = imageCell(sym, k, o.pos, d);
  switch (o.kind) {
    case "startHub": {
      const slot = remapSlot(o.slot, k, sym, players);
      if (slot < 0) return null;
      return {
        ...o,
        id,
        pos,
        slot,
        team: remapTeam(o.team, k, sym, players, teams),
      };
    }
    case "prop":
      return o.rotation === undefined
        ? { ...o, id, pos }
        : { ...o, id, pos, rotation: remapRotation(o.rotation, k, sym) };
    case "disasterZone":
      return { ...o, id, pos, disasters: [...o.disasters] };
    default:
      return { ...o, id, pos };
  }
}

/**
 * Objects that are the symmetric partners of `o` (same kind, sitting on an image of o.pos, ±tolerance cells).
 * Used for moving / deleting a mirrored set together without storing links in the file.
 */
export function findPartners(
  o: MapObject,
  objects: readonly MapObject[],
  sym: Symmetry,
  d: Dims,
  tolerance = 1,
): MapObject[] {
  const out: MapObject[] = [];
  const n = imageCount(sym);
  for (let k = 1; k < n; k++) {
    const q = imageCell(sym, k, o.pos, d);
    let best: MapObject | undefined;
    let bestD = Number.POSITIVE_INFINITY;
    for (const c of objects) {
      if (c === o || c.id === o.id || c.kind !== o.kind || out.includes(c)) continue;
      const dd = Math.max(Math.abs(c.pos.x - q.x), Math.abs(c.pos.y - q.y));
      if (dd <= tolerance && dd < bestD) {
        best = c;
        bestD = dd;
      }
    }
    if (best) out.push(best);
  }
  return out;
}
