/**
 * Shots in flight. A weapon that fires only launches: damage, splash and craters happen when the shot lands.
 *
 * Direct fire follows its target and cannot be dodged. A lobbed shell (artillery) is aimed at the ground where
 * the target stood, so whoever walks away in time is missed.
 *
 * The pool is a list in launch order; shots that land on the same tick land in that order. Every column is hashed
 * and saved, so adding one is a SIM_VERSION bump.
 */
import { length } from "@faultline/fixed";
import {
  CELL_POS_SHIFT,
  CONCUSSIVE_SLOW_PCT,
  CONCUSSIVE_SLOW_TICKS,
  CORRODED_DAMAGE_BONUS_PCT,
  CORRODED_TICKS,
  ENTRENCH_DAMAGE_REDUCTION_PCT,
  GRID_SHIFT,
  MAX_PROJECTILES,
  NEUTRAL_PLAYER,
  SPLASH_EDGE_PCT,
  STATUS_SLOTS,
  STRUCTURE_RADIUS_Q16,
  UNIT_RADIUS_Q16,
} from "./constants.ts";
import { EntityType, NO_ENTITY, StatusSlot } from "./entities.ts";
import { ArmorClass, UnitFlag } from "./game-content.ts";
import { cellsInSquare } from "./heightfield.ts";
import type { Sim } from "./sim.ts";
import { breakCrystals, damageEntity, grantUnitXp, isEntrenched } from "./systems.ts";
import { applyTerraform } from "./terraform.ts";
import { TerrainType } from "./terrain.ts";

export const ShotFlag = {
  /** Aimed at the ground, not at the target. */
  Lobbed: 1,
  /** Fired by a unit (def is a unit index), not by a structure. */
  ByUnit: 2,
  /** Aimed at something in the air: it bursts there and hurts nothing on the ground. */
  Air: 4,
  Crater: 8,
  Concussive: 16,
  Corrosive: 32,
} as const;

const EXPLOSIVE = 1;

/** One column per fact about a shot, `count` entries in use. */
export class ProjectilePool {
  count = 0;
  /** Where it left from and where it is going, Q16.16 m. */
  readonly x0 = new Int32Array(MAX_PROJECTILES);
  readonly y0 = new Int32Array(MAX_PROJECTILES);
  readonly x1 = new Int32Array(MAX_PROJECTILES);
  readonly y1 = new Int32Array(MAX_PROJECTILES);
  /** Tick it lands on. */
  readonly land = new Int32Array(MAX_PROJECTILES);
  readonly source = new Uint16Array(MAX_PROJECTILES);
  readonly sourceGen = new Uint16Array(MAX_PROJECTILES);
  readonly target = new Uint16Array(MAX_PROJECTILES);
  readonly targetGen = new Uint16Array(MAX_PROJECTILES);
  readonly owner = new Uint8Array(MAX_PROJECTILES);
  readonly def = new Uint16Array(MAX_PROJECTILES);
  readonly flags = new Uint8Array(MAX_PROJECTILES);
  /** Weapon damage and what the shooter added to it as it fired. */
  readonly damage = new Int32Array(MAX_PROJECTILES);
  readonly damageType = new Uint8Array(MAX_PROJECTILES);
  readonly buffPct = new Int32Array(MAX_PROJECTILES);
  readonly vetRank = new Uint8Array(MAX_PROJECTILES);
  readonly structurePct = new Int32Array(MAX_PROJECTILES);
  /** Height level the shooter stood on. */
  readonly fromHeight = new Uint8Array(MAX_PROJECTILES);
  /** Splash radius, Q16.16 m; 0 hits the target alone. */
  readonly splash = new Int32Array(MAX_PROJECTILES);

  /** Every column, in a fixed order (state hash, snapshot, dump). */
  columns(): { name: string; data: Int32Array | Uint16Array | Uint8Array }[] {
    return [
      { name: "x0", data: this.x0 },
      { name: "y0", data: this.y0 },
      { name: "x1", data: this.x1 },
      { name: "y1", data: this.y1 },
      { name: "land", data: this.land },
      { name: "source", data: this.source },
      { name: "sourceGen", data: this.sourceGen },
      { name: "target", data: this.target },
      { name: "targetGen", data: this.targetGen },
      { name: "owner", data: this.owner },
      { name: "def", data: this.def },
      { name: "flags", data: this.flags },
      { name: "damage", data: this.damage },
      { name: "damageType", data: this.damageType },
      { name: "buffPct", data: this.buffPct },
      { name: "vetRank", data: this.vetRank },
      { name: "structurePct", data: this.structurePct },
      { name: "fromHeight", data: this.fromHeight },
      { name: "splash", data: this.splash },
    ];
  }
}

/** Ground units standing in forest are in cover against weapons. Aircraft and structures are not. */
function inForestCover(sim: Sim, id: number): boolean {
  const e = sim.world.entities;
  if ((sim.content.uFlags[e.def[id]] & UnitFlag.Flying) !== 0) return false;
  return sim.world.terrain[cellAt(sim, e.posX[id], e.posY[id])] === TerrainType.Forest;
}

function cellAt(sim: Sim, x: number, y: number): number {
  return (y >> CELL_POS_SHIFT) * sim.world.width + (x >> CELL_POS_SHIFT);
}

function isAirUnit(sim: Sim, id: number): boolean {
  const e = sim.world.entities;
  return e.isUnit(id) && (sim.content.uFlags[e.def[id]] & UnitFlag.Flying) !== 0;
}

/**
 * Launches a shot from `id` at `t`. Attacker-side bonuses are fixed here; armour, cover and high ground are the
 * victim's, and are read when it lands.
 */
export function launch(
  sim: Sim,
  id: number,
  t: number,
  damage: number,
  damageType: number,
  speed: number,
  splash: number,
  lobbed: boolean,
): void {
  const e = sim.world.entities;
  const c = sim.content;
  const s = sim.shots;
  const isUnit = e.isUnit(id);
  // With the pool full the newest shot lands at once rather than not at all.
  const full = s.count >= MAX_PROJECTILES;
  const i = full ? MAX_PROJECTILES - 1 : s.count++;
  if (full) land(sim, i);
  const x0 = e.posX[id];
  const y0 = e.posY[id];
  const x1 = e.posX[t];
  const y1 = e.posY[t];
  const dist = length(x1 - x0, y1 - y0);
  let flight = Math.max(1, Math.trunc((dist + speed - 1) / speed));
  if (lobbed) flight = Math.max(flight, c.lobbedMinTicks);
  const air = isAirUnit(sim, t);
  const uFlags = isUnit ? c.uFlags[e.def[id]] : 0;
  const crater = !air && (uFlags & UnitFlag.MakesCraters) !== 0;
  const concussive = (uFlags & UnitFlag.Concussive) !== 0;
  const corrosive = (uFlags & UnitFlag.Corrosive) !== 0;
  const base = id * STATUS_SLOTS;
  const leader = e.owner[id] < sim.config.players ? sim.players.leader[e.owner[id]] : -1;
  s.x0[i] = x0;
  s.y0[i] = y0;
  s.x1[i] = x1;
  s.y1[i] = y1;
  s.land[i] = sim.tick + flight;
  s.source[i] = id;
  s.sourceGen[i] = e.gen[id];
  s.target[i] = t;
  s.targetGen[i] = e.gen[t];
  s.owner[i] = e.owner[id];
  s.def[i] = e.def[id];
  s.flags[i] =
    (lobbed ? ShotFlag.Lobbed : 0) |
    (isUnit ? ShotFlag.ByUnit : 0) |
    (air ? ShotFlag.Air : 0) |
    (crater ? ShotFlag.Crater : 0) |
    (concussive ? ShotFlag.Concussive : 0) |
    (corrosive ? ShotFlag.Corrosive : 0);
  s.damage[i] = damage;
  s.damageType[i] = damageType;
  s.buffPct[i] =
    isUnit && e.statusUntil[base + StatusSlot.DamageBuff] > sim.tick ? e.statusMag[base + StatusSlot.DamageBuff] : 0;
  s.vetRank[i] = isUnit ? e.vetRank[id] : 0;
  s.structurePct[i] = damageType === EXPLOSIVE && leader >= 0 ? c.lExplosiveStructurePct[leader] : 0;
  s.fromHeight[i] = sim.world.heights[cellAt(sim, x0, y0)];
  s.splash[i] = splash;
  sim.events.push({
    type: "shot",
    attacker: id,
    attackerType: e.type[id],
    def: e.def[id],
    player: e.owner[id],
    x: x0,
    y: y0,
    toX: x1,
    toY: y1,
    target: t,
    lobbed,
    flightTicks: flight,
  });
}

/** What shot `i` does to entity `t`, at `share` percent of a direct hit. Returns the XP it is worth. */
function hit(sim: Sim, i: number, t: number, share: number): number {
  const e = sim.world.entities;
  const c = sim.content;
  const s = sim.shots;
  const unit = e.isUnit(t);
  const neutral = e.team[t] === NEUTRAL_PLAYER;
  const armor = unit ? c.uArmor[e.def[t]] : ArmorClass.Structure;
  const dtype = s.damageType[i];
  let d = Math.trunc((s.damage[i] * c.matrix[dtype * 4 + armor]) / 100);
  if (s.buffPct[i] > 0) d += Math.trunc((d * s.buffPct[i]) / 100);
  if (s.vetRank[i] > 0) d += Math.trunc((d * s.vetRank[i] * 10) / 100);
  if (armor === ArmorClass.Structure) d += Math.trunc((d * s.structurePct[i]) / 100);
  d = Math.trunc((d * share) / 100);
  // Terrain takes its share of what is left, one after the other: high ground, then forest cover.
  if (s.fromHeight[i] < sim.world.heights[cellAt(sim, e.posX[t], e.posY[t])])
    d -= Math.trunc((d * c.hgDamageReductionPct) / 100);
  if (unit && inForestCover(sim, t)) d -= Math.trunc((d * c.forestCoverPct) / 100);
  if (unit && e.burrowed[t] !== 0) d -= Math.trunc((d * 20) / 100);
  if (unit && isEntrenched(sim, t)) d -= Math.trunc((d * ENTRENCH_DAMAGE_REDUCTION_PCT) / 100);
  if (e.statusUntil[t * STATUS_SLOTS + StatusSlot.Corroded] > sim.tick)
    d += Math.trunc((d * CORRODED_DAMAGE_BONUS_PCT) / 100);
  const dealt = Math.max(d, 1);
  const byUnit = (s.flags[i] & ShotFlag.ByUnit) !== 0;
  damageEntity(sim, t, dealt, s.owner[i], dtype, byUnit ? s.def[i] : -1);
  if (!neutral && e.alive[t]) {
    const flags = s.flags[i];
    if ((flags & ShotFlag.Concussive) !== 0 && unit && !isAirUnit(sim, t)) {
      const slowSlot = t * STATUS_SLOTS + StatusSlot.Slow;
      const until = sim.tick + CONCUSSIVE_SLOW_TICKS;
      if (e.statusUntil[slowSlot] > sim.tick) {
        if (e.statusUntil[slowSlot] < until) e.statusUntil[slowSlot] = until;
        if (e.statusMag[slowSlot] < CONCUSSIVE_SLOW_PCT) e.statusMag[slowSlot] = CONCUSSIVE_SLOW_PCT;
      } else {
        e.statusUntil[slowSlot] = until;
        e.statusMag[slowSlot] = CONCUSSIVE_SLOW_PCT;
      }
    }
    if ((flags & ShotFlag.Corrosive) !== 0) {
      const corrSlot = t * STATUS_SLOTS + StatusSlot.Corroded;
      const until = sim.tick + CORRODED_TICKS;
      if (e.statusUntil[corrSlot] < until) e.statusUntil[corrSlot] = until;
      e.statusMag[corrSlot] = CORRODED_DAMAGE_BONUS_PCT;
    }
  }
  if (neutral) return 0;
  return dealt + (e.alive[t] ? 0 : 100);
}

/** Scratch for one burst, so that victims are hit in ascending id order. */
const caught: number[] = [];

/** Entities a burst at (x, y) reaches: enemies of the shooter's team in its layer (ground or air). */
function burstVictims(sim: Sim, i: number, x: number, y: number, team: number): void {
  const e = sim.world.entities;
  const g = sim.grid;
  const s = sim.shots;
  const radius = s.splash[i];
  const air = (s.flags[i] & ShotFlag.Air) !== 0;
  const reach = radius + STRUCTURE_RADIUS_Q16;
  const bx0 = Math.max(0, (x - reach) >> GRID_SHIFT);
  const by0 = Math.max(0, (y - reach) >> GRID_SHIFT);
  const bx1 = Math.min(g.bx - 1, (x + reach) >> GRID_SHIFT);
  const by1 = Math.min(g.by - 1, (y + reach) >> GRID_SHIFT);
  caught.length = 0;
  for (let by = by0; by <= by1; by++)
    for (let bx = bx0; bx <= bx1; bx++)
      for (let j = g.head[by * g.bx + bx]; j >= 0; j = g.next[j]) {
        if (!e.alive[j] || e.team[j] === team || e.team[j] === NEUTRAL_PLAYER || isAirUnit(sim, j) !== air) continue;
        const r = radius + (e.isUnit(j) ? UNIT_RADIUS_Q16 : STRUCTURE_RADIUS_Q16);
        const dx = e.posX[j] - x;
        const dy = e.posY[j] - y;
        if (dx * dx + dy * dy <= r * r) caught.push(j);
      }
  caught.sort((a, b) => a - b);
}

/** Shot `i` arrives. */
function land(sim: Sim, i: number): void {
  const w = sim.world;
  const e = w.entities;
  const s = sim.shots;
  const flags = s.flags[i];
  const lobbed = (flags & ShotFlag.Lobbed) !== 0;
  const x = s.x1[i];
  const y = s.y1[i];
  const radius = s.splash[i];
  const owner = s.owner[i];
  const team = owner < sim.config.players ? sim.players.team[owner] : NEUTRAL_PLAYER;
  const t = s.target[i];
  const targetThere = t !== NO_ENTITY && e.alive[t] === 1 && e.gen[t] === s.targetGen[i];
  sim.events.push({
    type: "impact",
    attackerType: (flags & ShotFlag.ByUnit) !== 0 ? EntityType.Unit : EntityType.Building,
    def: s.def[i],
    player: owner,
    x,
    y,
    air: (flags & ShotFlag.Air) !== 0,
    lobbed,
  });
  let xp = 0;
  if (radius === 0) {
    if (targetThere) xp += hit(sim, i, t, 100);
  } else {
    burstVictims(sim, i, x, y, team);
    // Direct fire always gets its target; a shell only what is under it, though that may be neutral.
    if (targetThere && !lobbed) xp += hit(sim, i, t, 100);
    else if (targetThere && e.team[t] === NEUTRAL_PLAYER) {
      const dx = e.posX[t] - x;
      const dy = e.posY[t] - y;
      const r = radius + STRUCTURE_RADIUS_Q16;
      if (dx * dx + dy * dy <= r * r) xp += hit(sim, i, t, 100);
    }
    for (const j of caught) {
      // A hub that fell took its buildings with it.
      if (!e.alive[j] || (!lobbed && j === t)) continue;
      let share = SPLASH_EDGE_PCT;
      if (lobbed) {
        const r = (radius >> 1) + (e.isUnit(j) ? UNIT_RADIUS_Q16 : STRUCTURE_RADIUS_Q16);
        const dx = e.posX[j] - x;
        const dy = e.posY[j] - y;
        if (dx * dx + dy * dy <= r * r) share = 100;
      }
      xp += hit(sim, i, j, share);
    }
  }
  const src = s.source[i];
  if (xp > 0 && (flags & ShotFlag.ByUnit) !== 0 && e.alive[src] === 1 && e.gen[src] === s.sourceGen[i])
    grantUnitXp(sim, src, xp);
  if ((flags & ShotFlag.Crater) !== 0 && sim.rngs.combat.chance(1, 4)) {
    const cell = cellAt(sim, x, y);
    applyTerraform(w, [cell], -1, { player: NEUTRAL_PLAYER, charge: false });
    // A shell that lands beside crystal shatters it: nothing can stand on the crystal itself.
    breakCrystals(sim, cellsInSquare(w, cell % w.width, (cell / w.width) | 0, 1), owner);
  }
}

/** Moves every shot on by a tick and lands those that are due. */
export function projectilesLand(sim: Sim): void {
  const e = sim.world.entities;
  const s = sim.shots;
  const cols = s.columns();
  const n = s.count;
  let kept = 0;
  for (let i = 0; i < n; i++) {
    const t = s.target[i];
    if ((s.flags[i] & ShotFlag.Lobbed) === 0 && e.alive[t] === 1 && e.gen[t] === s.targetGen[i]) {
      s.x1[i] = e.posX[t];
      s.y1[i] = e.posY[t];
    }
    if (s.land[i] <= sim.tick) {
      land(sim, i);
      continue;
    }
    if (kept !== i) for (const { data } of cols) data[kept] = data[i];
    kept++;
  }
  s.count = kept;
}
