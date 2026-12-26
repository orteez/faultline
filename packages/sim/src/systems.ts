/**
 * Gameplay systems. Each is a free function over the Sim's typed arrays, run in the fixed
 * order documented in sim.ts. Hot loops allocate nothing; power effects (rare, event-like)
 * may allocate cell lists.
 *
 * Arithmetic: positions are Q16.16 metres (< 2^26 on a 512-cell map), so squared distances
 * (< 2^52) and products like dx·speed (< 2^42) are exact in float64; every division is
 * truncated with Math.trunc. That keeps results identical on every engine (ADR-0004).
 */

import type { Effect, Shape } from "@faultline/content";
import { isqrt, length, mix32 } from "@faultline/fixed";
import {
  BIO_REGEN_DELAY_TICKS,
  BIO_REGEN_MIN_HP,
  BIO_REGEN_PCT,
  CELL_POS_SHIFT,
  CHUNK_SHIFT,
  DOZER_INTERRUPT_TICKS,
  ENTRENCH_RANGE_BONUS_Q16,
  ENTRENCH_TICKS,
  FIELD_REPAIR_HP,
  FIELD_REPAIR_RANGE_Q16,
  GRID_SHIFT,
  MAX_HEIGHT,
  NEUTRAL_PLAYER,
  PROD_QUEUE_MAX,
  SLOTS_PER_HUB,
  STATUS_SLOTS,
  SUPPLY_CAP,
  SWEEP_STEP_TICKS,
  UNIT_RADIUS_Q16,
} from "./constants.ts";
import { EntityType, NO_ENTITY, Order, StatusSlot } from "./entities.ts";
import { ArmorClass, TargetMask, UnitFlag } from "./game-content.ts";
import { cellsInSquare, chunkOfCell, edgePassable } from "./heightfield.ts";
import { moveClassOfArmor } from "./pathing/classes.ts";
import { DIR_X, DIR_Y } from "./pathing/local.ts";
import { launch, projectilesLand } from "./projectiles.ts";
import { NO_REGION } from "./regions.ts";
import { shapeCells } from "./shapes.ts";
import type { Sim } from "./sim.ts";
import { applyTerraform } from "./terraform.ts";
import { CellFlag, isBlockingTerrain, TERRAIN_NAMES, TerrainType } from "./terrain.ts";

/** Structures are a lower-priority target than units at equal distance (≈ 16 m handicap). */
const STRUCTURE_PENALTY = (16 * 65536) ** 2;
const STUCK_LIMIT = 40;

function cellOf(sim: Sim, id: number): number {
  const e = sim.world.entities;
  return (e.posY[id] >> CELL_POS_SHIFT) * sim.world.width + (e.posX[id] >> CELL_POS_SHIFT);
}

function statusActive(sim: Sim, id: number, slot: number): boolean {
  return sim.world.entities.statusUntil[id * STATUS_SLOTS + slot] > sim.tick;
}

/** True when `id` is a stationary, unstunned Vanguard `entrench` unit that has stood still for at least `ENTRENCH_TICKS`. */
export function isEntrenched(sim: Sim, id: number): boolean {
  const e = sim.world.entities;
  return (
    e.isUnit(id) &&
    (sim.content.uFlags[e.def[id]] & UnitFlag.Entrench) !== 0 &&
    e.moving[id] === 0 &&
    e.statusUntil[id * STATUS_SLOTS + StatusSlot.Stun] <= sim.tick &&
    e.stillTicks[id] >= ENTRENCH_TICKS
  );
}

function addSupply(sim: Sim, p: number, amount: number): void {
  const s = sim.world.supply;
  const next = s[p] + amount;
  s[p] = Math.min(next, SUPPLY_CAP);
  sim.stats.supplyEarned[p] += amount;
}

// ------------------------------------------------------------------ crystals

/** Pays `player` for crystal broken at (cx, cy). Nobody is paid for what a disaster or an expiry breaks. */
function payBounty(sim: Sim, player: number, supply: number, cx: number, cy: number): void {
  if (player < 0 || player >= sim.config.players || supply <= 0) return;
  addSupply(sim, player, supply * 65536);
  sim.stats.supplyFromCrystals[player] += supply;
  sim.events.push({ type: "bounty", player, amount: supply, cx, cy });
}

/**
 * Shatters the crystal cells among `cells` into open ground and pays `player` once for the lot. A cell pays only
 * while it is still crystal, so nothing is paid twice.
 */
export function breakCrystals(sim: Sim, cells: readonly number[], player: number): void {
  const w = sim.world;
  const broken = cells.filter((c) => w.terrain[c] === TerrainType.Crystal);
  if (broken.length === 0) return;
  writeTerrain(sim, Int32Array.from(broken), null, TerrainType.Grass);
  const at = broken[broken.length >> 1];
  payBounty(sim, player, broken.length * sim.content.crystalCellSupply, at % w.width, (at / w.width) | 0);
}

// ------------------------------------------------------------------ lifecycle

/** Applies a structure's completion effects (pop, power, anchor zones, LP rate). */
export function completeStructure(sim: Sim, id: number): void {
  const e = sim.world.entities;
  const c = sim.content;
  const P = sim.players;
  const b = e.def[id];
  const p = e.owner[id];
  e.buildLeft[id] = 0;
  const cx = e.posX[id] >> CELL_POS_SHIFT;
  const cy = e.posY[id] >> CELL_POS_SHIFT;
  if (e.type[id] === EntityType.Hub) {
    for (const cell of cellsInSquare(sim.world, cx, cy, 1)) sim.world.flags[cell] |= CellFlag.Footprint;
    if (p < sim.config.players) sim.world.addAnchorZone(cx, cy, c.bAnchorCells[b] || c.anchorCells, p);
    return;
  }
  if (p < sim.config.players) {
    P.power[p] += c.bPowerTier[b];
    P.popCap[p] += c.bPopCap[b];
    P.lpRateBonusPct[p] += c.bLpRatePct[b];
    if (c.bAnchorCells[b] > 0) sim.world.addAnchorZone(cx, cy, c.bAnchorCells[b], p);
  }
}

/** Removes an entity with all bookkeeping. `killer` = player credited, or -1. */
export function removeEntity(sim: Sim, id: number, killer: number): void {
  const e = sim.world.entities;
  if (!e.isAlive(id)) return;
  const c = sim.content;
  const P = sim.players;
  const S = sim.stats;
  const p = e.owner[id];
  const def = e.def[id];
  // A neutral entity is nobody's kill: it counts for no statistic and no leader points.
  const credit =
    killer >= 0 && killer < sim.config.players && e.team[id] !== NEUTRAL_PLAYER && P.team[killer] !== e.team[id];
  // The player whose damage takes a core to 0 gets it: hits land one at a time, in a fixed order.
  if (e.type[id] === EntityType.Building && def === c.crystalCoreDef)
    payBounty(sim, killer, c.crystalCoreSupply, e.posX[id] >> CELL_POS_SHIFT, e.posY[id] >> CELL_POS_SHIFT);
  let value = 0;
  if (e.isUnit(id)) {
    if (p < sim.config.players) {
      P.popUsed[p] -= c.uPop[def];
      S.unitsLost[p * S.nUnits + def]++;
    }
    value = c.uCost[def];
  } else {
    if (p < sim.config.players) {
      P.structures[p]--;
      S.buildingsLost[p * S.nBuildings + def]++;
      for (let k = 0; k < e.prodLen[id]; k++) P.popUsed[p] -= c.uPop[e.prodQueue[id * PROD_QUEUE_MAX + k]];
      if (e.buildLeft[id] === 0 && e.type[id] === EntityType.Building) {
        P.power[p] -= c.bPowerTier[def];
        P.popCap[p] -= c.bPopCap[def];
        P.lpRateBonusPct[p] -= c.bLpRatePct[def];
      }
    }
    value = c.bCost[def];
    const node = e.node[id];
    if (node >= 0 && sim.nodeUser[node] === id) sim.nodeUser[node] = NO_ENTITY;
    const partner = e.linkEntity[id];
    if (partner !== NO_ENTITY) {
      if (e.isAlive(partner) && e.linkEntity[partner] === id) e.linkEntity[partner] = NO_ENTITY;
      e.linkEntity[id] = NO_ENTITY;
    }
    const parent = e.parent[id];
    if (parent !== NO_ENTITY && sim.sockets[parent * SLOTS_PER_HUB + e.slot[id]] === id)
      sim.sockets[parent * SLOTS_PER_HUB + e.slot[id]] = NO_ENTITY;
    if (e.type[id] === EntityType.Hub) {
      if (p < sim.config.players) P.hubs[p]--;
      for (let i = 0; i < sim.padHub.length; i++) if (sim.padHub[i] === id) sim.padHub[i] = NO_ENTITY;
      e.destroy(id); // destroy first so children don't recurse into it
      for (let s = 0; s < SLOTS_PER_HUB; s++) {
        const child = sim.sockets[id * SLOTS_PER_HUB + s];
        sim.sockets[id * SLOTS_PER_HUB + s] = NO_ENTITY;
        if (child !== NO_ENTITY && e.alive[child] && e.parent[child] === id) removeEntity(sim, child, killer);
      }
      if (credit) {
        S.kills[killer]++;
        grantKillLp(sim, killer, value);
      }
      return;
    }
  }
  e.destroy(id);
  if (credit) {
    S.kills[killer]++;
    grantKillLp(sim, killer, value);
  }
}

function grantKillLp(sim: Sim, p: number, value: number): void {
  const P = sim.players;
  const per = Math.max(1, sim.content.tuning.lpPerKillSupply);
  P.lpKill[p] += value;
  while (P.lpKill[p] >= per) {
    P.lpKill[p] -= per;
    P.lp[p]++;
  }
}

const VET_THRESHOLDS: readonly [number, number, number] = [200, 500, 1000];
const TUNNEL_RADIUS_SQ = (4 * 65536) ** 2;

export function grantUnitXp(sim: Sim, id: number, baseXp: number): void {
  const e = sim.world.entities;
  const c = sim.content;
  const p = e.owner[id];
  const leader = p < sim.config.players ? sim.players.leader[p] : -1;
  const bonusPct = leader >= 0 ? c.lVeterancyRatePct[leader] : 0;
  const gain = Math.trunc((baseXp * (100 + bonusPct)) / 100);
  if (gain <= 0) return;
  const nextXp = Math.min(65535, e.xp[id] + gain);
  e.xp[id] = nextXp;
  let rank = e.vetRank[id];
  while (rank < 3 && nextXp >= VET_THRESHOLDS[rank]) {
    rank++;
    const hpBoost = Math.trunc(c.uHp[e.def[id]] / 10);
    e.maxHp[id] += hpBoost;
    e.hp[id] = Math.min(e.maxHp[id], e.hp[id] + hpBoost);
  }
  e.vetRank[id] = rank;
}

/** Deals `dmg` to `t`. dtype -1 = leader power damage. Kills at hp ≤ 0. */
export function damageEntity(sim: Sim, t: number, dmg: number, attacker: number, dtype: number, unitDef: number): void {
  const e = sim.world.entities;
  e.hp[t] -= dmg;
  e.lastHit[t] = sim.tick;
  const S = sim.stats;
  if (attacker >= 0 && attacker < sim.config.players && e.team[t] !== NEUTRAL_PLAYER) {
    if (dtype >= 0) S.damageByType[attacker * 4 + dtype] += dmg;
    else S.damageByPowers[attacker] += dmg;
    if (unitDef >= 0) S.damageByUnit[attacker * S.nUnits + unitDef] += dmg;
    if (S.firstFightTick < 0) S.firstFightTick = sim.tick;
  }
  if (e.hp[t] <= 0) removeEntity(sim, t, attacker);
}

// ------------------------------------------------------------------ structures + economy

export function structuresSystem(sim: Sim): void {
  const e = sim.world.entities;
  const c = sim.content;
  const S = sim.stats;
  const tick = sim.tick;
  const hw = e.highWater;
  for (let id = 0; id < hw; id++) {
    if (!e.alive[id]) continue;
    if (e.expire[id] !== 0 && tick >= e.expire[id]) {
      removeEntity(sim, id, -1);
      continue;
    }
    const type = e.type[id];
    if (type !== EntityType.Building && type !== EntityType.Hub) continue;
    const p = e.owner[id];
    if (e.buildLeft[id] > 0) {
      if (--e.buildLeft[id] === 0) {
        completeStructure(sim, id);
        S.buildingsBuilt[p * S.nBuildings + e.def[id]]++;
      }
      continue;
    }
    e.ageTicks[id]++;
    if (type === EntityType.Building && e.def[id] === c.tunnelDef && tick % 10 === 0) {
      const partner = e.linkEntity[id];
      if (partner !== NO_ENTITY && e.isAlive(partner) && e.buildLeft[partner] === 0) {
        const tx = e.posX[id];
        const ty = e.posY[id];
        const px = e.posX[partner];
        const py = e.posY[partner];
        const pCell = cellOf(sim, partner);
        if (!isBlockingTerrain(sim.world.terrain[pCell])) {
          const myTeam = e.team[id];
          for (let uid = 0; uid < hw; uid++) {
            if (!e.alive[uid] || !e.isUnit(uid) || e.team[uid] !== myTeam || !e.moving[uid]) continue;
            if ((c.uFlags[e.def[uid]] & UnitFlag.Flying) !== 0) continue;
            const dux = e.posX[uid] - tx;
            const duy = e.posY[uid] - ty;
            if (dux * dux + duy * duy > TUNNEL_RADIUS_SQ) continue;
            const gdxA = e.targetX[uid] - tx;
            const gdyA = e.targetY[uid] - ty;
            const gdxB = e.targetX[uid] - px;
            const gdyB = e.targetY[uid] - py;
            if (gdxB * gdxB + gdyB * gdyB < gdxA * gdxA + gdyA * gdyA) {
              e.posX[uid] = px;
              e.posY[uid] = py;
            }
          }
        }
      }
    }
    const node = e.node[id];
    if (node >= 0) {
      const left = sim.nodeLeft[node];
      if (left > 0) {
        const inc = c.bIncome[e.def[id]];
        const amt = Math.min(inc, left);
        sim.nodeLeft[node] = left - amt;
        addSupply(sim, p, amt);
      }
    }
    if (e.prodLen[id] > 0) {
      const q = id * PROD_QUEUE_MAX;
      const u = e.prodQueue[q];
      if (++e.prodProgress[id] >= c.uBuildTicks[u]) {
        const toCentre = e.posY[id] < sim.world.height * 65536 ? 6 : -6;
        const uid = sim.spawnUnit(u, p, e.posX[id], e.posY[id] + toCentre * 65536);
        if (uid === NO_ENTITY) continue; // full: retry next tick
        S.unitsBuilt[p * S.nUnits + u]++;
        const len = e.prodLen[id] - 1;
        for (let k = 0; k < len; k++) e.prodQueue[q + k] = e.prodQueue[q + k + 1];
        e.prodLen[id] = len;
        e.prodProgress[id] = 0;
      }
    }
  }
}

export function economySystem(sim: Sim): void {
  const inc = sim.content.baseIncome;
  for (let p = 0; p < sim.config.players; p++) if (sim.players.hubs[p] > 0) addSupply(sim, p, inc);
}

// ------------------------------------------------------------------ combat

/** Records where unit `id` last saw its target `t`. */
function rememberTarget(sim: Sim, id: number, t: number): void {
  const e = sim.world.entities;
  e.seenX[id] = e.posX[t] >> CELL_POS_SHIFT;
  e.seenY[id] = e.posY[t] >> CELL_POS_SHIFT;
}

/**
 * Fog (ADR-0033): drops a target the team can no longer see. A unit walks to the cell it last
 * saw the target in and goes idle there. Returns true when the target was dropped.
 */
function loseHiddenTarget(sim: Sim, id: number, t: number, isUnit: boolean): boolean {
  const e = sim.world.entities;
  if (sim.canSeeEntity(e.team[id], t)) {
    if (isUnit) rememberTarget(sim, id, t);
    return false;
  }
  e.target[id] = NO_ENTITY;
  e.engaged[id] = 0;
  if (isUnit) {
    e.targetX[id] = e.seenX[id] * 2 * 65536 + 65536;
    e.targetY[id] = e.seenY[id] * 2 * 65536 + 65536;
    e.moving[id] = 1;
    e.stillTicks[id] = 0;
    e.stuck[id] = 0;
    // An explicit Attack becomes a plain Move; AttackMove and Idle already settle to Idle on arrival.
    if (e.order[id] === Order.Attack) e.order[id] = Order.Move;
  }
  return true;
}

function acquire(sim: Sim, id: number, radius: number, mask: number): number {
  const e = sim.world.entities;
  const g = sim.grid;
  const c = sim.content;
  const x = e.posX[id];
  const y = e.posY[id];
  const myTeam = e.team[id];
  const enemyBits = ~(1 << myTeam) & 0xff;
  const bx0 = Math.max(0, (x - radius) >> GRID_SHIFT);
  const by0 = Math.max(0, (y - radius) >> GRID_SHIFT);
  const bx1 = Math.min(g.bx - 1, (x + radius) >> GRID_SHIFT);
  const by1 = Math.min(g.by - 1, (y + radius) >> GRID_SHIFT);
  const r2 = radius * radius;
  const fog = sim.vis.enabled;
  let best = NO_ENTITY;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let by = by0; by <= by1; by++) {
    for (let bx = bx0; bx <= bx1; bx++) {
      const b = by * g.bx + bx;
      if ((g.teams[b] & enemyBits) === 0) continue;
      for (let j = g.head[b]; j >= 0; j = g.next[j]) {
        // Neutral things (crystal cores) are only ever attacked on a player's order.
        if (e.team[j] === myTeam || e.team[j] === NEUTRAL_PLAYER || !e.alive[j]) continue;
        if (fog && !sim.vis.has(myTeam, cellOf(sim, j))) continue;
        let penalty = 0;
        if (e.isUnit(j)) {
          const air = (c.uFlags[e.def[j]] & UnitFlag.Flying) !== 0;
          if (air ? (mask & TargetMask.Air) === 0 : (mask & TargetMask.Ground) === 0) continue;
        } else {
          if ((mask & TargetMask.Ground) === 0) continue;
          penalty = STRUCTURE_PENALTY;
        }
        const dx = e.posX[j] - x;
        const dy = e.posY[j] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 > r2) continue;
        const score = d2 + penalty;
        if (score < bestScore || (score === bestScore && j < best)) {
          bestScore = score;
          best = j;
        }
      }
    }
  }
  return best;
}

export function combatSystem(sim: Sim): void {
  const w = sim.world;
  const e = w.entities;
  const c = sim.content;
  const tick = sim.tick;
  const W = w.width;
  const heights = w.heights;
  sim.grid.rebuild(e);
  projectilesLand(sim);
  const hw = e.highWater;
  for (let id = 0; id < hw; id++) {
    if (!e.alive[id]) continue;
    const type = e.type[id];
    const def = e.def[id];
    let dmg: number;
    let range: number;
    let sight: number;
    let dtype: number;
    let mask: number;
    let atk: number;
    const isUnit = type === EntityType.Unit || type === EntityType.Dozer;
    if (isUnit) {
      dmg = c.uDamage[def];
      if (dmg <= 0) continue;
      const order = e.order[id];
      if (order === Order.Move || order === Order.Terraform) {
        e.engaged[id] = 0;
        continue;
      }
      range = c.uRange[def];
      sight = c.uSight[def];
      dtype = c.uDamageType[def];
      atk = c.uAttackTicks[def];
      const f = c.uFlags[def];
      mask = f & UnitFlag.AntiAirOnly ? TargetMask.Air : f & UnitFlag.NoAir ? TargetMask.Ground : TargetMask.Both;
    } else if (type === EntityType.Building || type === EntityType.Hub) {
      if (e.buildLeft[id] > 0) continue;
      dmg = c.bDamage[def];
      if (dmg <= 0) continue;
      if (type === EntityType.Building && def === c.seedPodDef) {
        dmg += 5 * Math.min(4, Math.trunc(e.ageTicks[id] / 400));
      }
      range = c.bRange[def];
      sight = range + Math.trunc((range * c.hgRangePct) / 100);
      dtype = c.bDamageType[def];
      atk = c.bAttackTicks[def];
      mask = c.bTargets[def];
    } else continue;
    if (statusActive(sim, id, StatusSlot.Stun)) {
      e.engaged[id] = 0;
      continue;
    }
    const base = id * STATUS_SLOTS;
    if (isUnit && isEntrenched(sim, id)) {
      range += ENTRENCH_RANGE_BONUS_Q16;
      if (range > sight) sight = range;
    }
    if (e.statusUntil[base + StatusSlot.RangeBuff] > tick)
      range += Math.trunc((range * e.statusMag[base + StatusSlot.RangeBuff]) / 100);

    let t = e.target[id];
    if (t !== NO_ENTITY && (!e.alive[t] || e.gen[t] !== e.targetGen[id])) {
      t = NO_ENTITY;
      e.target[id] = NO_ENTITY;
      if (e.order[id] === Order.Attack) {
        e.order[id] = Order.Idle;
        e.moving[id] = 0;
      }
    }
    if (t !== NO_ENTITY && sim.vis.enabled && loseHiddenTarget(sim, id, t, isUnit)) continue;
    const order = e.order[id];
    if (t === NO_ENTITY ? ((tick + id) & 3) === 0 : order !== Order.Attack && ((tick + id) & 15) === 0) {
      const found = acquire(sim, id, sight, mask);
      if (found !== NO_ENTITY || order !== Order.Attack) {
        t = found;
        e.target[id] = t;
        if (t !== NO_ENTITY) {
          e.targetGen[id] = e.gen[t];
          if (isUnit && sim.vis.enabled) rememberTarget(sim, id, t);
        }
      }
    }
    if (t === NO_ENTITY) {
      e.engaged[id] = 0;
      if (isUnit && order === Order.AttackMove && e.moving[id] === 0) {
        e.targetX[id] = e.jobX[id] * 2 * 65536 + 65536;
        e.targetY[id] = e.jobY[id] * 2 * 65536 + 65536;
        e.moving[id] = 1;
        e.stillTicks[id] = 0;
      }
      continue;
    }
    const dx = e.posX[t] - e.posX[id];
    const dy = e.posY[t] - e.posY[id];
    const d2 = dx * dx + dy * dy;
    const myH = heights[(e.posY[id] >> CELL_POS_SHIFT) * W + (e.posX[id] >> CELL_POS_SHIFT)];
    const tH = heights[(e.posY[t] >> CELL_POS_SHIFT) * W + (e.posX[t] >> CELL_POS_SHIFT)];
    const eff = myH > tH ? range + Math.trunc((range * c.hgRangePct) / 100) : range;
    if (d2 <= eff * eff) {
      e.engaged[id] = 1;
      if (isUnit) e.moving[id] = 0;
      if (tick < e.cooldown[id]) continue;
      e.cooldown[id] = tick + atk;
      let speed: number;
      let splash = 0;
      let lobbed = false;
      if (isUnit) {
        speed = c.uShotSpeed[def];
        splash = c.uSplash[def];
        lobbed = (c.uFlags[def] & UnitFlag.Lobbed) !== 0;
      } else speed = c.bShotSpeed[def];
      launch(sim, id, t, dmg, dtype, speed, splash, lobbed);
      continue;
    }
    e.engaged[id] = 0;
    if (!isUnit) {
      e.target[id] = NO_ENTITY;
      continue;
    }
    if (order === Order.Idle && d2 > sight * sight * 4) {
      // Idle units give up a chase at 2x sight.
      e.target[id] = NO_ENTITY;
      e.moving[id] = 0;
      continue;
    }
    e.targetX[id] = e.posX[t];
    e.targetY[id] = e.posY[t];
    e.moving[id] = 1;
    e.stillTicks[id] = 0;
  }
}

// ------------------------------------------------------------------ movement

/** Ground step legality between two cells that touch (4- or 8-neighbours). */
function canStep(sim: Sim, a: number, b: number): boolean {
  if (a === b) return true;
  const w = sim.world;
  const W = w.width;
  const ay = (a / W) | 0;
  const by = (b / W) | 0;
  const dxc = b - by * W - (a - ay * W);
  const dyc = by - ay;
  const { heights, terrain, flags } = w;
  if (dxc === 0 || dyc === 0) return edgePassable(heights, terrain, flags, a, b);
  const viaX = a + dxc;
  const viaY = a + dyc * W;
  return (
    (edgePassable(heights, terrain, flags, a, viaX) && edgePassable(heights, terrain, flags, viaX, b)) ||
    (edgePassable(heights, terrain, flags, a, viaY) && edgePassable(heights, terrain, flags, viaY, b))
  );
}

/** Moves unit `id` by (mx, my) if the destination cell is reachable from `from`. */
function tryMove(sim: Sim, id: number, from: number, mx: number, my: number): boolean {
  const e = sim.world.entities;
  const nx = e.posX[id] + mx;
  const ny = e.posY[id] + my;
  const W = sim.world.width;
  if (nx < 0 || ny < 0 || nx >> CELL_POS_SHIFT >= W || ny >> CELL_POS_SHIFT >= sim.world.height) return false;
  if (!canStep(sim, from, (ny >> CELL_POS_SHIFT) * W + (nx >> CELL_POS_SHIFT))) return false;
  e.posX[id] = nx;
  e.posY[id] = ny;
  return true;
}

/** Desired center-to-center distance between units (2r, Q16.16 m). */
const SEP_DIST = UNIT_RADIUS_Q16 * 2;
const SEP_DIST_SQ = SEP_DIST * SEP_DIST;
/** Contact distance for settling against an already-arrived ally (2.5r, slightly > SEP_DIST). */
const ARRIVE_CONTACT_DIST = SEP_DIST + (UNIT_RADIUS_Q16 >> 1);
const ARRIVE_CONTACT_SQ = ARRIVE_CONTACT_DIST * ARRIVE_CONTACT_DIST;
/** Max per-tick relaxation step for post-move separation (0.5 r, Q16.16 m). */
const SEP_MAX_STEP = UNIT_RADIUS_Q16 >> 1;
/** Crowded arrival threshold (stuck increments by 4 when pressed against settled allies). */
const CROWD_ARRIVE_LIMIT = 20;

// Reusable out-tuple for separation query (no per-unit allocations).
let sepOutX = 0;
let sepOutY = 0;
let sepBlockedBySettled = false;

/** Computes fixed-point separation push for unit `id` from neighbours in `sim.sepGrid`. */
function computeSeparation(sim: Sim, id: number, flying: boolean, checkSettled: boolean): void {
  const e = sim.world.entities;
  const g = sim.sepGrid;
  const uFlags = sim.content.uFlags;
  const px = e.posX[id];
  const py = e.posY[id];
  const myTeam = e.team[id];
  const myTx = e.targetX[id];
  const myTy = e.targetY[id];
  const bx = px >> 18; // SEP_GRID_SHIFT
  const by = py >> 18;
  const bx0 = bx > 0 ? bx - 1 : 0;
  const by0 = by > 0 ? by - 1 : 0;
  const bx1 = bx + 1 < g.bx ? bx + 1 : g.bx - 1;
  const by1 = by + 1 < g.by ? by + 1 : g.by - 1;
  let sumX = 0;
  let sumY = 0;
  let settled = false;
  const scanDist = checkSettled ? ARRIVE_CONTACT_DIST : SEP_DIST;
  const scanSq = checkSettled ? ARRIVE_CONTACT_SQ : SEP_DIST_SQ;
  const myGoalDx = myTx - px;
  const myGoalDy = myTy - py;
  const myGoalD2 = checkSettled ? myGoalDx * myGoalDx + myGoalDy * myGoalDy : 0;
  for (let cy = by0; cy <= by1; cy++) {
    const row = cy * g.bx;
    for (let cx = bx0; cx <= bx1; cx++) {
      for (let j = g.head[row + cx]; j >= 0; j = g.next[j]) {
        if (j === id || !e.alive[j]) continue;
        if (((uFlags[e.def[j]] & UnitFlag.Flying) !== 0) !== flying) continue;
        const dx = px - e.posX[j];
        const dy = py - e.posY[j];
        if (dx >= scanDist || dx <= -scanDist || dy >= scanDist || dy <= -scanDist) continue;
        const d2 = dx * dx + dy * dy;
        if (d2 >= scanSq) continue;
        if (d2 < SEP_DIST_SQ) {
          if (d2 === 0) {
            const dir = (id + j) & 7;
            const sign = id < j ? 1 : -1;
            sumX += DIR_X[dir] * (UNIT_RADIUS_Q16 * sign);
            sumY += DIR_Y[dir] * (UNIT_RADIUS_Q16 * sign);
          } else {
            const d = length(dx, dy);
            const pen = SEP_DIST - d;
            sumX += Math.trunc((dx * pen) / d);
            sumY += Math.trunc((dy * pen) / d);
          }
        }
        if (checkSettled && !settled && e.team[j] === myTeam && e.moving[j] === 0 && e.order[j] === Order.Idle) {
          const jdx = myTx - e.posX[j];
          const jdy = myTy - e.posY[j];
          // Settle when touching an idle ally that is closer to (or at) our goal.
          if (jdx * jdx + jdy * jdy <= myGoalD2) settled = true;
        }
      }
    }
  }
  sepOutX = sumX;
  sepOutY = sumY;
  sepBlockedBySettled = settled;
}

/**
 * Ground steering (ADR-0009, FL-015). The direction comes from the cached flow field of the unit's
 * (destination, chunk), blended with fixed-point separation from nearby units so groups spread
 * naturally and settle cleanly around the goal without stacking.
 */
function moveUnit(sim: Sim, id: number, flying: boolean, sp: number): void {
  const e = sim.world.entities;
  const px = e.posX[id];
  const py = e.posY[id];
  const dx = e.targetX[id] - px;
  const dy = e.targetY[id] - py;
  const dist = length(dx, dy);
  const o = e.order[id];
  if (dist <= sp || dist === 0) {
    e.posX[id] = e.targetX[id];
    e.posY[id] = e.targetY[id];
    e.moving[id] = 0;
    e.stuck[id] = 0;
    if (o === Order.Move || o === Order.AttackMove) e.order[id] = Order.Idle;
    return;
  }
  const canCrowdSettle = o === Order.Move || o === Order.AttackMove;
  computeSeparation(sim, id, flying, canCrowdSettle);
  const sepX = sepOutX;
  const sepY = sepOutY;
  sim.sepGrid.tickDist[id] = dist;
  sim.sepGrid.tickSettled[id] = canCrowdSettle && sepBlockedBySettled ? 1 : 0;

  if (flying) {
    let vx = Math.trunc((dx * sp) / dist);
    let vy = Math.trunc((dy * sp) / dist);
    if ((sepX | sepY) !== 0) {
      vx += sepX;
      vy += sepY;
      const vl = length(vx, vy);
      if (vl > sp) {
        vx = Math.trunc((vx * sp) / vl);
        vy = Math.trunc((vy * sp) / vl);
      }
    }
    const maxX = sim.world.width * 2 * 65536 - 1;
    const maxY = sim.world.height * 2 * 65536 - 1;
    e.posX[id] = Math.max(0, Math.min(maxX, px + vx));
    e.posY[id] = Math.max(0, Math.min(maxY, py + vy));
    return;
  }

  const w = sim.world;
  const W = w.width;
  const fx = px >> CELL_POS_SHIFT;
  const fy = py >> CELL_POS_SHIFT;
  const from = fy * W + fx;
  let mx = dx;
  let my = dy;
  let md = dist;
  const gx = e.targetX[id] >> CELL_POS_SHIFT;
  const gy = e.targetY[id] >> CELL_POS_SHIFT;
  const goal = gy * W + gx;
  const region = w.regions.cellRegion[from];
  const direct =
    goal === from ||
    (fx >> CHUNK_SHIFT === gx >> CHUNK_SHIFT &&
      fy >> CHUNK_SHIFT === gy >> CHUNK_SHIFT &&
      region !== NO_REGION &&
      region === w.regions.cellRegion[goal]);
  if (!direct) {
    const cls = moveClassOfArmor(sim.content.uArmor[e.def[id]]);
    const k = sim.pathing.steer(id, cls, from, goal, e.stuck[id] > 0 ? 2 : 1);
    if (k < 8) {
      mx = (fx + DIR_X[k]) * 131072 + 65536 - px;
      my = (fy + DIR_Y[k]) * 131072 + 65536 - py;
      md = length(mx, my);
    }
  }
  let sx = md > 0 ? Math.trunc((mx * sp) / md) : 0;
  let sy = md > 0 ? Math.trunc((my * sp) / md) : 0;
  if ((sepX | sepY) !== 0) {
    sx += sepX;
    sy += sepY;
    const sl = length(sx, sy);
    if (sl > sp) {
      sx = Math.trunc((sx * sp) / sl);
      sy = Math.trunc((sy * sp) / sl);
    }
  }
  let ok = tryMove(sim, id, from, sx, sy);
  if (!ok) {
    const ax = sx >= 0 ? sp : -sp;
    const ay = sy >= 0 ? sp : -sp;
    ok =
      Math.abs(sx) >= Math.abs(sy)
        ? tryMove(sim, id, from, ax, 0) || tryMove(sim, id, from, 0, ay)
        : tryMove(sim, id, from, 0, ay) || tryMove(sim, id, from, ax, 0);
  }
  if (ok) {
    if (!sim.sepGrid.tickSettled[id] && e.stuck[id] > 0) e.stuck[id]--;
    return;
  }
  if (++e.stuck[id] >= STUCK_LIMIT) {
    e.moving[id] = 0;
    e.stuck[id] = 0;
    sim.pathing.stats.giveUps++;
    if (e.order[id] !== Order.Terraform) e.order[id] = Order.Idle;
  }
}

/** Post-move separation pass: resolves residual overlap and checks whole-tick crowd arrival. */
function separateUnits(sim: Sim): void {
  const w = sim.world;
  const e = w.entities;
  const c = sim.content;
  const sg = sim.sepGrid;
  const W = w.width;
  const maxX = W * 2 * 65536 - 1;
  const maxY = w.height * 2 * 65536 - 1;
  sg.rebuildUnits(e);
  const hw = e.highWater;
  for (let id = 0; id < hw; id++) {
    if (!e.alive[id] || !e.isUnit(id)) continue;
    // Keep actively terraforming Dozers planted on their job site.
    if (e.order[id] === Order.Terraform && e.moving[id] === 0) {
      sg.tickSettled[id] = 0;
      continue;
    }
    const flying = (c.uFlags[e.def[id]] & UnitFlag.Flying) !== 0;
    const checkSettled = e.moving[id] === 1 && (e.order[id] === Order.Move || e.order[id] === Order.AttackMove);
    computeSeparation(sim, id, flying, checkSettled);
    const touchedSettled = sg.tickSettled[id] !== 0 || (checkSettled && sepBlockedBySettled);
    sg.tickSettled[id] = 0;
    let sx = sepOutX;
    let sy = sepOutY;
    if ((sx | sy) !== 0) {
      sx = Math.trunc(sx / 2);
      sy = Math.trunc(sy / 2);
      const sl = length(sx, sy);
      if (sl > 0) {
        if (sl > SEP_MAX_STEP) {
          sx = Math.trunc((sx * SEP_MAX_STEP) / sl);
          sy = Math.trunc((sy * SEP_MAX_STEP) / sl);
        }
        if (flying) {
          e.posX[id] = Math.max(0, Math.min(maxX, e.posX[id] + sx));
          e.posY[id] = Math.max(0, Math.min(maxY, e.posY[id] + sy));
        } else {
          const from = (e.posY[id] >> CELL_POS_SHIFT) * W + (e.posX[id] >> CELL_POS_SHIFT);
          if (!tryMove(sim, id, from, sx, sy)) {
            if (Math.abs(sx) >= Math.abs(sy)) {
              if (!tryMove(sim, id, from, sx, 0)) tryMove(sim, id, from, 0, sy);
            } else {
              if (!tryMove(sim, id, from, 0, sy)) tryMove(sim, id, from, sx, 0);
            }
          }
        }
      }
    }
    if (checkSettled && touchedSettled) {
      const distAfter = length(e.targetX[id] - e.posX[id], e.targetY[id] - e.posY[id]);
      if (sg.tickDist[id] - distAfter < e.speed[id] >> 2) {
        e.stuck[id] = Math.min(255, e.stuck[id] + 4);
        if (e.stuck[id] >= CROWD_ARRIVE_LIMIT) {
          e.moving[id] = 0;
          e.stuck[id] = 0;
          e.order[id] = Order.Idle;
        }
      } else if (e.stuck[id] > 0) {
        e.stuck[id]--;
      }
    }
  }
}

export function movementSystem(sim: Sim): void {
  sim.pathing.update(sim.tick);
  const w = sim.world;
  const e = w.entities;
  const c = sim.content;
  const P = sim.players;
  const tick = sim.tick;
  const W = w.width;
  const everySecond = tick % 20 === 0;
  sim.sepGrid.rebuildUnits(e);
  const hw = e.highWater;
  for (let id = 0; id < hw; id++) {
    if (!e.alive[id]) continue;
    const type = e.type[id];
    if (type !== EntityType.Unit && type !== EntityType.Dozer) continue;
    const base = id * STATUS_SLOTS;
    const def = e.def[id];
    const p = e.owner[id];
    const leader = p < sim.config.players ? P.leader[p] : -1;
    const cell = (e.posY[id] >> CELL_POS_SHIFT) * W + (e.posX[id] >> CELL_POS_SHIFT);
    const terrain = w.terrain[cell];
    const isInfantry = c.uArmor[def] === ArmorClass.Infantry;
    const flags = c.uFlags[def];
    if ((flags & UnitFlag.Entrench) !== 0) {
      if (e.moving[id] === 0 && e.statusUntil[base + StatusSlot.Stun] <= tick) {
        if (e.stillTicks[id] < 65535) e.stillTicks[id]++;
      } else {
        e.stillTicks[id] = 0;
      }
    }
    const canBurrow = isInfantry && leader >= 0 && c.lInfantryBurrow[leader] !== 0;
    if (canBurrow) {
      if (e.moving[id] === 0 && e.engaged[id] === 0 && (e.lastHit[id] < 0 || tick >= e.lastHit[id] + 60)) {
        e.burrowed[id] = 1;
      } else {
        e.burrowed[id] = 0;
      }
    } else if (e.burrowed[id] !== 0) {
      e.burrowed[id] = 0;
    }
    if (everySecond && e.hp[id] < e.maxHp[id]) {
      let heal = 0;
      if (e.statusUntil[base + StatusSlot.Heal] > tick) heal += e.statusMag[base + StatusSlot.Heal];
      if (leader >= 0 && terrain === TerrainType.Forest) heal += c.lForestHealPerSec[leader];
      if (e.burrowed[id] !== 0) heal += 3;
      if ((flags & UnitFlag.BioRegen) !== 0 && (e.lastHit[id] < 0 || tick - e.lastHit[id] >= BIO_REGEN_DELAY_TICKS)) {
        heal += Math.max(BIO_REGEN_MIN_HP, Math.trunc((e.maxHp[id] * BIO_REGEN_PCT) / 100));
      }
      if (heal > 0) e.hp[id] = Math.min(e.maxHp[id], e.hp[id] + heal);
    }
    if (e.order[id] === Order.Terraform) {
      const dx = e.targetX[id] - e.posX[id];
      const dy = e.targetY[id] - e.posY[id];
      const reach = c.tuning.dozerReachM * 65536;
      if (dx * dx + dy * dy <= reach * reach) {
        e.moving[id] = 0;
        if (e.lastHit[id] >= 0 && tick < e.lastHit[id] + DOZER_INTERRUPT_TICKS)
          e.jobProgress[id] = 0; // review R50: taking damage interrupts for 2 s (40 ticks)
        else e.jobProgress[id]++;
        const bonus = leader >= 0 ? c.lTerraformSpeedPct[leader] : 0;
        if (e.jobProgress[id] >= Math.trunc((c.dozerTicks * 100) / (100 + bonus))) dozerEdit(sim, id);
        continue;
      }
      e.moving[id] = 1;
    } else if (
      everySecond &&
      (flags & UnitFlag.FieldRepair) !== 0 &&
      e.moving[id] === 0 &&
      e.jobProgress[id] === 0 &&
      e.statusUntil[base + StatusSlot.Stun] <= tick
    ) {
      fieldRepair(sim, id);
    }
    if (!e.moving[id] || e.engaged[id]) continue;
    if (e.statusUntil[base + StatusSlot.Stun] > tick || e.statusUntil[base + StatusSlot.Root] > tick) continue;
    if (c.uArmor[def] === ArmorClass.Vehicle && statusActive(sim, id, StatusSlot.VehicleBlock)) continue;
    const flying = (c.uFlags[def] & UnitFlag.Flying) !== 0;
    if (!flying && (c.uFlags[def] & UnitFlag.FlattensForest) !== 0 && terrain === TerrainType.Forest) {
      w.terrain[cell] = TerrainType.Grass;
      w.markChunkDirty(chunkOfCell(w, cell));
    }
    let pct = 100;
    if (!flying) {
      if (terrain === TerrainType.Water) {
        if ((c.uFlags[def] & UnitFlag.SwimsFloods) === 0 && (leader < 0 || !c.lWaterImmune[leader]))
          pct -= c.waterSlowPct;
      } else if (terrain === TerrainType.Mud) pct -= c.mudSlowPct;
    }
    if (e.statusUntil[base + StatusSlot.Slow] > tick)
      pct -= Math.trunc((pct * e.statusMag[base + StatusSlot.Slow]) / 100);
    if (e.statusUntil[base + StatusSlot.Haste] > tick)
      pct += Math.trunc((pct * e.statusMag[base + StatusSlot.Haste]) / 100);
    if (pct <= 0) continue;
    moveUnit(sim, id, flying, Math.trunc((e.speed[id] * pct) / 100));
  }
  separateUnits(sim);
}

function dozerEdit(sim: Sim, id: number): void {
  const e = sim.world.entities;
  const p = e.owner[id];
  const cx = e.jobX[id];
  const cy = e.jobY[id];
  const r = e.jobRadius[id];
  const delta = e.jobDelta[id];
  const cells = cellsInSquare(sim.world, cx, cy, r);
  const res = applyTerraform(sim.world, cells, delta, {
    player: p,
    charge: sim.config.chargeTerraform,
    baseCost: sim.content.dozerCost,
    teams: sim.players.team,
  });
  if (res.ok) {
    breakCrystals(sim, cells, p);
    sim.stats.terraformEdits[p]++;
    sim.stats.terraformCells[p] += res.changed;
    sim.stats.supplySpent[p] += res.cost;
  }
  sim.events.push({
    type: "terraform",
    player: p,
    cx,
    cy,
    radius: r,
    delta,
    ok: res.ok,
    reason: res.reason,
    cost: res.cost,
  });
  e.order[id] = Order.Idle;
  e.jobProgress[id] = 0;
  e.jobX[id] = 0;
  e.jobY[id] = 0;
}

function fieldRepair(sim: Sim, id: number): void {
  const e = sim.world.entities;
  const c = sim.content;
  const x = e.posX[id];
  const y = e.posY[id];
  const myTeam = e.team[id];
  const r2 = FIELD_REPAIR_RANGE_Q16 * FIELD_REPAIR_RANGE_Q16;
  const hw = e.highWater;
  let best = NO_ENTITY;
  let bestHp = 1;
  let bestMaxHp = 1;
  let bestD2 = Number.POSITIVE_INFINITY;
  for (let j = 0; j < hw; j++) {
    if (j === id || !e.alive[j] || e.team[j] !== myTeam) continue;
    const hp = e.hp[j];
    const maxHp = e.maxHp[j];
    if (hp <= 0 || maxHp <= 0 || hp >= maxHp) continue;
    const t = e.type[j];
    if (t === EntityType.Unit || t === EntityType.Dozer) {
      if (c.uArmor[e.def[j]] !== ArmorClass.Vehicle) continue;
    } else if (t !== EntityType.Hub && t !== EntityType.Building) {
      continue;
    }
    const dx = e.posX[j] - x;
    const dy = e.posY[j] - y;
    const d2 = dx * dx + dy * dy;
    if (d2 > r2) continue;
    if (best === NO_ENTITY) {
      best = j;
      bestHp = hp;
      bestMaxHp = maxHp;
      bestD2 = d2;
      continue;
    }
    const lhs = hp * bestMaxHp;
    const rhs = bestHp * maxHp;
    if (lhs < rhs || (lhs === rhs && d2 < bestD2)) {
      best = j;
      bestHp = hp;
      bestMaxHp = maxHp;
      bestD2 = d2;
    }
  }
  if (best === NO_ENTITY) return;
  const amount = Math.min(FIELD_REPAIR_HP, e.maxHp[best] - e.hp[best]);
  e.hp[best] += amount;
  sim.events.push({
    type: "repair",
    dozer: id,
    target: best,
    player: e.owner[id],
    amount,
    x: e.posX[best],
    y: e.posY[best],
  });
}

// ------------------------------------------------------------------ powers

export function powersSystem(sim: Sim): void {
  if (sim.reverts.length > 0) processReverts(sim);
  if (sim.peCount === 0) return;
  const tick = sim.tick;
  let w = 0;
  const n = sim.peCount;
  for (let i = 0; i < n; i++) {
    if (sim.peTick[i] <= tick) {
      if (!executeEffect(sim, i)) continue;
      // More of a sweep to come: the entry stays, one slice further.
      sim.peTick[i] = tick + SWEEP_STEP_TICKS;
      sim.peStep[i]++;
    }
    if (w !== i) {
      sim.peTick[w] = sim.peTick[i];
      sim.pePlayer[w] = sim.pePlayer[i];
      sim.pePower[w] = sim.pePower[i];
      sim.peEffect[w] = sim.peEffect[i];
      for (let k = 0; k < 4; k++) sim.peCoords[w * 4 + k] = sim.peCoords[i * 4 + k];
      sim.peStep[w] = sim.peStep[i];
      sim.peData[w] = sim.peData[i];
    }
    w++;
  }
  sim.peCount = w;
}

function processReverts(sim: Sim): void {
  const tick = sim.tick;
  if (!sim.reverts.some((r) => r.tick <= tick)) return;
  const keep = [];
  for (const r of sim.reverts) {
    if (r.tick > tick) {
      keep.push(r);
      continue;
    }
    writeTerrain(sim, r.cells, r.old, -1);
  }
  sim.reverts.length = 0;
  sim.reverts.push(...keep);
}

/** Writes terrain (per-cell `values`, or `fill` when ≥ 0) and refreshes regions/dirty chunks. */
function writeTerrain(sim: Sim, cells: Int32Array, values: Uint8Array | null, fill: number): void {
  const w = sim.world;
  const chunks = new Set<number>(); // membership only; iterated after sorting
  let blockingChanged = false;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const next = fill >= 0 ? fill : (values as Uint8Array)[i];
    const prev = w.terrain[cell];
    if (prev === next) continue;
    if (isBlockingTerrain(prev) !== isBlockingTerrain(next)) blockingChanged = true;
    w.terrain[cell] = next;
    chunks.add(chunkOfCell(w, cell));
  }
  const sorted = [...chunks].sort((a, b) => a - b);
  if (blockingChanged) w.regions.rebuildChunks(sorted);
  for (const ch of sorted) w.markChunkDirty(ch);
}

function medianHeight(sim: Sim): number {
  const hist = new Int32Array(MAX_HEIGHT + 1);
  const h = sim.world.heights;
  for (let i = 0; i < h.length; i++) hist[h[i]]++;
  let acc = 0;
  for (let lv = 0; lv <= MAX_HEIGHT; lv++) {
    acc += hist[lv];
    if (acc * 2 >= h.length) return lv;
  }
  return MAX_HEIGHT;
}

function inShape(sim: Sim, id: number, global: boolean): boolean {
  return global || sim.cellStamp[cellOf(sim, id)] === sim.stamp;
}

function stampCells(sim: Sim, cells: readonly number[]): void {
  sim.stamp = (sim.stamp + 1) >>> 0;
  if (sim.stamp === 0) {
    sim.cellStamp.fill(0);
    sim.stamp = 1;
  }
  for (const c of cells) sim.cellStamp[c] = sim.stamp;
}

function affected(sim: Sim, id: number, p: number, affects: "enemy" | "ally" | "all"): boolean {
  if (affects === "all") return true;
  if (p >= sim.config.players) return false;
  const enemy = sim.world.entities.team[id] !== sim.players.team[p];
  return affects === "enemy" ? enemy : !enemy;
}

/** Cells a power may terraform (bedrock, footprints and — unless ignored — enemy anchor zones excluded). */
function editableCells(sim: Sim, cells: readonly number[], p: number, ignoreAnchors: boolean): number[] {
  const w = sim.world;
  const enemyMask = ignoreAnchors ? 0 : ~(1 << p) & 0xff;
  const out: number[] = [];
  for (const c of cells) {
    if (w.flags[c] & (CellFlag.Bedrock | CellFlag.Footprint) || w.terrain[c] === TerrainType.Bedrock) continue;
    if (w.anchor[c] & enemyMask) continue;
    out.push(c);
  }
  return out;
}

function powerTerraform(sim: Sim, p: number, cells: number[], delta: number, ignoreAnchors: boolean): void {
  if (cells.length === 0) return;
  const res = applyTerraform(sim.world, cells, Math.max(-MAX_HEIGHT, Math.min(MAX_HEIGHT, delta)), {
    player: ignoreAnchors ? NEUTRAL_PLAYER : p,
    charge: false,
  });
  // Digging breaks crystal; raising the ground carries it up.
  if (delta < 0) breakCrystals(sim, cells, p);
  if (res.ok && p < sim.config.players) {
    sim.stats.terraformEdits[p]++;
    sim.stats.terraformCells[p] += res.changed;
  }
}

function excludeHubSafeCells(sim: Sim, cells: readonly number[], safeCells: number): number[] {
  if (safeCells <= 0) return [...cells];
  const e = sim.world.entities;
  const W = sim.world.width;
  const r2 = safeCells * safeCells;
  const hubsX: number[] = [];
  const hubsY: number[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.type[id] !== EntityType.Hub) continue;
    hubsX.push(e.posX[id] >> CELL_POS_SHIFT);
    hubsY.push(e.posY[id] >> CELL_POS_SHIFT);
  }
  if (hubsX.length === 0) return [...cells];
  const out: number[] = [];
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const cy = (cell / W) | 0;
    const cx = cell - cy * W;
    let safe = false;
    for (let h = 0; h < hubsX.length; h++) {
      const dx = cx - hubsX[h];
      const dy = cy - hubsY[h];
      if (dx * dx + dy * dy <= r2) {
        safe = true;
        break;
      }
    }
    if (!safe) out.push(cell);
  }
  return out;
}

/** Applies the pending effect `i`, or its next slice. True while slices remain. */
function executeEffect(sim: Sim, i: number): boolean {
  const c = sim.content;
  const w = sim.world;
  const e = w.entities;
  const p = sim.pePlayer[i];
  const powerIdx = sim.pePower[i];
  const isDisaster = powerIdx < 0;
  const pw = isDisaster ? null : c.powers[powerIdx];
  const disaster = isDisaster ? c.disasters[-1 - powerIdx] : null;
  const source = pw ?? disaster;
  if (!source) return false;
  const k = sim.peEffect[i];
  const ef: Effect = source.effects[k];
  const cx = sim.peCoords[i * 4];
  const cy = sim.peCoords[i * 4 + 1];
  const cx2 = sim.peCoords[i * 4 + 2];
  const cy2 = sim.peCoords[i * 4 + 3];
  const global = ef.shape.kind === "global";
  let cells =
    global && ef.kind !== "setTerrain" && ef.kind !== "terraform" ? [] : shapeCells(w, ef.shape, cx, cy, cx2, cy2);
  if (disaster && cells.length > 0) {
    cells = excludeHubSafeCells(sim, cells, disaster.hubSafeRadiusCells);
  }
  const leader = p < sim.config.players ? sim.players.leader[p] : -1;
  const step = sim.peStep[i];
  const steps = sweepSteps(ef);
  const more = step + 1 < steps;
  switch (ef.kind) {
    case "terraform": {
      // Units sit on the heightfield, so they are carried without more ado.
      const ignoreAnchors = isDisaster ? false : ef.ignoresAnchorZones === true;
      if (ef.fault && ef.shape.kind === "line") {
        if (step === 0) sim.peData[i] = sim.rngs.disasters.nextU32() | 0;
        const slice = steps === 1 ? cells : sweepSlice(sim, ef.shape, cells, i, steps, 1);
        const [rise, drop] = faultSides(sim, ef.shape, ef.fault, editableCells(sim, slice, p, true), i);
        sweepTerraform(sim, i, source.def.id, rise, ef.delta, true);
        sweepTerraform(sim, i, source.def.id, drop, -ef.delta, true);
        return more;
      }
      if (steps === 1) {
        powerTerraform(sim, p, editableCells(sim, cells, p, ignoreAnchors), ef.delta, isDisaster || ignoreAnchors);
        return false;
      }
      const slice = sweepSlice(sim, ef.shape, cells, i, steps, Math.abs(ef.delta));
      // An area rises one level a pass, so that no cliff stands inside it on the way up. A line is cut at full depth.
      const delta = ef.shape.kind === "line" ? ef.delta : Math.sign(ef.delta);
      sweepTerraform(
        sim,
        i,
        source.def.id,
        editableCells(sim, slice, p, ignoreAnchors),
        delta,
        isDisaster || ignoreAnchors,
      );
      return more;
    }
    case "setTerrain": {
      const target = source.terrainOf[k];
      const only = ef.onlyOn ? ef.onlyOn.map((t) => TERRAIN_NAMES.indexOf(t)) : null;
      const limit =
        ef.onlyBelowHeight === undefined
          ? -1
          : ef.onlyBelowHeight === "median"
            ? medianHeight(sim)
            : ef.onlyBelowHeight;
      const picked: number[] = [];
      for (const cell of cells) {
        const t = w.terrain[cell];
        if (t === target || t === TerrainType.Bedrock || w.flags[cell] & CellFlag.Bedrock) continue;
        if (only && !only.includes(t)) continue;
        if (limit >= 0 && w.heights[cell] > limit) continue;
        picked.push(cell);
      }
      if (picked.length === 0) return false;
      const list = Int32Array.from(picked);
      if (ef.ticks > 0) {
        const old = new Uint8Array(list.length);
        for (let j = 0; j < list.length; j++) old[j] = w.terrain[list[j]];
        sim.reverts.push({ tick: sim.tick + ef.ticks, cells: list, old });
      }
      writeTerrain(sim, list, null, target);
      return false;
    }
    case "damage": {
      if (disaster && cells.length === 0) return false;
      if (steps > 1) cells = sweepSlice(sim, ef.shape, cells, i, steps, 1);
      if (!global && !disaster && p < sim.config.players) breakCrystals(sim, cells, p);
      if (!global || disaster) stampCells(sim, cells);
      const useStamp = !global || disaster !== null;
      const bonus = leader >= 0 ? c.lExplosiveStructurePct[leader] : 0;
      const attacker = p < sim.config.players ? p : -1;
      const hw = e.highWater;
      for (let id = 0; id < hw; id++) {
        if (!e.alive[id] || !inShape(sim, id, !useStamp) || !affected(sim, id, p, ef.affects)) continue;
        const unit = e.isUnit(id);
        if ((ef.target === "units" && !unit) || (ef.target === "structures" && unit)) continue;
        if (steps > 1 && !firstTouch(sim, id, i, steps)) continue;
        const amount = unit ? ef.amount : ef.amount + Math.trunc((ef.amount * bonus) / 100);
        damageEntity(sim, id, amount, attacker, -1, -1);
      }
      if (ef.craterPct && step === 0 && sim.rngs.combat.chance(ef.craterPct, 100)) {
        const craterCells = disaster
          ? excludeHubSafeCells(sim, cellsInSquare(w, cx, cy, 1), disaster.hubSafeRadiusCells)
          : cellsInSquare(w, cx, cy, 1);
        powerTerraform(sim, p, editableCells(sim, craterCells, p, true), -1, true);
      }
      return more;
    }
    case "status": {
      if (disaster && !global && cells.length === 0) return false;
      const fog = sim.vis.enabled;
      if (ef.status === "reveal") {
        if (fog) revealCells(sim, p, shapeCells(w, ef.shape, cx, cy, cx2, cy2), sim.tick + ef.ticks);
        return false;
      }
      // Blind only matters to vision; structures see too, so it reaches them as well.
      const blind = fog && ef.status === "blind";
      if (!global) stampCells(sim, cells);
      const slot = blind ? StatusSlot.Blind : statusSlotOf(ef.status);
      const hw = e.highWater;
      const until = sim.tick + ef.ticks;
      for (let id = 0; id < hw; id++) {
        if (!e.alive[id] || (!e.isUnit(id) && !blind)) continue;
        if (!inShape(sim, id, global) || !affected(sim, id, p, ef.affects)) continue;
        if (ef.condition === "highGround" && w.heights[cellOf(sim, id)] < c.tuning.highGroundLevel) continue;
        if (ef.condition === "inForest" && w.terrain[cellOf(sim, id)] !== TerrainType.Forest) continue;
        if (ef.status === "aircraftSlow" && (c.uFlags[e.def[id]] & UnitFlag.Flying) === 0) continue;
        if (ef.status === "knockback") {
          knockback(sim, id, cx, cy, ef.magnitude);
          continue;
        }
        if (slot < 0) continue; // blind with fog off
        const s = id * STATUS_SLOTS + slot;
        if (e.statusUntil[s] < until) e.statusUntil[s] = until;
        e.statusMag[s] = ef.magnitude;
        if (slot === StatusSlot.Stun || slot === StatusSlot.Root) {
          e.engaged[id] = 0;
          if (slot === StatusSlot.Stun) e.stillTicks[id] = 0;
        }
      }
      return false;
    }
    case "spawn": {
      const u = source.spawnUnit[k];
      const b = source.spawnBuilding[k];
      const x = cx * 2 * 65536 + 65536;
      const y = cy * 2 * 65536 + 65536;
      if (b === c.tunnelDef && ef.count === 2) {
        const x2 = cx2 * 2 * 65536 + 65536;
        const y2 = cy2 * 2 * 65536 + 65536;
        const id0 = sim.spawnStructure(b, p, x, y, 0);
        const id1 = sim.spawnStructure(b, p, x2, y2, 0);
        if (id0 !== NO_ENTITY) {
          completeStructure(sim, id0);
          if (ef.lifetimeTicks > 0) e.expire[id0] = sim.tick + ef.lifetimeTicks;
        }
        if (id1 !== NO_ENTITY) {
          completeStructure(sim, id1);
          if (ef.lifetimeTicks > 0) e.expire[id1] = sim.tick + ef.lifetimeTicks;
        }
        if (id0 !== NO_ENTITY && id1 !== NO_ENTITY) {
          e.linkEntity[id0] = id1;
          e.linkEntity[id1] = id0;
        }
        return false;
      }
      for (let j = 0; j < ef.count; j++) {
        const ox = ((j % 3) - 1) * 2 * 65536;
        const oy = (((j / 3) | 0) - 0) * 2 * 65536;
        let id = NO_ENTITY;
        if (u >= 0) {
          id = sim.spawnUnit(u, p, x + ox, y + oy);
          if (id !== NO_ENTITY && p < sim.config.players) sim.players.popUsed[p] += c.uPop[u];
        } else if (b >= 0) {
          id = sim.spawnStructure(b, p, x + ox, y + oy, 0);
          if (id !== NO_ENTITY) completeStructure(sim, id);
        }
        if (id !== NO_ENTITY && ef.lifetimeTicks > 0) e.expire[id] = sim.tick + ef.lifetimeTicks;
      }
      return false;
    }
  }
}

// ------------------------------------------------------------------ sweeps (effects with overTicks)

/** How many slices `ef` is applied in. */
export function sweepSteps(ef: Effect): number {
  if ((ef.kind !== "terraform" && ef.kind !== "damage") || ef.shape.kind === "global") return 1;
  return Math.max(1, Math.ceil((ef.overTicks ?? 0) / SWEEP_STEP_TICKS));
}

/**
 * The cells of slice `peStep[i]`. A line runs from its first point toward its second. An area grows from its centre
 * outward, `passes` times over. Which slice a cell is in depends only on where it is, so a cell that somebody else
 * changed meanwhile gets the same treatment on top of what is there now.
 */
function sweepSlice(sim: Sim, shape: Shape, cells: number[], i: number, steps: number, passes: number): number[] {
  const W = sim.world.width;
  const step = sim.peStep[i];
  const x0 = sim.peCoords[i * 4];
  const y0 = sim.peCoords[i * 4 + 1];
  const out: number[] = [];
  if (shape.kind === "line") {
    const alongOf = lineFrame(sim, i);
    // The line's length in the same 1/16 cells.
    const total = Math.min(256, Math.ceil(shape.lengthM / 2)) * 16;
    for (const c of cells) {
      const along = alongOf(c).along;
      if (Math.max(0, Math.min(steps - 1, Math.trunc((along * steps) / total))) === step) out.push(c);
    }
    return out;
  }
  const perPass = Math.max(1, Math.trunc(steps / Math.max(1, passes)));
  const reach = Math.ceil(
    (shape.kind === "circle" ? shape.radiusM : shape.kind === "square" ? shape.halfSizeM : 0) / 2,
  );
  const inPass = step % perPass;
  if (step >= perPass * passes) return out;
  for (const c of cells) {
    const y = (c / W) | 0;
    const dx = c - y * W - x0;
    const dy = y - y0;
    const d = shape.kind === "square" ? Math.max(Math.abs(dx), Math.abs(dy)) : isqrt(dx * dx + dy * dy);
    if (Math.min(perPass - 1, Math.trunc((d * perPass) / (reach + 1))) === inPass) out.push(c);
  }
  return out;
}

/**
 * Where a cell lies on the line of entry `i`: how far from its first point toward its second, in 1/16 cells, and which
 * side of it (the sign of `side`, 0 on the line).
 */
function lineFrame(sim: Sim, i: number): (cell: number) => { along: number; side: number } {
  const W = sim.world.width;
  const x0 = sim.peCoords[i * 4];
  const y0 = sim.peCoords[i * 4 + 1];
  let dx = sim.peCoords[i * 4 + 2] - x0;
  const dy = sim.peCoords[i * 4 + 3] - y0;
  if (dx === 0 && dy === 0) dx = 1;
  const n16 = Math.max(1, isqrt((dx * dx + dy * dy) * 256));
  return (cell) => {
    const y = (cell / W) | 0;
    const px = cell - y * W - x0;
    const py = y - y0;
    return { along: Math.trunc(((px * dx + py * dy) * 256) / n16), side: px * dy - py * dx };
  };
}

/** Splits the cells of a fault into the side that rises and the side that drops, leaving the seeded gaps alone. */
function faultSides(
  sim: Sim,
  shape: Shape,
  fault: { everyCells: number; gapCells: number },
  cells: number[],
  i: number,
): [number[], number[]] {
  const rise: number[] = [];
  const drop: number[] = [];
  if (shape.kind !== "line") return [rise, drop];
  const seed = sim.peData[i] >>> 0;
  const frame = lineFrame(sim, i);
  const places = fault.everyCells - fault.gapCells + 1;
  for (const c of cells) {
    const { along, side } = frame(c);
    const at = Math.max(0, along >> 4);
    const stretch = Math.trunc(at / fault.everyCells);
    const gap = (mix32((seed + stretch) | 0) >>> 0) % places;
    const inStretch = at % fault.everyCells;
    if (inStretch >= gap && inStretch < gap + fault.gapCells) continue;
    // The line itself goes with one side, so that the scarp runs along it.
    if ((seed & 1) === 0 ? side >= 0 : side <= 0) rise.push(c);
    else drop.push(c);
  }
  return [rise, drop];
}

/** True when the sweep of entry `i` has not hit entity `id` yet, and remembers that it has now. */
function firstTouch(sim: Sim, id: number, i: number, steps: number): boolean {
  const e = sim.world.entities;
  const start = sim.tick - sim.peStep[i] * SWEEP_STEP_TICKS;
  const sweep = start * 16 + sim.pePlayer[i];
  const s = id * STATUS_SLOTS + StatusSlot.Swept;
  if (e.statusUntil[s] > sim.tick && e.statusMag[s] === sweep) return false;
  e.statusUntil[s] = start + steps * SWEEP_STEP_TICKS;
  e.statusMag[s] = sweep;
  return true;
}

/**
 * One slice of a sweeping terraform. Where the slice as a whole would wall a hub in, its cells are tried one by one,
 * so that a rejected part costs only itself.
 */
function sweepTerraform(
  sim: Sim,
  i: number,
  source: string,
  cells: number[],
  delta: number,
  ignoreAnchors: boolean,
): void {
  if (cells.length === 0) return;
  const w = sim.world;
  const p = sim.pePlayer[i];
  const before = cells.map((c) => w.heights[c]);
  const opts = { player: ignoreAnchors ? NEUTRAL_PLAYER : p, charge: false };
  if (applyTerraform(w, cells, delta, opts).reason === "walls_in_hub") {
    for (const c of cells) applyTerraform(w, [c], delta, opts);
  }
  if (delta < 0) breakCrystals(sim, cells, p);
  const changed = cells.filter((c, j) => w.heights[c] !== before[j]);
  if (changed.length === 0) return;
  if (p < sim.config.players) {
    // A sweep counts as one edit, however many slices it takes.
    if (sim.peData[i] === 0) sim.stats.terraformEdits[p]++;
    sim.peData[i] = 1;
    sim.stats.terraformCells[p] += changed.length;
  }
  sim.events.push({ type: "earthworks", player: p, source, delta, cells: changed });
}

/** A reveal shows cells to the caster's team (to every team when cast by nobody). */
function revealCells(sim: Sim, p: number, cells: readonly number[], until: number): void {
  if (p < sim.config.players) sim.vis.addReveal(sim.players.team[p], cells, until);
  else for (let t = 0; t < sim.vis.teams; t++) sim.vis.addReveal(t, cells, until);
}

function statusSlotOf(s: string): number {
  switch (s) {
    case "slow":
    case "aircraftSlow":
      return StatusSlot.Slow;
    case "vehicleBlock":
      return StatusSlot.VehicleBlock;
    case "haste":
      return StatusSlot.Haste;
    case "stun":
      return StatusSlot.Stun;
    case "root":
      return StatusSlot.Root;
    case "damageBuff":
      return StatusSlot.DamageBuff;
    case "rangeBuff":
      return StatusSlot.RangeBuff;
    case "heal":
      return StatusSlot.Heal;
    default:
      return -1;
  }
}

function knockback(sim: Sim, id: number, cx: number, cy: number, metres: number): void {
  const w = sim.world;
  const e = w.entities;
  const ox = cx * 2 * 65536 + 65536;
  const oy = cy * 2 * 65536 + 65536;
  let dx = e.posX[id] - ox;
  const dy = e.posY[id] - oy;
  if (dx === 0 && dy === 0) dx = 65536;
  const d = length(dx, dy);
  const push = metres * 65536;
  const nx = e.posX[id] + Math.trunc((dx * push) / d);
  const ny = e.posY[id] + Math.trunc((dy * push) / d);
  if (nx < 0 || ny < 0 || nx >> CELL_POS_SHIFT >= w.width || ny >> CELL_POS_SHIFT >= w.height) return;
  const from = cellOf(sim, id);
  const to = (ny >> CELL_POS_SHIFT) * w.width + (nx >> CELL_POS_SHIFT);
  if (isBlockingTerrain(w.terrain[to]) || Math.abs(w.heights[to] - w.heights[from]) > 1) return;
  e.posX[id] = nx;
  e.posY[id] = ny;
  e.stillTicks[id] = 0;
}

// ------------------------------------------------------------------ objectives

const teamCount = new Int32Array(8);

function controlPoints(sim: Sim, step: number): void {
  const e = sim.world.entities;
  const c = sim.content;
  const g = sim.grid;
  const P = sim.players;
  const n = sim.cpX.length;
  const capture = c.tuning.captureTicks;
  for (let i = 0; i < n; i++) {
    teamCount.fill(0);
    const x = sim.cpX[i];
    const y = sim.cpY[i];
    const r = sim.cpR[i];
    const r2 = r * r;
    const bx0 = Math.max(0, (x - r) >> GRID_SHIFT);
    const by0 = Math.max(0, (y - r) >> GRID_SHIFT);
    const bx1 = Math.min(g.bx - 1, (x + r) >> GRID_SHIFT);
    const by1 = Math.min(g.by - 1, (y + r) >> GRID_SHIFT);
    for (let by = by0; by <= by1; by++)
      for (let bx = bx0; bx <= bx1; bx++)
        for (let j = g.head[by * g.bx + bx]; j >= 0; j = g.next[j]) {
          if (!e.alive[j] || !e.isUnit(j) || !(c.uFlags[e.def[j]] & UnitFlag.Capturer)) continue;
          const dx = e.posX[j] - x;
          const dy = e.posY[j] - y;
          if (dx * dx + dy * dy <= r2) teamCount[e.team[j]]++;
        }
    let present = -1;
    let teams = 0;
    for (let t = 0; t < 8; t++)
      if (teamCount[t] > 0) {
        teams++;
        present = t;
      }
    if (teams !== 1 || sim.cpOwner[i] === present) continue;
    if (sim.cpCapTeam[i] !== present) {
      sim.cpCapTeam[i] = present;
      sim.cpProgress[i] = 0;
    }
    sim.cpProgress[i] += step;
    if (sim.cpProgress[i] >= capture) {
      sim.cpOwner[i] = present;
      sim.cpCapTeam[i] = 255;
      sim.cpProgress[i] = 0;
      for (let p = 0; p < sim.config.players; p++) if (P.team[p] === present) sim.stats.controlCaptures[p]++;
    }
  }
  // LP from held points, and the hold-to-win clock.
  teamCount.fill(0);
  for (let i = 0; i < n; i++) if (sim.cpOwner[i] !== 255) teamCount[sim.cpOwner[i]]++;
  const per = Math.max(1, c.tuning.lpPerControlPointTicks);
  for (let p = 0; p < sim.config.players; p++) {
    const held = teamCount[P.team[p]];
    if (held === 0 || P.eliminated[p]) continue;
    P.lpCp[p] += held * step;
    while (P.lpCp[p] >= per) {
      P.lpCp[p] -= per;
      P.lp[p]++;
    }
  }
  const need = c.cpToHold;
  if (n < need || need <= 0) return;
  for (let t = 0; t < 8; t++) {
    if (teamCount[t] >= need) {
      if (sim.holdSince[t] < 0) sim.holdSince[t] = sim.tick;
      else if (sim.tick - sim.holdSince[t] >= c.holdTicks && sim.tick >= c.tuning.controlWinAfterTick)
        sim.end(t, "control");
    } else sim.holdSince[t] = -1;
  }
}

export function objectivesSystem(sim: Sim): void {
  const P = sim.players;
  const c = sim.content;
  const n = sim.config.players;
  const tick = sim.tick;
  let maxStructures = 0;
  for (let p = 0; p < n; p++) if (!P.eliminated[p] && P.structures[p] > maxStructures) maxStructures = P.structures[p];
  const lpNeed = c.lpPerTicks * 100;
  for (let p = 0; p < n; p++) {
    if (P.eliminated[p]) continue;
    const ce = P.ce[p] + c.ceRegen;
    P.ce[p] = Math.min(ce, c.ceMax);
    P.lpTime[p] += 100 + P.lpRateBonusPct[p] + (P.structures[p] < maxStructures ? c.comebackPct : 0);
    if (P.lpTime[p] >= lpNeed) {
      P.lpTime[p] -= lpNeed;
      P.lp[p]++;
    }
    if (P.upgradeLeft[p] > 0 && --P.upgradeLeft[p] === 0) {
      P.tier[p]++;
      sim.stats.tierTick[p * 3 + P.tier[p] - 1] = tick;
    }
  }
  if (sim.cpX.length > 0 && tick % 10 === 0) controlPoints(sim, 10);
  if (sim.outcome) return;
  let aliveTeams = 0;
  let lastTeam = -1;
  for (let p = 0; p < n; p++) {
    if (!P.eliminated[p] && P.hubs[p] <= 0) P.eliminated[p] = 1;
    if (!P.eliminated[p] && !(aliveTeams & (1 << P.team[p]))) {
      aliveTeams |= 1 << P.team[p];
      lastTeam = P.team[p];
    }
  }
  const teamsLeft = popcount8(aliveTeams);
  if (teamsLeft <= 1 && n > 1) {
    sim.end(teamsLeft === 1 ? lastTeam : -1, "elimination");
    return;
  }
  if (sim.config.maxTicks > 0 && tick + 1 >= sim.config.maxTicks) sim.end(-1, "timeout");
}

function popcount8(x: number): number {
  let n = 0;
  for (let b = 0; b < 8; b++) if (x & (1 << b)) n++;
  return n;
}
