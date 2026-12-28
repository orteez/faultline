/**
 * Where a disaster hits and how far along it is (ADR-0041), worked out on the main thread from
 * `matchState.activeDisaster`. Three/DOM-free. It repeats two sim rules, sparing hubs and choosing low ground;
 * `disaster-zone.test.ts` holds them to the sim.
 */
import { DISASTERS, type DisasterDef } from "@faultline/content";
import {
  CellFlag,
  CHUNK,
  EntityType,
  type MatchStateDisaster,
  type MatchStatePayload,
  SNAPSHOT_HEADER,
  SNAPSHOT_STRIDE,
  SnapField,
  shapeCells,
  TERRAIN_NAMES,
  TerrainType,
  TICK_HZ,
} from "@faultline/sim";

export interface DisasterGrid {
  width: number;
  height: number;
  heights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
}

/** Inclusive cell rectangle. */
export interface CellBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface DisasterZone {
  /** Cells the disaster hits, ascending. Ground by a known hub is left out. */
  hit: Int32Array;
  /** The cells of `hit` that will turn to water. */
  low: Int32Array;
  /** An effect covers the whole map. It adds no cells. */
  global: boolean;
  /** A cell of `hit` holds water now. */
  water: boolean;
  /** Around the zone before hubs are spared, so that it says nothing about them. Null when `hit` never had cells. */
  bounds: CellBounds | null;
}

export type DisasterPlace = Pick<MatchStateDisaster, "cx" | "cy" | "cx2" | "cy2">;

export function disasterZone(
  def: DisasterDef,
  at: DisasterPlace,
  grid: DisasterGrid,
  hubs: readonly number[],
): DisasterZone {
  const { width, height, heights, terrain, flags } = grid;
  const dims = { width, height, chunksX: Math.ceil(width / CHUNK), chunksY: Math.ceil(height / CHUNK) };
  const mask = new Uint8Array(width * height);
  let global = false;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (const effect of def.effects) {
    if (effect.shape.kind === "global") {
      global = true;
      continue;
    }
    for (const c of shapeCells(dims, effect.shape, at.cx, at.cy, at.cx2, at.cy2)) {
      mask[c] = 1;
      const x = c % width;
      const y = (c - x) / width;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x);
      y1 = Math.max(y1, y);
    }
  }

  const safe = Math.ceil(def.hubSafeRadiusM / 2);
  const spared = (c: number): boolean => {
    if (safe <= 0) return false;
    const x = c % width;
    const y = (c - x) / width;
    return hubs.some((hub) => {
      const dx = x - (hub % width);
      const dy = y - Math.floor(hub / width);
      return dx * dx + dy * dy <= safe * safe;
    });
  };
  const hit: number[] = [];
  let water = false;
  for (let c = 0; c < mask.length; c++) {
    if (!mask[c] || spared(c)) continue;
    hit.push(c);
    if (terrain[c] === TerrainType.Water) water = true;
  }

  const inHit = new Set(hit);
  const low = new Set<number>();
  for (const effect of def.effects) {
    if (effect.kind !== "setTerrain" || effect.terrain !== "water") continue;
    // "median" is not repeated here: without a limit the marking shows too much, never too little.
    const limit = typeof effect.onlyBelowHeight === "number" ? effect.onlyBelowHeight : Number.POSITIVE_INFINITY;
    for (const c of shapeCells(dims, effect.shape, at.cx, at.cy, at.cx2, at.cy2)) {
      const t = terrain[c] as number;
      if (!inHit.has(c) || t === TerrainType.Water || t === TerrainType.Bedrock) continue;
      if ((flags[c] as number) & CellFlag.Bedrock || (heights[c] as number) > limit) continue;
      if (effect.onlyOn && !effect.onlyOn.some((name) => TERRAIN_NAMES.indexOf(name) === t)) continue;
      low.add(c);
    }
  }

  return {
    hit: Int32Array.from(hit),
    low: Int32Array.from([...low].sort((a, b) => a - b)),
    global,
    water,
    bounds: x1 < 0 ? null : { x0, y0, x1, y1 },
  };
}

/** Cells of the hubs in a render snapshot: pass the fog-filtered one, so that hidden hubs stay hidden. */
export function hubCells(snapshot: Int32Array, width: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < (snapshot[1] ?? 0); i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    if (snapshot[o + SnapField.Type] !== EntityType.Hub) continue;
    // Q16.16 metres to 2 m cells.
    const x = (snapshot[o + SnapField.X] as number) >> 17;
    const y = (snapshot[o + SnapField.Y] as number) >> 17;
    out.push(y * width + x);
  }
  return out;
}

/** `warning`, then `struck` for a second, then `lasting` while the danger does, else `over`. */
export type DisasterStage = "warning" | "struck" | "lasting" | "over";

export const STRUCK_TICKS = TICK_HZ;
/** A disaster that leaves no danger stays in the banner this long after the strike. */
const BANNER_AFTER_TICKS = 3 * TICK_HZ;
const LASTING: ReadonlySet<string> = new Set(["flash_flood", "earthquake", "volcano", "sandstorm"]);

export interface DisasterTiming {
  stage: DisasterStage;
  /** Drawn tick minus strike tick. */
  elapsed: number;
  /** The same in the warning and after the strike. */
  key: string;
}

/**
 * Everything follows from the strike tick, so a warning that has run out counts as struck even while the newest
 * match state (posted every 4 ticks) still says warning.
 */
export function disasterTiming(
  d: MatchStateDisaster,
  def: DisasterDef,
  stateTick: number,
  drawnTick: number,
): DisasterTiming {
  const strike = stateTick + d.remainingTicks - (d.phase === "active" ? d.totalTicks : 0);
  const elapsed = drawnTick - strike;
  let stage: DisasterStage = "over";
  if (elapsed < 0) stage = "warning";
  else if (elapsed < STRUCK_TICKS) stage = "struck";
  else if (LASTING.has(def.id) && elapsed < def.durationTicks) stage = "lasting";
  return { stage, elapsed, key: `${def.id}:${strike}` };
}

/** What to draw and say now. */
export interface DisasterScene {
  id: string;
  name: string;
  def: DisasterDef;
  stage: DisasterStage;
  key: string;
  /** Whole seconds to the strike in the warning, to the end while `lasting`. */
  seconds: number;
  /** Through the warning or the lasting phase, 0..100. */
  progressPct: number;
  zone: DisasterZone;
  /** Opacity of the zone's cells: they fade out in the second after the strike. */
  zoneAlpha: number;
  marker: boolean;
  /** 0..1, once a second in the warning; 0 otherwise and with reduced motion. */
  pulse: number;
  /** False while the match stands still (paused or stalled). */
  moving: boolean;
  banner: boolean;
  /** Posted cell endpoints of the disaster (center for circles, endpoints for lines). */
  at?: DisasterPlace;
}

/** Follows the posted disaster from frame to frame, working out the zone again only when it can have changed. */
export class DisasterTracker {
  private readonly grid: DisasterGrid;
  private zone: DisasterZone | null = null;
  private zoneKey = "";
  private drawnTick = Number.NaN;
  private nowMs = 0;
  private pulseMs = 0;

  constructor(grid: DisasterGrid) {
    this.grid = grid;
  }

  /** Terrain chunks changed: the zone is worked out again if one of them touches it. */
  terrainChanged(chunks: readonly number[]): void {
    const bounds = this.zone?.bounds;
    if (!bounds) return;
    const across = Math.ceil(this.grid.width / CHUNK);
    const touches = chunks.some((chunk) => {
      const x = (chunk % across) * CHUNK;
      const y = Math.floor(chunk / across) * CHUNK;
      return x <= bounds.x1 && x + CHUNK > bounds.x0 && y <= bounds.y1 && y + CHUNK > bounds.y0;
    });
    if (touches) this.zoneKey = "";
  }

  /** Forgets the cached zone, after a catch-up. */
  reset(): void {
    this.zone = null;
    this.zoneKey = "";
    this.drawnTick = Number.NaN;
  }

  /**
   * `drawnTick` is the tick on screen (between the two snapshots of the pair), `shown` the fog-filtered newer one.
   * Null when there is nothing to show, and once the match has an outcome.
   */
  update(
    state: MatchStatePayload | null,
    drawnTick: number,
    shown: Int32Array,
    nowMs: number,
    reducedMotion: boolean,
  ): DisasterScene | null {
    const moving = drawnTick !== this.drawnTick;
    // Real time, so that 4x speed does not quicken the pulse, but only while the match moves.
    if (moving) this.pulseMs += Math.min(100, Math.max(0, nowMs - this.nowMs));
    this.drawnTick = drawnTick;
    this.nowMs = nowMs;

    const d = state && !state.outcome ? state.activeDisaster : null;
    const def = d ? DISASTERS.find((entry) => entry.id === d.disasterId) : undefined;
    if (!state || !d || !def) return null;
    const { stage, elapsed, key } = disasterTiming(d, def, state.tick, drawnTick);

    const hubs = hubCells(shown, this.grid.width);
    const zoneKey = `${key}|${d.cx},${d.cy},${d.cx2},${d.cy2}|${hubs.join(",")}`;
    if (!this.zone || zoneKey !== this.zoneKey) {
      this.zone = disasterZone(def, d, this.grid, hubs);
      this.zoneKey = zoneKey;
    }

    const warning = stage === "warning";
    const span = warning ? def.warningTicks : def.durationTicks;
    const left = warning ? -elapsed : def.durationTicks - elapsed;
    const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
    return {
      id: def.id,
      name: d.name,
      def,
      stage,
      key,
      seconds: Math.max(0, Math.ceil(left / TICK_HZ)),
      progressPct: stage === "warning" || stage === "lasting" ? Math.round(clamp01(1 - left / span) * 100) : 100,
      zone: this.zone,
      // The earthquake still changes ground until it ends, so its zone stays and fades with its last second.
      zoneAlpha: warning
        ? 1
        : def.id === "earthquake"
          ? clamp01((def.durationTicks - elapsed) / STRUCK_TICKS)
          : stage === "struck"
            ? clamp01(1 - elapsed / STRUCK_TICKS)
            : 0,
      marker: stage !== "over",
      pulse: warning && !reducedMotion ? 0.5 - 0.5 * Math.cos((this.pulseMs / 1000) * Math.PI * 2) : 0,
      moving,
      banner: stage !== "over" || elapsed < BANNER_AFTER_TICKS,
      at: { cx: d.cx, cy: d.cy, cx2: d.cx2, cy2: d.cy2 },
    };
  }
}
