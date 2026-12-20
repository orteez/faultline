/**
 * Seeded procedural map generator. Integer-only (xoshiro128** from @faultline/fixed, integer
 * noise, squared distances), so the same options produce the same bytes on every machine.
 *
 * Pipeline:
 *   1. value-noise base heights (biome range × roughness)
 *   2. biome features: canyon river + mesas / marsh pools / snow ridges / city blocks + canal
 *   3. water level, forest, mud banks
 *   4. start hubs (source domain only) with flat pads, bedrock lanes hub → centre plaza
 *   5. expansions + control points on flattened pads, joined to lanes by ramps
 *   6. crystal deposits and props away from reserved cells, disaster zones
 *   7. applySymmetry → the rest of the map is the image of the source domain
 *
 * Generated maps are symmetric by construction, so fairness is 1 unless features cut a path.
 */
import { Rng } from "@faultline/fixed";
import { brushRamp } from "./brushes.ts";
import { createMap } from "./create.ts";
import { clampInt, discCells, dist2, idx, inBounds, lineCells } from "./grid.ts";
import { applySymmetry, inSourceDomain, isSelfSymmetric, symmetryOrder, transformPos } from "./symmetry.ts";
import {
  type Biome,
  CellFlag,
  type CellPos,
  type DisasterId,
  type FaultlineMap,
  MAP_MAX_HEIGHT,
  type MapMeta,
  type MapObject,
  type PropKind,
  type Symmetry,
  TerrainType,
} from "./types.ts";
import { DISASTER_HUB_CLEARANCE } from "./validate.ts";

export interface GenerateOptions {
  seed: number;
  width: number;
  height: number;
  biome: Biome;
  players: 2 | 4 | 6;
  symmetry: Symmetry;
  /** 0..100, default 50: amplitude of the base noise and number of features. */
  roughness?: number;
  /** 0..100, default 50: shifts the water level and pool sizes. */
  water?: number;
  /** Optional meta overrides (id, name, disaster pool, tags...). */
  meta?: Partial<MapMeta>;
}

/** Height of lanes, hub pads and the centre plaza. */
export const LANE_HEIGHT = 3;
const HUB_PAD = 7;
const EXP_PAD = 4;
const CP_PAD = 3;
const RELAX_RINGS = 3;

interface BiomeProfile {
  lattice: number;
  lo: number;
  hi: number;
  waterLevel: number;
  forest: number; // % of eligible cells
  crystals: number; // deposits per 64×64 cells of source domain
  props: number; // props per 64×64 cells of source domain
  propMix: readonly [PropKind, number][];
  pool: DisasterId[];
  name: string;
}

const PROFILES: Record<Biome, BiomeProfile> = {
  canyon: {
    lattice: 24,
    lo: 2,
    hi: 6,
    waterLevel: -1,
    forest: 8,
    crystals: 2,
    props: 10,
    propMix: [
      ["rock", 55],
      ["tree", 25],
      ["crystal_rock", 20],
    ],
    pool: ["flash_flood", "earthquake"],
    name: "Canyon",
  },
  "crystal-marsh": {
    lattice: 28,
    lo: 0,
    hi: 4,
    waterLevel: 0,
    forest: 14,
    crystals: 5,
    props: 10,
    propMix: [
      ["crystal_rock", 45],
      ["tree", 35],
      ["rock", 20],
    ],
    pool: ["flash_flood", "meteor_shower", "storm"],
    name: "Crystal Marsh",
  },
  "snow-ridge": {
    lattice: 20,
    lo: 2,
    hi: 5,
    waterLevel: 0,
    forest: 14,
    crystals: 1,
    props: 10,
    propMix: [
      ["tree", 55],
      ["rock", 45],
    ],
    pool: ["storm", "earthquake"],
    name: "Snow Ridge",
  },
  "overgrown-city": {
    lattice: 32,
    lo: 2,
    hi: 3,
    waterLevel: -1,
    forest: 14,
    crystals: 1,
    props: 14,
    propMix: [
      ["ruin", 35],
      ["wall", 35],
      ["tree", 30],
    ],
    pool: ["earthquake", "meteor_shower"],
    name: "Overgrown City",
  },
};

const PROP_HP: Record<PropKind, number> = {
  rock: 400,
  tree: 120,
  bridge: 1500,
  ruin: 600,
  wall: 800,
  crystal_rock: 500,
};

/** Hub positions in sixteenths of (W, H), inside the source domain of each symmetry. */
function hubLayout(sym: Symmetry, players: number): [number, number][] {
  const per = players / symmetryOrder(sym);
  const table: Record<string, Record<number, [number, number][]>> = {
    "mirror-x": {
      1: [[3, 8]],
      2: [
        [3, 5],
        [3, 11],
      ],
      3: [
        [3, 3],
        [4, 8],
        [3, 13],
      ],
    },
    "mirror-y": {
      1: [[8, 3]],
      2: [
        [5, 3],
        [11, 3],
      ],
      3: [
        [3, 3],
        [8, 4],
        [13, 3],
      ],
    },
    "rot-180": {
      1: [[3, 4]],
      2: [
        [3, 3],
        [12, 4],
      ],
      3: [
        [3, 3],
        [8, 2],
        [13, 3],
      ],
    },
    "mirror-diag": {
      1: [[3, 13]],
      2: [
        [2, 9],
        [7, 14],
      ],
      3: [
        [2, 7],
        [3, 13],
        [9, 14],
      ],
    },
    "rot-90": { 1: [[3, 3]] },
  };
  // rot-90 has 4 images: 4 players get one hub per quadrant, 2 players use the 180° pair; 6 cannot fit.
  if (sym === "rot-90" && players !== 2 && players !== 4) {
    throw new RangeError(`generateMap: ${players} players not supported with symmetry ${sym}`);
  }
  const t = table[sym]?.[sym === "rot-90" ? 1 : per];
  if (!t) throw new RangeError(`generateMap: ${players} players not supported with symmetry ${sym}`);
  return t;
}

function pick<T>(rng: Rng, mix: readonly [T, number][]): T {
  let total = 0;
  for (const [, w] of mix) total += w;
  let r = rng.nextRange(0, total);
  for (const [v, w] of mix) {
    if (r < w) return v;
    r -= w;
  }
  return mix[0][0];
}

/** Bilinear integer value noise; returns values in [lo, hi]. */
function valueNoise(rng: Rng, W: number, H: number, cell: number, lo: number, hi: number): Int32Array {
  const lw = ((W / cell) | 0) + 2;
  const lh = ((H / cell) | 0) + 2;
  const lat = new Int32Array(lw * lh);
  for (let i = 0; i < lat.length; i++) lat[i] = rng.nextRange(lo, hi + 1);
  const out = new Int32Array(W * H);
  const S2 = cell * cell;
  for (let y = 0; y < H; y++) {
    const ly = (y / cell) | 0;
    const fy = y - ly * cell;
    for (let x = 0; x < W; x++) {
      const lx = (x / cell) | 0;
      const fx = x - lx * cell;
      const v00 = lat[ly * lw + lx];
      const v10 = lat[ly * lw + lx + 1];
      const v01 = lat[(ly + 1) * lw + lx];
      const v11 = lat[(ly + 1) * lw + lx + 1];
      const sum = v00 * (cell - fx) * (cell - fy) + v10 * fx * (cell - fy) + v01 * (cell - fx) * fy + v11 * fx * fy;
      out[y * W + x] = ((sum + (S2 >> 1)) / S2) | 0;
    }
  }
  return out;
}

/** Signed distance-like coordinate across the symmetry separator (0 on the axis). */
function acrossAxis(sym: Symmetry, W: number, H: number, x: number, y: number): number {
  switch (sym) {
    case "mirror-y":
    case "rot-180":
      return 2 * y - (H - 1);
    case "mirror-diag":
      return x - y;
    default:
      return 2 * x - (W - 1);
  }
}

/** Coordinate along the separator (for meander noise). */
function alongAxis(sym: Symmetry, x: number, y: number): number {
  switch (sym) {
    case "mirror-y":
    case "rot-180":
      return x;
    case "mirror-diag":
      return x + y;
    default:
      return y;
  }
}

/**
 * Clamp heights around seed cells so terrain within `rings` (8-neighbour steps) of a seed of
 * height h stays within h ± ring: keeps pads, lanes and plazas walkable from their surroundings.
 */
function relax(m: FaultlineMap, seeds: readonly number[], seedHeight: number, rings: number): void {
  const W = m.width;
  const H = m.height;
  const ring = new Int32Array(W * H).fill(-1);
  let frontier: number[] = [];
  for (const s of seeds) {
    if (ring[s] === -1) {
      ring[s] = 0;
      frontier.push(s);
    }
  }
  for (let d = 1; d <= rings; d++) {
    const next: number[] = [];
    for (const c of frontier) {
      const cy = (c / W) | 0;
      const cx = c - cy * W;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const x = cx + dx;
          const y = cy + dy;
          if (!inBounds(m, x, y)) continue;
          const n = y * W + x;
          if (ring[n] !== -1) continue;
          ring[n] = d;
          next.push(n);
          if (m.flags[n] & CellFlag.Bedrock) continue; // never bend lanes/plazas
          m.heights[n] = clampInt(m.heights[n], seedHeight - d, seedHeight + d);
        }
      }
    }
    frontier = next;
  }
}

interface Ctx {
  m: FaultlineMap;
  rng: Rng;
  sym: Symmetry;
  reserved: Uint8Array;
  W: number;
  H: number;
  center: CellPos;
  objects: MapObject[];
  nextId: Map<string, number>;
}

function newId(ctx: Ctx, prefix: string): string {
  const n = ctx.nextId.get(prefix) ?? 0;
  ctx.nextId.set(prefix, n + 1);
  return `${prefix}-${n}`;
}

function reserve(ctx: Ctx, cells: readonly number[], margin: number): void {
  for (const c of cells) {
    const y = (c / ctx.W) | 0;
    const x = c - y * ctx.W;
    for (const r of discCells(ctx.m, x, y, margin)) ctx.reserved[r] = 1;
  }
}

/** Point is in the source domain and far enough from its own images that pads don't overlap. */
function farFromImages(ctx: Ctx, p: CellPos, clearance: number): boolean {
  if (!inSourceDomain(ctx.m, ctx.sym, p.x, p.y)) return false;
  const k = symmetryOrder(ctx.sym);
  for (let j = 1; j < k; j++) {
    if (dist2(transformPos(ctx.m, ctx.sym, p, j), p) < 4 * clearance * clearance) return false;
  }
  return true;
}

function flattenPad(ctx: Ctx, p: CellPos, r: number, h: number, flags = 0): number[] {
  const m = ctx.m;
  const cells = discCells(m, p.x, p.y, r);
  for (const c of cells) {
    m.heights[c] = h;
    m.terrain[c] = flags & CellFlag.Bedrock ? TerrainType.Bedrock : TerrainType.Grass;
    m.flags[c] = flags;
  }
  relax(m, cells, h, RELAX_RINGS);
  return cells;
}

function drawLane(ctx: Ctx, path: readonly CellPos[]): number[] {
  const m = ctx.m;
  const cells: number[] = [];
  for (let i = 0; i + 1 < path.length; i++) {
    for (const p of lineCells(path[i], path[i + 1])) {
      for (const c of discCells(m, p.x, p.y, 1)) cells.push(c);
    }
  }
  for (const c of cells) {
    m.heights[c] = LANE_HEIGHT;
    m.terrain[c] = TerrainType.Bedrock;
    m.flags[c] = CellFlag.Bedrock;
  }
  relax(m, cells, LANE_HEIGHT, RELAX_RINGS);
  return cells;
}

/** Nearest cell of `cells` to p (ties → lowest index). */
function nearestCell(ctx: Ctx, cells: readonly number[], p: CellPos): CellPos {
  let best = cells[0];
  let bd = Number.MAX_SAFE_INTEGER;
  for (const c of cells) {
    const y = (c / ctx.W) | 0;
    const d = dist2({ x: c - y * ctx.W, y }, p);
    if (d < bd) {
      bd = d;
      best = c;
    }
  }
  const y = (best / ctx.W) | 0;
  return { x: best - y * ctx.W, y };
}

/** Flattened pad at the local height, ramped to the nearest lane cell. Returns pad height. */
function connectedPad(ctx: Ctx, p: CellPos, r: number, laneCells: readonly number[]): number {
  const m = ctx.m;
  const h = clampInt(m.heights[idx(m, p.x, p.y)], 1, MAP_MAX_HEIGHT - 1);
  const pad = flattenPad(ctx, p, r, h);
  const from = nearestCell(ctx, laneCells, p);
  const ramp = brushRamp(m, from, p, 1, { fromHeight: LANE_HEIGHT, toHeight: h, respectBedrock: true });
  for (const c of ramp)
    if (m.terrain[c] === TerrainType.Water || m.terrain[c] === TerrainType.Crystal) m.terrain[c] = TerrainType.Grass;
  for (const c of discCells(m, p.x, p.y, r)) m.flags[c] &= ~CellFlag.Ramp;
  reserve(ctx, pad, 2);
  reserve(ctx, ramp, 1);
  return h;
}

export function generateMap(opts: GenerateOptions): FaultlineMap {
  const { width: W, height: H, biome, players } = opts;
  const prof = PROFILES[biome];
  if (!prof) throw new RangeError(`generateMap: unknown biome "${biome}"`);
  // "none" is generated rot-180-symmetric (still fair) and then declared asymmetric.
  const sym: Symmetry = opts.symmetry === "none" ? "rot-180" : opts.symmetry;
  const roughness = clampInt(opts.roughness ?? 50, 0, 100);
  const water = clampInt(opts.water ?? 50, 0, 100);
  const meta: MapMeta = {
    id: `${biome}-${players}p-${opts.seed >>> 0}`,
    name: `${prof.name} ${players / 2}v${players / 2}`,
    author: "faultline-mapgen",
    description: `Generated ${biome} map (seed ${opts.seed >>> 0}).`,
    biome,
    players,
    teams: 2,
    symmetry: sym,
    disasterPool: [...prof.pool],
    tags: [],
    ...opts.meta,
  };
  meta.symmetry = sym;
  const m = createMap(meta, W, H);
  const root = new Rng(opts.seed >>> 0);
  const rng = root.fork(1);
  const ctx: Ctx = {
    m,
    rng,
    sym,
    reserved: new Uint8Array(W * H),
    W,
    H,
    center: { x: W >> 1, y: H >> 1 },
    objects: [],
    nextId: new Map(),
  };

  // 1. Base heights.
  const hi = clampInt((prof.lo + ((prof.hi - prof.lo) * roughness * 2 + 50) / 100) | 0, prof.lo, MAP_MAX_HEIGHT);
  const base = valueNoise(root.fork(2), W, H, prof.lattice, prof.lo, Math.max(prof.lo, Math.min(hi, prof.hi + 1)));
  for (let i = 0; i < W * H; i++) m.heights[i] = clampInt(base[i], 0, MAP_MAX_HEIGHT);

  // 2. Biome features.
  const feat = root.fork(3);
  const featureCount = (2 + (roughness * 3) / 100) | 0;
  const meander = valueNoise(root.fork(4), W + H, 1, 16, -8, 8);
  if (biome === "canyon") {
    // River canyon along the symmetry separator; walls step down 1 level per 3 cells.
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        // Width (not position) meanders, so the river stays centred on the mirror axis.
        const d = Math.abs(acrossAxis(sym, W, H, x, y)) >> 1;
        const wobble = ((meander[alongAxis(sym, x, y)] + 8) / 5) | 0;
        const c = y * W + x;
        if (d <= 1 + wobble) {
          m.heights[c] = 0;
          m.terrain[c] = TerrainType.Water;
        } else {
          m.heights[c] = Math.min(m.heights[c], 1 + (((d - 2 - wobble) / 3) | 0));
          if (d <= 3 + wobble) m.terrain[c] = TerrainType.Mud;
        }
      }
    }
    // Mesas: high plateaus with a single ramp.
    for (let i = 0; i < featureCount + 1; i++) {
      const p = { x: feat.nextRange(8, W - 8), y: feat.nextRange(8, H - 8) };
      const r = feat.nextRange(5, 9);
      if (Math.abs(acrossAxis(sym, W, H, p.x, p.y)) < 2 * (r + 14)) continue; // keep the riverbed open
      for (const c of discCells(m, p.x, p.y, r)) {
        m.heights[c] = 6;
        m.terrain[c] = TerrainType.Grass;
      }
      const ang = feat.nextRange(0, 4);
      const dir = [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
      ][ang];
      brushRamp(
        m,
        { x: p.x + dir[0] * (r - 2), y: p.y + dir[1] * (r - 2) },
        { x: p.x + dir[0] * (r + 4), y: p.y + dir[1] * (r + 4) },
        1,
        {
          fromHeight: 6,
          toHeight: 3,
        },
      );
    }
  } else if (biome === "snow-ridge") {
    for (let i = 0; i < featureCount + 2; i++) {
      const a = { x: feat.nextRange(0, W), y: feat.nextRange(0, H) };
      const b = {
        x: clampInt(a.x + feat.nextRange(-((W / 3) | 0), (W / 3) | 0), 0, W - 1),
        y: clampInt(a.y + feat.nextRange(-((H / 3) | 0), (H / 3) | 0), 0, H - 1),
      };
      const line = lineCells(a, b);
      const lo = line.length >> 2;
      const hi = (3 * line.length) >> 2;
      if (hi <= lo) continue;
      const gap = feat.nextRange(lo, hi);
      line.forEach((p, k) => {
        const inPass = Math.abs(k - gap) < 5;
        for (const c of discCells(m, p.x, p.y, 5)) {
          const y = (c / W) | 0;
          const x = c - y * W;
          const d2 = dist2({ x, y }, p);
          // Cliff-faced crest (7 → 5) with stepped flanks; passes are walkable saddles.
          const h = inPass ? 4 : d2 <= 2 ? 7 : d2 <= 9 ? 5 : d2 <= 16 ? 4 : 3;
          if (h > m.heights[c]) m.heights[c] = h;
        }
      });
    }
  } else if (biome === "overgrown-city") {
    // Street grid at height 2, blocks at +1 with occasional collapsed towers (+3, cliffs).
    const block = 32;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const c = y * W + x;
        const street = x % block < 4 || y % block < 4;
        m.heights[c] = street ? 2 : 3;
      }
    }
    for (let by = 0; by < H; by += block) {
      for (let bx = 0; bx < W; bx += block) {
        if (!feat.chance(1, 3)) continue;
        const tx = bx + feat.nextRange(8, block - 12);
        const ty = by + feat.nextRange(8, block - 12);
        for (let y = ty; y < ty + 6 && y < H; y++) for (let x = tx; x < tx + 6 && x < W; x++) m.heights[y * W + x] = 5;
      }
    }
    // Canal along the separator.
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const d = Math.abs(acrossAxis(sym, W, H, x, y)) >> 1;
        const c = y * W + x;
        if (d <= 1) {
          m.heights[c] = 1;
          m.terrain[c] = TerrainType.Water;
        } else if (d <= 3) m.heights[c] = 2;
      }
    }
  } else if (biome === "crystal-marsh") {
    for (let i = 0; i < featureCount + 2; i++) {
      const p = { x: feat.nextRange(0, W), y: feat.nextRange(0, H) };
      for (const c of discCells(m, p.x, p.y, feat.nextRange(4, 4 + (water >> 4) + 2))) m.heights[c] = 0;
    }
  }

  // 3. Water, forest, mud.
  const waterLevel = prof.waterLevel + (((water - 50) / 34) | 0);
  for (let i = 0; i < W * H; i++) {
    if (m.heights[i] <= waterLevel) m.terrain[i] = TerrainType.Water;
  }
  const forestNoise = valueNoise(root.fork(5), W, H, 8, 0, 99);
  for (let i = 0; i < W * H; i++) {
    if (m.terrain[i] === TerrainType.Grass && forestNoise[i] >= 100 - prof.forest * 2 && forestNoise[i] % 3 !== 0) {
      m.terrain[i] = TerrainType.Forest;
    }
  }
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = y * W + x;
      if (m.terrain[c] !== TerrainType.Grass && m.terrain[c] !== TerrainType.Forest) continue;
      let wet = false;
      for (let dy = -1; dy <= 1 && !wet; dy++)
        for (let dx = -1; dx <= 1; dx++)
          if (inBounds(m, x + dx, y + dy) && m.terrain[(y + dy) * W + x + dx] === TerrainType.Water) wet = true;
      if (wet && (x * 7 + y * 13) % 5 < 3) m.terrain[c] = TerrainType.Mud;
    }
  }

  // 4. Hubs, plaza and lanes (source domain).
  const hubs: CellPos[] = hubLayout(sym, players).map(([fx, fy]) => ({
    x: ((W * fx) / 16) | 0,
    y: ((H * fy) / 16) | 0,
  }));
  const plaza = flattenPad(ctx, ctx.center, 6, LANE_HEIGHT, CellFlag.Bedrock);
  reserve(ctx, plaza, 3);
  const lanes: number[][] = [];
  hubs.forEach((h, i) => {
    const pad = flattenPad(ctx, h, HUB_PAD, LANE_HEIGHT);
    reserve(ctx, pad, 3);
    ctx.objects.push({ kind: "startHub", id: `hub-${i}`, pos: h, slot: i, team: 0 });
    // Waypoint: midpoint jittered perpendicular to the hub→centre line, kept in the source domain.
    const mx = (h.x + ctx.center.x) >> 1;
    const my = (h.y + ctx.center.y) >> 1;
    const j = rng.nextRange(-6, 7);
    let wp = {
      x: clampInt(mx - ((ctx.center.y - h.y) * j) / 64, 2, W - 3) | 0,
      y: clampInt(my + ((ctx.center.x - h.x) * j) / 64, 2, H - 3) | 0,
    };
    if (!inSourceDomain(m, sym, wp.x, wp.y)) wp = { x: mx, y: my };
    const lane = drawLane(ctx, [h, wp, ctx.center]);
    reserve(ctx, lane, 2);
    lanes.push(lane);
    // Re-flatten the pad (the lane relax may have nicked it) and keep the lane's bedrock.
    for (const c of discCells(m, h.x, h.y, HUB_PAD)) m.heights[c] = LANE_HEIGHT;
    // Base resource nodes: the two pad-rim spots farthest from the centre.
    const rim: CellPos[] = [
      { x: h.x + 5, y: h.y },
      { x: h.x - 5, y: h.y },
      { x: h.x, y: h.y + 5 },
      { x: h.x, y: h.y - 5 },
    ];
    rim.sort((a, b) => dist2(b, ctx.center) - dist2(a, ctx.center) || a.x - b.x || a.y - b.y);
    for (const r of rim.slice(0, 2)) {
      const c = idx(m, r.x, r.y);
      if (m.terrain[c] !== TerrainType.Bedrock) m.terrain[c] = TerrainType.Grass;
      ctx.objects.push({ kind: "resourceNode", id: newId(ctx, "node"), pos: r, supply: 1500 });
    }
  });
  // Plaza last so lanes end on it; centre control point is self-symmetric.
  flattenPad(ctx, ctx.center, 6, LANE_HEIGHT, CellFlag.Bedrock);
  ctx.objects.push({ kind: "controlPoint", id: "cp-center", pos: { ...ctx.center }, radius: 6 });
  const allLane = lanes.flat().concat(plaza);

  // 5. Expansions and control points along lanes.
  const k = symmetryOrder(sym);
  const hubClear = 22;
  const tooClose = (p: CellPos, r: number): boolean =>
    ctx.objects.some((o) =>
      o.kind === "startHub" ? dist2(o.pos, p) < hubClear * hubClear : dist2(o.pos, p) < r * r,
    ) ||
    hubs.some((h) => {
      for (let jj = 1; jj < k; jj++) if (dist2(transformPos(m, sym, h, jj), p) < hubClear * hubClear) return true;
      return false;
    });
  const tryPlace = (
    kind: "expansionPad" | "controlPoint",
    wanted: number,
    lane: readonly number[],
    fractions: readonly number[],
    offsets: readonly number[],
  ): void => {
    let placed = 0;
    for (const f of fractions) {
      for (const off of offsets) {
        if (placed >= wanted) return;
        const a = lane[((lane.length * f) / 100) | 0];
        const ay = (a / W) | 0;
        const ax = a - ay * W;
        // Perpendicular to the hub→centre direction.
        const hub = hubs[0];
        const dx = ctx.center.x - hub.x;
        const dy = ctx.center.y - hub.y;
        const len = Math.max(Math.abs(dx), Math.abs(dy), 1);
        const p = { x: ax + (((-dy * off) / len) | 0), y: ay + (((dx * off) / len) | 0) };
        const pad = kind === "expansionPad" ? EXP_PAD : CP_PAD;
        if (!inBounds(m, p.x - pad - 2, p.y - pad - 2) || !inBounds(m, p.x + pad + 2, p.y + pad + 2)) continue;
        if (!farFromImages(ctx, p, pad + 6)) continue;
        if (tooClose(p, 18)) continue;
        if (discCells(m, p.x, p.y, pad + 2).some((c) => ctx.reserved[c])) continue;
        connectedPad(ctx, p, pad, allLane);
        if (kind === "expansionPad") {
          ctx.objects.push({ kind, id: newId(ctx, "exp"), pos: p });
          for (const n of [
            { x: p.x - 2, y: p.y },
            { x: p.x + 2, y: p.y },
          ]) {
            ctx.objects.push({ kind: "resourceNode", id: newId(ctx, "node"), pos: n, supply: 1200 });
          }
        } else {
          ctx.objects.push({ kind, id: newId(ctx, "cp"), pos: p, radius: 5 });
        }
        placed++;
      }
    }
  };
  const lane0 = lanes[0];
  if (k === 4) {
    tryPlace("controlPoint", 1, lane0, [70, 60, 80], [0, 12, -12]);
  } else {
    tryPlace("controlPoint", 1, lane0, [62, 55, 70, 48, 78, 40], [18, 22, 14, 26, 30, 10]);
    tryPlace("controlPoint", 1, lane0, [62, 55, 70, 48, 78, 40], [-18, -22, -14, -26, -30, -10]);
  }
  const expWanted = players === 6 ? 3 : 2;
  for (let e = 0; e < expWanted; e++) {
    const lane = lanes[e % lanes.length];
    const sign = e % 2 === 0 ? 1 : -1;
    const offs = [14, 18, 22, 10, 26, 30];
    tryPlace(
      "expansionPad",
      1,
      lane,
      [40, 32, 48, 28, 55, 22, 62],
      [...offs.map((o) => o * sign), ...offs.map((o) => -o * sign)],
    );
  }

  // 6. Crystal deposits, props, disaster zones (source domain, off reserved cells).
  const srcArea = ((W * H) / k) | 0;
  const blocks = Math.max(1, (srcArea / 4096) | 0);
  const free = (p: CellPos, r: number): boolean => {
    if (!inBounds(m, p.x, p.y) || !farFromImages(ctx, p, r + 2)) return false;
    for (const c of discCells(m, p.x, p.y, r + 1)) if (ctx.reserved[c]) return false;
    return !hubs.some((h) => dist2(h, p) < 14 * 14);
  };
  const deco = root.fork(6);
  for (let i = 0; i < prof.crystals * blocks; i++) {
    const p = { x: deco.nextRange(4, W - 4), y: deco.nextRange(4, H - 4) };
    if (!free(p, 3) || m.terrain[idx(m, p.x, p.y)] === TerrainType.Water) continue;
    const r = deco.nextRange(1, 3);
    const cells = discCells(m, p.x, p.y, r);
    for (const c of cells) m.terrain[c] = TerrainType.Crystal;
    reserve(ctx, cells, 2);
    ctx.objects.push({
      kind: "prop",
      id: newId(ctx, "crystal"),
      pos: p,
      prop: "crystal_rock",
      hp: PROP_HP.crystal_rock,
      dropsSupply: 150,
    });
  }
  for (let i = 0; i < prof.props * blocks; i++) {
    const p = { x: deco.nextRange(2, W - 2), y: deco.nextRange(2, H - 2) };
    if (!free(p, 1)) continue;
    const c = idx(m, p.x, p.y);
    if (m.terrain[c] === TerrainType.Water || m.terrain[c] === TerrainType.Crystal) continue;
    const prop = pick(deco, prof.propMix);
    const o: MapObject = { kind: "prop", id: newId(ctx, prop), pos: p, prop, hp: PROP_HP[prop] };
    if (prop === "crystal_rock") o.dropsSupply = 100;
    if (prop === "wall" || prop === "ruin") o.rotation = deco.nextRange(0, 4) as 0 | 1 | 2 | 3;
    ctx.objects.push(o);
    reserve(ctx, [c], 1);
  }
  // Disaster zones: the centre plus one per side, kept DISASTER_HUB_CLEARANCE from every hub.
  const allHubPos: CellPos[] = [];
  for (const h of hubs) for (let jj = 0; jj < k; jj++) allHubPos.push(transformPos(m, sym, h, jj));
  const zoneRadius = (p: CellPos, want: number): number => {
    let r = want;
    while (r >= 6 && allHubPos.some((h) => dist2(h, p) < (r + DISASTER_HUB_CLEARANCE + 2) ** 2)) r--;
    return r >= 6 ? r : 0;
  };
  const rc = zoneRadius(ctx.center, (Math.min(W, H) / 6) | 0);
  if (rc > 0)
    ctx.objects.push({
      kind: "disasterZone",
      id: "zone-center",
      pos: { ...ctx.center },
      radius: rc,
      disasters: [...meta.disasterPool],
    });
  const cpSide = ctx.objects.filter((o) => o.kind === "controlPoint" && o.id !== "cp-center");
  for (const cp of cpSide) {
    const r = zoneRadius(cp.pos, 14);
    if (r > 0 && meta.disasterPool.length > 0) {
      ctx.objects.push({
        kind: "disasterZone",
        id: newId(ctx, "zone"),
        pos: { ...cp.pos },
        radius: r,
        disasters: [...meta.disasterPool],
      });
    }
  }

  // 7. Mirror and finish.
  m.objects = ctx.objects.filter((o) => inSourceDomain(m, sym, o.pos.x, o.pos.y) || isSelfSymmetric(m, sym, o.pos));
  applySymmetry(m);
  if (opts.symmetry === "none") m.meta.symmetry = "none";
  m.objects.sort((a, b) => kindRank(a) - kindRank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return m;
}

const KIND_ORDER = ["startHub", "expansionPad", "resourceNode", "controlPoint", "disasterZone", "prop"];
function kindRank(o: MapObject): number {
  return KIND_ORDER.indexOf(o.kind);
}
