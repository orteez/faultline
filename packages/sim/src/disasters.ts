/**
 * Deterministic dynamic disasters system (v0.2/v0.3).
 *
 * Uses `sim.rngs.disasters` exclusively and executes disaster effects through the exact
 * same pending-effect queue (`sim.pe*`) as leader powers, tagged with negative `pePower`
 * indices (`-1 - disasterIndex`) and `NEUTRAL_PLAYER`.
 */
import { DisasterMode, MAX_PENDING_EFFECTS, NEUTRAL_PLAYER } from "./constants.ts";
import { EntityType } from "./entities.ts";
import type { CompiledDisaster } from "./game-content.ts";
import { fnv1aInt } from "./hash.ts";
import type { Sim } from "./sim.ts";

export const DisasterPhase = {
  Idle: 0,
  Warning: 1,
  Active: 2,
} as const;
export type DisasterPhase = (typeof DisasterPhase)[keyof typeof DisasterPhase];

const LIGHT_PREFERRED_IDS: readonly string[] = ["flash_flood", "earthquake", "sandstorm"];

export class DisasterState {
  mode: number;
  phase: number = DisasterPhase.Idle;
  activeIndex = -1;
  phaseUntil = 0;
  nextTick = -1;
  cx = 0;
  cy = 0;
  cx2 = 0;
  cy2 = 0;
  biome: string;

  constructor(mode: number, biome = "") {
    this.mode = mode;
    this.biome = normalizeBiome(biome);
  }
}

function normalizeBiome(biome: string): string {
  if (biome === "snow" || biome === "snow-ridge") return "ridge";
  if (biome === "ruins" || biome === "overgrown-city") return "city";
  if (biome === "crystal-marsh") return "marsh";
  if (biome === "sunlit-canyon") return "canyon";
  return biome;
}

export function disasterModeFromName(name: string | undefined): DisasterMode {
  if (name === "light") return DisasterMode.Light;
  if (name === "chaos") return DisasterMode.Chaos;
  return DisasterMode.Off;
}

export function disasterModeName(mode: number): "off" | "light" | "chaos" {
  if (mode === DisasterMode.Light) return "light";
  if (mode === DisasterMode.Chaos) return "chaos";
  return "off";
}

export function hashDisasterState(ds: DisasterState, h: number): number {
  let x = fnv1aInt(ds.mode, h);
  x = fnv1aInt(ds.phase, x);
  x = fnv1aInt(ds.activeIndex, x);
  x = fnv1aInt(ds.phaseUntil, x);
  x = fnv1aInt(ds.nextTick, x);
  x = fnv1aInt(ds.cx, x);
  x = fnv1aInt(ds.cy, x);
  x = fnv1aInt(ds.cx2, x);
  x = fnv1aInt(ds.cy2, x);
  return x >>> 0;
}

export function disasterRadiusM(d: CompiledDisaster): number {
  let maxR = 20;
  for (let i = 0; i < d.effects.length; i++) {
    const sh = d.effects[i].shape;
    if (sh.kind === "circle" && sh.radiusM > maxR) maxR = sh.radiusM;
    else if (sh.kind === "square" && sh.halfSizeM > maxR) maxR = sh.halfSizeM;
    else if (sh.kind === "line") {
      const half = Math.trunc(sh.lengthM / 2);
      if (half > maxR) maxR = half;
    } else if (sh.kind === "global") maxR = 128;
  }
  return maxR;
}

function scheduleNextTick(sim: Sim, initial: boolean): void {
  const ds = sim.disasters;
  const rng = sim.rngs.disasters;
  if (ds.mode === DisasterMode.Light) {
    ds.nextTick = initial ? 2400 + rng.nextRange(0, 600) : sim.tick + 3000 + rng.nextRange(0, 1200);
  } else if (ds.mode === DisasterMode.Chaos) {
    ds.nextTick = initial ? 1200 + rng.nextRange(0, 400) : sim.tick + 1600 + rng.nextRange(0, 800);
  } else {
    ds.nextTick = -1;
  }
}

export function initDisasters(sim: Sim): void {
  const ds = sim.disasters;
  if (ds.mode === DisasterMode.Off || sim.content.disasters.length === 0) {
    ds.nextTick = -1;
    return;
  }
  scheduleNextTick(sim, true);
}

function pickCandidate(sim: Sim): CompiledDisaster | null {
  const ds = sim.disasters;
  const all = sim.content.disasters;
  if (all.length === 0) return null;

  const matchesBiome = (d: CompiledDisaster) => ds.biome === "" || d.biomes.includes(ds.biome);
  const pool: CompiledDisaster[] = [];

  if (ds.mode === DisasterMode.Light) {
    for (let i = 0; i < all.length; i++) {
      const d = all[i];
      if ((d.light || LIGHT_PREFERRED_IDS.includes(d.def.id)) && matchesBiome(d)) pool.push(d);
    }
    if (pool.length === 0) {
      for (let i = 0; i < all.length; i++) {
        const d = all[i];
        if (d.light || LIGHT_PREFERRED_IDS.includes(d.def.id)) pool.push(d);
      }
    }
  } else {
    for (let i = 0; i < all.length; i++) {
      if (matchesBiome(all[i])) pool.push(all[i]);
    }
  }
  if (pool.length === 0) {
    for (let i = 0; i < all.length; i++) pool.push(all[i]);
  }

  let totalWeight = 0;
  for (let i = 0; i < pool.length; i++) totalWeight += pool[i].weight;
  if (totalWeight <= 0) return pool[0];

  let roll = sim.rngs.disasters.nextRange(0, totalWeight);
  for (let i = 0; i < pool.length; i++) {
    roll -= pool[i].weight;
    if (roll < 0) return pool[i];
  }
  return pool[pool.length - 1];
}

function isHubSafe(sim: Sim, cx: number, cy: number, safeCells: number): boolean {
  const e = sim.world.entities;
  const r2 = safeCells * safeCells;
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.type[id] !== EntityType.Hub) continue;
    const hx = e.posX[id] >> 17;
    const hy = e.posY[id] >> 17;
    const dx = cx - hx;
    const dy = cy - hy;
    if (dx * dx + dy * dy <= r2) return false;
  }
  return true;
}

function pickTarget(sim: Sim, d: CompiledDisaster): void {
  const ds = sim.disasters;
  const w = sim.world.width;
  const h = sim.world.height;
  const rng = sim.rngs.disasters;
  const marginX = Math.min(16, Math.trunc(w / 4));
  const marginY = Math.min(16, Math.trunc(h / 4));
  const spanX = Math.max(1, w - marginX * 2);
  const spanY = Math.max(1, h - marginY * 2);

  let cx = w >> 1;
  let cy = h >> 1;
  for (let attempt = 0; attempt < 8; attempt++) {
    const tx = marginX + rng.nextRange(0, spanX);
    const ty = marginY + rng.nextRange(0, spanY);
    if (isHubSafe(sim, tx, ty, d.hubSafeRadiusCells)) {
      cx = tx;
      cy = ty;
      break;
    }
  }

  let hasLine = false;
  let lineLenCells = 24;
  for (let i = 0; i < d.effects.length; i++) {
    const sh = d.effects[i].shape;
    if (sh.kind === "line") {
      hasLine = true;
      lineLenCells = Math.max(4, Math.trunc(sh.lengthM / 2));
      break;
    }
  }
  let cx2 = cx;
  let cy2 = cy;
  if (hasLine) {
    const dir = rng.nextRange(0, 8);
    const dxTable = [1, 1, 0, -1, -1, -1, 0, 1];
    const dyTable = [0, 1, 1, 1, 0, -1, -1, -1];
    const half = Math.max(2, lineLenCells >> 1);
    const x1 = cx - dxTable[dir] * half;
    const y1 = cy - dyTable[dir] * half;
    const x2 = cx + dxTable[dir] * half;
    const y2 = cy + dyTable[dir] * half;
    cx = Math.max(1, Math.min(w - 2, x1));
    cy = Math.max(1, Math.min(h - 2, y1));
    cx2 = Math.max(1, Math.min(w - 2, x2));
    cy2 = Math.max(1, Math.min(h - 2, y2));
  }

  ds.cx = cx;
  ds.cy = cy;
  ds.cx2 = cx2;
  ds.cy2 = cy2;
}

export function disastersSystem(sim: Sim): void {
  const ds = sim.disasters;
  if (ds.mode === DisasterMode.Off || sim.content.disasters.length === 0) return;

  if (ds.phase === DisasterPhase.Idle) {
    if (ds.nextTick < 0 || sim.tick < ds.nextTick) return;
    const d = pickCandidate(sim);
    if (!d) return;
    pickTarget(sim, d);
    ds.activeIndex = d.index;
    ds.phase = DisasterPhase.Warning;
    ds.phaseUntil = sim.tick + d.warningTicks;
    sim.events.push({
      type: "disaster",
      phase: "warning",
      disasterId: d.def.id,
      name: d.def.name,
      cx: ds.cx,
      cy: ds.cy,
      radiusM: disasterRadiusM(d),
      warningTicks: d.warningTicks,
      durationTicks: d.durationTicks,
    });
    return;
  }

  const d = sim.content.disasters[ds.activeIndex];
  if (!d) {
    ds.phase = DisasterPhase.Idle;
    ds.activeIndex = -1;
    scheduleNextTick(sim, false);
    return;
  }

  if (ds.phase === DisasterPhase.Warning) {
    if (sim.tick < ds.phaseUntil) return;
    ds.phase = DisasterPhase.Active;
    ds.phaseUntil = sim.tick + Math.max(1, d.durationTicks);
    if (sim.peCount + d.effects.length <= MAX_PENDING_EFFECTS) {
      for (let k = 0; k < d.effects.length; k++) {
        const i = sim.peCount++;
        sim.peTick[i] = sim.tick + (d.effects[k].delayTicks ?? 0);
        sim.pePlayer[i] = NEUTRAL_PLAYER;
        sim.pePower[i] = -1 - d.index;
        sim.peEffect[i] = k;
        sim.peCoords[i * 4] = ds.cx;
        sim.peCoords[i * 4 + 1] = ds.cy;
        sim.peCoords[i * 4 + 2] = ds.cx2;
        sim.peCoords[i * 4 + 3] = ds.cy2;
        sim.peStep[i] = 0;
        sim.peData[i] = 0;
      }
    }
    sim.events.push({
      type: "disaster",
      phase: "active",
      disasterId: d.def.id,
      name: d.def.name,
      cx: ds.cx,
      cy: ds.cy,
      radiusM: disasterRadiusM(d),
      warningTicks: d.warningTicks,
      durationTicks: d.durationTicks,
    });
    return;
  }

  if (ds.phase === DisasterPhase.Active && sim.tick >= ds.phaseUntil) {
    sim.events.push({
      type: "disaster",
      phase: "ended",
      disasterId: d.def.id,
      name: d.def.name,
      cx: ds.cx,
      cy: ds.cy,
      radiusM: disasterRadiusM(d),
      warningTicks: d.warningTicks,
      durationTicks: d.durationTicks,
    });
    ds.phase = DisasterPhase.Idle;
    ds.activeIndex = -1;
    scheduleNextTick(sim, false);
  }
}
