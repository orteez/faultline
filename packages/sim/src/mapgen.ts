/**
 * Deterministic procedural prototype map ("gray-box canyon").
 * Integer-only: value noise on a lattice, a few mesas, water in the lowest
 * ground, crystal deposits, bedrock lanes linking hubs, and flattened hub pads.
 */
import { fromInt, type Rng } from "@faultline/fixed";
import { ANCHOR_RADIUS_CELLS, CELL_M, MAX_HEIGHT } from "./constants.ts";
import { cellsInSquare } from "./heightfield.ts";
import { CellFlag, TerrainType } from "./terrain.ts";
import type { World } from "./world.ts";

export const LANE_HEIGHT = 3;
const LATTICE = 16;
const BLEND = 4;

/** Hub positions as fractions (numerator / 8) of map width/height, per player count. */
const HUB_LAYOUT: readonly (readonly [number, number])[] = [
  [1, 4],
  [7, 4],
  [4, 1],
  [4, 7],
  [1, 1],
  [7, 7],
  [7, 1],
  [1, 7],
];

export interface MapInfo {
  hubCells: number[];
}

/** Match objectives in cells (see layout in `proceduralLayout`). */
export interface MapLayout {
  /** Main base pad per player slot. */
  starts: { x: number; y: number }[];
  /** Claimable expansion pads. */
  pads: { x: number; y: number }[];
  /** Resource nodes (extractor sites); supply 0 = use tuning default. */
  nodes: { x: number; y: number; supply: number }[];
  /** Control points; radius in cells (0 = tuning default). */
  controlPoints: { x: number; y: number; radius: number }[];
}

function mapCenter(world: World): [number, number] {
  return [(world.width / 2) | 0, (world.height / 2) | 0];
}

/** Five control points: the centre plus four at (3/8, 3/8)-style diagonals (symmetric for 2/4 players). */
export function controlPointCells(world: World): [number, number][] {
  const W = world.width;
  const H = world.height;
  const x = ((W * 3) / 8) | 0;
  const y = ((H * 3) / 8) | 0;
  // Point-symmetric pairs (cell c ↔ cell W-1-x, H-1-y); the centre is off by half a cell on even sizes.
  return [
    [(W / 2) | 0, (H / 2) | 0],
    [x, y],
    [W - 1 - x, y],
    [x, H - 1 - y],
    [W - 1 - x, H - 1 - y],
  ];
}

/** Point-mirror of a cell through the map centre (180° rotation). */
function mirrorCell(world: World, x: number, y: number): [number, number] {
  return [world.width - 1 - x, world.height - 1 - y];
}

/**
 * Objectives for the procedural map: hub pads from HUB_LAYOUT, one expansion pad per player
 * 2/5 of the way to the centre (on the hub→centre lane), `nodesPerPad` resource nodes per pad,
 * and five control points on carved lanes.
 */
export function proceduralLayout(world: World, nodesPerPad: number): MapLayout {
  const [mx, my] = mapCenter(world);
  const starts: MapLayout["starts"] = [];
  const pads: MapLayout["pads"] = [];
  const nodes: MapLayout["nodes"] = [];
  // Odd players are the point-mirror of the preceding even player, so the layout is exactly
  // symmetric for even player counts (no positional advantage between paired slots).
  const addNodes = (x: number, y: number, mirror: boolean) => {
    // (x, y) is the even player's site; mirrored nodes are that player's nodes rotated.
    for (let k = 0; k < nodesPerPad; k++) {
      const ox = k % 2 === 0 ? -6 : 6;
      const oy = ((k >> 1) + 1) * (y < my ? -4 : 4);
      const nx = clampCell(x + ox, world.width);
      const ny = clampCell(y + oy, world.height);
      const [fx, fy] = mirror ? mirrorCell(world, nx, ny) : [nx, ny];
      nodes.push({ x: fx, y: fy, supply: 0 });
    }
  };
  const padOf = (p: number): [number, number] => {
    const [hx, hy] = hubCell(world, p);
    return [hx + ((((mx - hx) * 2) / 5) | 0), hy + ((((my - hy) * 2) / 5) | 0)];
  };
  const paired = (p: number) => p % 2 === 1 && p - 1 >= 0;
  for (let p = 0; p < world.players; p++) {
    const [hx, hy] = hubCell(world, p);
    starts.push({ x: hx, y: hy });
    if (paired(p)) addNodes(...hubCell(world, p - 1), true);
    else addNodes(hx, hy, false);
  }
  for (let p = 0; p < world.players; p++) {
    const [px, py] = paired(p) ? mirrorCell(world, ...padOf(p - 1)) : padOf(p);
    pads.push({ x: px, y: py });
    if (paired(p)) addNodes(...padOf(p - 1), true);
    else addNodes(px, py, false);
  }
  const controlPoints = controlPointCells(world).map(([x, y]) => ({ x, y, radius: 0 }));
  return { starts, pads, nodes, controlPoints };
}

function clampCell(v: number, n: number): number {
  return v < 0 ? 0 : v >= n ? n - 1 : v;
}

export function hubCell(world: World, player: number): [number, number] {
  if (player % 2 === 1) {
    const [x, y] = hubCell(world, player - 1);
    return mirrorCell(world, x, y);
  }
  const [fx, fy] = HUB_LAYOUT[player];
  return [((world.width * fx) / 8) | 0, ((world.height * fy) / 8) | 0];
}

/** Fills the world's terrain arrays (does not create entities). */
export function generateTerrain(world: World, rng: Rng): MapInfo {
  const { width: W, height: H } = world;
  const lw = ((W / LATTICE) | 0) + 2;
  const lh = ((H / LATTICE) | 0) + 2;
  const lattice = new Int32Array(lw * lh);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rng.nextRange(1, 6);

  // 1. Bilinear value noise, rounded to integer levels.
  const S = LATTICE;
  const S2 = S * S;
  for (let y = 0; y < H; y++) {
    const ly = (y / S) | 0;
    const fy = y - ly * S;
    for (let x = 0; x < W; x++) {
      const lx = (x / S) | 0;
      const fx = x - lx * S;
      const v00 = lattice[ly * lw + lx];
      const v10 = lattice[ly * lw + lx + 1];
      const v01 = lattice[(ly + 1) * lw + lx];
      const v11 = lattice[(ly + 1) * lw + lx + 1];
      const sum = v00 * (S - fx) * (S - fy) + v10 * fx * (S - fy) + v01 * (S - fx) * fy + v11 * fx * fy;
      world.heights[y * W + x] = ((sum + (S2 >> 1)) / S2) | 0;
    }
  }

  // 2. Mesas: raised rectangles with cliff edges (+2), the classic terraform target.
  const mesas = 3 + rng.nextRange(0, 4);
  for (let m = 0; m < mesas; m++) {
    const mw = rng.nextRange(6, 14);
    const mh = rng.nextRange(6, 14);
    const mx = rng.nextRange(0, W - mw);
    const my = rng.nextRange(0, H - mh);
    for (let y = my; y < my + mh; y++)
      for (let x = mx; x < mx + mw; x++) world.heights[y * W + x] = Math.min(MAX_HEIGHT, world.heights[y * W + x] + 2);
  }

  // 3. Terrain types from height + noise.
  for (let c = 0; c < world.cellCount; c++) {
    const h = world.heights[c];
    world.terrain[c] = h <= 1 ? TerrainType.Water : TerrainType.Grass;
  }
  const forests = 6 + rng.nextRange(0, 6);
  for (let f = 0; f < forests; f++) {
    const cx = rng.nextRange(0, W);
    const cy = rng.nextRange(0, H);
    const r = rng.nextRange(2, 5);
    for (const c of cellsInSquare(world, cx, cy, r))
      if (world.terrain[c] === TerrainType.Grass && rng.chance(3, 4)) world.terrain[c] = TerrainType.Forest;
  }
  const crystals = 4 + rng.nextRange(0, 4);
  for (let k = 0; k < crystals; k++) {
    const cx = rng.nextRange(2, W - 2);
    const cy = rng.nextRange(2, H - 2);
    for (const c of cellsInSquare(world, cx, cy, 1)) world.terrain[c] = TerrainType.Crystal;
  }

  // 4. Hubs and bedrock lanes. Lanes connect hub 0 → 1 → 2 ... → 0 with 3-wide straight lines.
  const hubs: [number, number][] = [];
  for (let p = 0; p < world.players; p++) hubs.push(hubCell(world, p));
  const lane = new Uint8Array(world.cellCount);
  const markLane = (x0: number, y0: number, x1: number, y1: number) => {
    // Bresenham, integer only.
    let x = x0;
    let y = y0;
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      for (const c of cellsInSquare(world, x, y, 1)) lane[c] = 1;
      if (x === x1 && y === y1) break;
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
  };
  if (hubs.length > 1) {
    for (let i = 0; i < hubs.length; i++) {
      const a = hubs[i];
      const b = hubs[(i + 1) % hubs.length];
      if (hubs.length === 2 && i === 1) break;
      markLane(a[0], a[1], b[0], b[1]);
    }
  }
  // Match layout lanes: every hub to the centre, and the centre to each control point,
  // so straight-line movement can always reach the objectives.
  const [mx, my] = mapCenter(world);
  for (const [hx, hy] of hubs) markLane(hx, hy, mx, my);
  for (const [cx, cy] of controlPointCells(world)) markLane(mx, my, cx, cy);
  for (const [hx, hy] of hubs) for (const c of cellsInSquare(world, hx, hy, 5)) lane[c] = 1;

  // 5. Blend terrain around lanes so they are reachable from the sides:
  //    clamp(height, LANE_HEIGHT - d, LANE_HEIGHT + d) where d = Chebyshev distance to lane.
  //    Clamp is 1-Lipschitz, so slopes near lanes stay walkable.
  const dist = chebyshevDistance(world, lane, BLEND + 1);
  for (let c = 0; c < world.cellCount; c++) {
    const d = dist[c];
    if (d > BLEND) continue;
    const lo = Math.max(0, LANE_HEIGHT - d);
    const hi = Math.min(MAX_HEIGHT, LANE_HEIGHT + d);
    const h = world.heights[c];
    world.heights[c] = h < lo ? lo : Math.min(h, hi);
    if (d === 0) {
      world.terrain[c] = TerrainType.Grass;
      world.flags[c] |= CellFlag.Bedrock;
    } else if (world.terrain[c] === TerrainType.Crystal || world.terrain[c] === TerrainType.Water) {
      world.terrain[c] = TerrainType.Grass;
    }
  }
  // 6. Even player counts: make the whole map point-symmetric (cell c ↔ cell n-1-c), so paired
  //    slots (0↔1, 2↔3) have identical terrain. Slot fairness matters more than variety here.
  if (world.players % 2 === 0) {
    const n = world.cellCount;
    for (let c = (n + 1) >> 1; c < n; c++) {
      const m = n - 1 - c;
      world.heights[c] = world.heights[m];
      world.terrain[c] = world.terrain[m];
      world.flags[c] = world.flags[m];
    }
  }

  // Hub pads are not bedrock (they're footprint + anchor) — keep lanes bedrock only.
  const hubCells: number[] = [];
  for (let p = 0; p < hubs.length; p++) {
    const [hx, hy] = hubs[p];
    for (const c of cellsInSquare(world, hx, hy, 5)) world.flags[c] &= ~CellFlag.Bedrock;
    for (const c of cellsInSquare(world, hx, hy, 1)) world.flags[c] |= CellFlag.Footprint;
    world.addAnchorZone(hx, hy, ANCHOR_RADIUS_CELLS, p);
    hubCells.push(hy * W + hx);
  }

  world.baseHeights.set(world.heights);
  world.regions.rebuildAll();
  return { hubCells };
}

/** Multi-source Chebyshev distance to cells where mask=1, capped at `cap`. */
function chebyshevDistance(world: World, mask: Uint8Array, cap: number): Uint8Array {
  const { width: W, height: H } = world;
  const dist = new Uint8Array(world.cellCount).fill(cap);
  const queue = new Int32Array(world.cellCount);
  let head = 0;
  let tail = 0;
  for (let c = 0; c < world.cellCount; c++) {
    if (mask[c]) {
      dist[c] = 0;
      queue[tail++] = c;
    }
  }
  while (head < tail) {
    const c = queue[head++];
    const d = dist[c] + 1;
    if (d >= cap) continue;
    const y = (c / W) | 0;
    const x = c - y * W;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const n = ny * W + nx;
        if (dist[n] > d) {
          dist[n] = d;
          queue[tail++] = n;
        }
      }
    }
  }
  return dist;
}

/** Cell centre → Q16.16 metres. */
export function cellCenter(cell: number, width: number): [number, number] {
  const y = (cell / width) | 0;
  const x = cell - y * width;
  return [fromInt(x * CELL_M + 1), fromInt(y * CELL_M + 1)];
}
