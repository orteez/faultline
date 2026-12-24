/**
 * v0.4 AI difficulty ladder: easy, normal, hard, brutal.
 * Pure, deterministic, browser-safe functions of (BotView, BotContext) -> Command[].
 */
import type { Command } from "@faultline/protocol";
import { CommandKind } from "@faultline/protocol";
import {
  ArmorClass,
  CellFlag,
  EntityType,
  MAX_HEIGHT,
  PROD_QUEUE_MAX,
  TERRAFORM_RAMP_DELTA,
  TerrainType,
  UnitFlag,
} from "@faultline/sim";
import type { BotView, CellPoint } from "../view.ts";
import type { BotContext, Plan } from "./common.ts";
import {
  attackTarget,
  castPowers,
  controlThreat,
  count,
  followBuildOrder,
  hasEffectAt,
  homeCell,
  nearestOpenControlPoint,
  newPlan,
  num,
  produce,
  sendArmy,
  stagingPoint,
  terraform,
  threatAtHome,
  tryBuild,
  tryExpand,
  tryTrain,
  tryUpgrade,
} from "./common.ts";

export const DIFFICULTY_NAMES = ["easy", "normal", "hard", "brutal"] as const;
export type Difficulty = (typeof DIFFICULTY_NAMES)[number];

const EASY_ORDER: readonly string[] = ["barracks", "extractor"];
const NORMAL_MAIN: readonly string[] = ["extractor", "reactor", "barracks", "reactor", "foundry"];
const NORMAL_EXP: readonly string[] = [...NORMAL_MAIN, "extractor", "extractor", "reactor"];
const HARD_MAIN: readonly string[] = ["extractor", "extractor", "reactor", "reactor", "foundry"];
const HARD_EXP: readonly string[] = [...HARD_MAIN, "extractor", "extractor", "reactor", "reactor", "foundry"];
const BRUTAL_MAIN: readonly string[] = HARD_MAIN;
const BRUTAL_EXP: readonly string[] = HARD_EXP;
const BRUTAL_THIRD: readonly string[] = [
  ...BRUTAL_EXP,
  "extractor",
  "extractor",
  "leader_shrine",
  "foundry",
  "reactor",
];

interface EnemyProfile {
  air: number;
  vehicles: number;
  infantry: number;
  turrets: number;
  hubs: number;
  totalCombat: number;
}

interface TerraformSlot {
  x: number;
  y: number;
  delta: number;
  startHeight: number;
  wantHeight: number;
}

interface TerraformTargetMap {
  plateau?: TerraformSlot;
  ridge?: TerraformSlot;
  ramp?: TerraformSlot;
  flank?: TerraformSlot;
}

/** Ensures a bot thinks no more frequently than `intervalTicks` regardless of caller cadence. */
function shouldThink(view: BotView, ctx: BotContext, intervalTicks: number): boolean {
  const last = ctx.mem.lastThink;
  if (typeof last === "number" && view.tick >= last && view.tick - last < intervalTicks) return false;
  ctx.mem.lastThink = view.tick;
  return true;
}

function clampCell(view: BotView, x: number, y: number): CellPoint {
  return {
    x: Math.max(1, Math.min(view.width - 2, x)),
    y: Math.max(1, Math.min(view.height - 2, y)),
  };
}

/** Forward point offset perpendicular to the home->center lane so edits avoid bedrock lanes. */
function forwardOffsetPoint(view: BotView, frac: number, off: number): CellPoint {
  const lane = stagingPoint(view, frac);
  const home = stagingPoint(view, 0);
  const horizontal = Math.abs(lane.x - home.x) >= Math.abs(lane.y - home.y);
  return clampCell(view, horizontal ? lane.x : lane.x + off, horizontal ? lane.y + off : lane.y);
}

/** True when every cell in the 3x3 patch around (cx, cy) can be terraformed by this player. */
function isEditablePatch(view: BotView, cx: number, cy: number): boolean {
  if (cx < 1 || cy < 1 || cx >= view.width - 1 || cy >= view.height - 1) return false;
  const w = view.sim.world;
  const otherMask = ~(1 << view.player) & 0xff;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const idx = (cy + dy) * w.width + (cx + dx);
      if ((w.flags[idx] & (CellFlag.Bedrock | CellFlag.Footprint)) !== 0) return false;
      if (w.terrain[idx] === TerrainType.Bedrock) return false;
      if ((w.anchor[idx] & otherMask) !== 0) return false;
    }
  }
  return true;
}

function patchHasRamp(view: BotView, cx: number, cy: number): boolean {
  const w = view.sim.world;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if ((w.flags[(cy + dy) * w.width + (cx + dx)] & CellFlag.Ramp) !== 0) return true;
    }
  }
  return false;
}

function matchesExisting(used: readonly CellPoint[], x: number, y: number, minSep: number): boolean {
  const min2 = minSep * minSep;
  for (const p of used) {
    const dx = p.x - x;
    const dy = p.y - y;
    if (dx * dx + dy * dy < min2) return true;
  }
  return false;
}

/** Finds the closest editable 3x3 patch near `center`, avoiding cells already assigned to other plays. */
function findEditablePatch(
  view: BotView,
  center: CellPoint,
  maxRadius: number,
  used: readonly CellPoint[],
  requireRampFree = false,
): CellPoint | null {
  for (let r = 0; r <= maxRadius; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = center.x + dx;
        const y = center.y + dy;
        if (matchesExisting(used, x, y, 3)) continue;
        if (!isEditablePatch(view, x, y)) continue;
        if (requireRampFree && patchHasRamp(view, x, y)) continue;
        return { x, y };
      }
    }
  }
  return null;
}

function getTfMap(ctx: BotContext): TerraformTargetMap {
  let map = ctx.mem.tfTargets as TerraformTargetMap | undefined;
  if (!map) {
    map = {};
    ctx.mem.tfTargets = map;
  }
  return map;
}

function isSlotComplete(view: BotView, slot: TerraformSlot): boolean {
  if (slot.delta === TERRAFORM_RAMP_DELTA) {
    const w = view.sim.world;
    return (w.flags[slot.y * w.width + slot.x] & CellFlag.Ramp) !== 0;
  }
  const h = view.heightAt(slot.x, slot.y);
  if (slot.delta > 0) return h >= slot.wantHeight || h > slot.startHeight;
  return h <= slot.wantHeight || h < slot.startHeight;
}

function ensureTerraformSlot(
  view: BotView,
  map: TerraformTargetMap,
  key: keyof TerraformTargetMap,
  anchor: CellPoint,
  delta: number,
  wantHeight: number,
  used: readonly CellPoint[],
): TerraformSlot | null {
  const existing = map[key];
  if (existing) {
    if (isSlotComplete(view, existing)) return existing;
    if (isEditablePatch(view, existing.x, existing.y)) return existing;
  }
  const found = findEditablePatch(view, anchor, 12, used, delta === TERRAFORM_RAMP_DELTA);
  if (!found) return null;
  const slot: TerraformSlot = {
    x: found.x,
    y: found.y,
    delta,
    startHeight: view.heightAt(found.x, found.y),
    wantHeight,
  };
  map[key] = slot;
  return slot;
}

/** Dispatches idle dozers across the requested terraform plays (plateau, ridge, ramp, flank). */
function runTerraformPlays(
  view: BotView,
  ctx: BotContext,
  plan: Plan,
  plays: readonly (keyof TerraformTargetMap)[],
  stageFrac: number,
  minGuards: number,
  supplyFloor: number,
): void {
  const dozers = view.myDozers();
  if (dozers.length === 0) return;
  const army = view.myArmy();
  if (army.length < minGuards) return;
  const idle = dozers.filter((id) => view.isIdle(id));
  if (idle.length === 0) return;

  const map = getTfMap(ctx);
  const used: CellPoint[] = [];
  const highGoal = Math.min(MAX_HEIGHT, view.sim.content.tuning.highGroundLevel + 1);
  const plateauAnchor = forwardOffsetPoint(view, stageFrac, 6);
  const cp = nearestOpenControlPoint(view, stagingPoint(view, 0.5)) ?? stagingPoint(view, 0.5);
  const ridgeAnchor = clampCell(view, cp.x + 4, cp.y + 4);
  const rampAnchor = forwardOffsetPoint(view, Math.max(0.2, stageFrac - 0.08), -5);
  const flankAnchor = forwardOffsetPoint(view, Math.min(0.65, stageFrac + 0.12), -8);

  const slots: TerraformSlot[] = [];
  for (const key of plays) {
    let slot: TerraformSlot | null = null;
    if (key === "plateau") {
      slot = ensureTerraformSlot(view, map, "plateau", plateauAnchor, 1, highGoal, used);
    } else if (key === "ridge") {
      slot = ensureTerraformSlot(view, map, "ridge", ridgeAnchor, 1, highGoal, used);
    } else if (key === "ramp") {
      slot = ensureTerraformSlot(view, map, "ramp", rampAnchor, TERRAFORM_RAMP_DELTA, 0, used);
    } else if (key === "flank") {
      slot = ensureTerraformSlot(view, map, "flank", flankAnchor, TERRAFORM_RAMP_DELTA, 0, used);
    }
    if (slot) {
      used.push({ x: slot.x, y: slot.y });
      slots.push(slot);
    }
  }

  let dozerIdx = 0;
  for (const slot of slots) {
    if (dozerIdx >= idle.length) break;
    if (isSlotComplete(view, slot)) continue;
    const cost = slot.delta === TERRAFORM_RAMP_DELTA ? view.sim.content.dozerCost : Math.max(supplyFloor, 60);
    if (plan.supply < cost) continue;
    if (!isEditablePatch(view, slot.x, slot.y)) continue;
    const dozer = idle[dozerIdx++];
    terraform(view, plan, dozer, slot.x, slot.y, slot.delta);
    plan.supply -= cost;
  }
}

/** Counts enemy composition by ascending entity id to drive adaptive counter production. */
function inspectEnemy(view: BotView): EnemyProfile {
  const e = view.sim.world.entities;
  const c = view.sim.content;
  let air = 0;
  let vehicles = 0;
  let infantry = 0;
  let turrets = 0;
  let hubs = 0;
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.team[id] === view.team || !view.canSee(id)) continue;
    if (e.type[id] === EntityType.Hub) {
      hubs++;
      continue;
    }
    if (e.type[id] === EntityType.Building) {
      if (c.bSlot[e.def[id]] === 2) turrets++;
      continue;
    }
    if (e.type[id] !== EntityType.Unit) continue;
    const def = e.def[id];
    if ((c.uFlags[def] & UnitFlag.Flying) !== 0) air++;
    else if (c.uArmor[def] === ArmorClass.Vehicle) vehicles++;
    else if (c.uArmor[def] === ArmorClass.Infantry) infantry++;
  }
  return { air, vehicles, infantry, turrets, hubs, totalCombat: air + vehicles + infantry };
}

/**
 * Picks unit roles countering the observed enemy force, filtered to completed producers.
 * `artilleryLed` (Brutal) fields two artillery per main tank unless the enemy is air-heavy.
 */
function counterRoles(view: BotView, enemy: EnemyProfile, artilleryLed: boolean): string[] {
  const hasBarracks = view.myBuildings("barracks", true).length > 0;
  const hasFoundry = view.myBuildings("foundry", true).length > 0;
  const fortified = enemy.turrets >= 2 || enemy.hubs >= 2 || (artilleryLed && enemy.turrets >= 1);
  const airHeavy = enemy.air >= 2 && enemy.air * 3 >= Math.max(1, enemy.totalCombat);
  const vehicleHeavy = enemy.vehicles >= 2 && enemy.vehicles >= enemy.infantry;

  let roles: string[];
  if (view.tier < 2) {
    roles = hasBarracks ? ["starterInfantry", "antiVehicleInfantry", "starterInfantry"] : hasFoundry ? ["scout"] : [];
  } else if (airHeavy) {
    roles = fortified
      ? ["antiAir", "antiAir", "artillery", "mainTank"]
      : ["antiAir", "antiAir", "mainTank", "mainTank"];
  } else if (artilleryLed) {
    roles = ["mainTank", "artillery", "artillery"];
    if (enemy.air >= 1) roles.push("antiAir");
  } else if (vehicleHeavy) {
    roles = fortified
      ? ["mainTank", "mainTank", "artillery", "artillery"]
      : hasBarracks
        ? ["mainTank", "mainTank", "antiVehicleInfantry", "artillery"]
        : ["mainTank", "mainTank", "mainTank", "artillery"];
  } else if (fortified) {
    roles = ["artillery", "artillery", "mainTank", "mainTank"];
  } else {
    roles = ["mainTank", "mainTank", "artillery", "mainTank"];
    if (enemy.air >= 1) roles.push("antiAir");
  }

  return roles.filter((role) => {
    const u = view.unitIndex(role);
    if (u < 0) return false;
    return view.myBuildings(view.producerOf(u), true).length > 0;
  });
}

/** Counts my alive and queued instances of unit def index `u`. */
function countAliveOrQueued(view: BotView, u: number): number {
  if (u < 0) return 0;
  const e = view.sim.world.entities;
  let total = 0;
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.owner[id] !== view.player) continue;
    if (e.isUnit(id) && e.def[id] === u) total++;
    else if (e.type[id] === EntityType.Building) {
      const q = id * PROD_QUEUE_MAX;
      for (let k = 0; k < e.prodLen[id]; k++) if (e.prodQueue[q + k] === u) total++;
    }
  }
  return total;
}

function tryTrainSuper(view: BotView, plan: Plan, armySize: number, saveThreshold: number): boolean {
  if (view.tier < 3) return false;
  const superIdx = view.unitForRole("super");
  if (superIdx < 0) return false;
  const maxAlive = view.sim.content.uMaxAlive[superIdx];
  if (maxAlive > 0 && countAliveOrQueued(view, superIdx) >= maxAlive) return false;
  if (tryTrain(view, plan, superIdx, 3)) return true;
  // Save up for the super-unit once a defending force exists.
  const cost = view.unitCost(superIdx);
  return armySize >= saveThreshold && plan.supply < cost && view.pop + view.sim.content.uPop[superIdx] <= view.popCap;
}

function withinPowerRange(view: BotView, target: CellPoint, rangeM: number, own: readonly number[]): boolean {
  if (rangeM <= 0) return true;
  const r = rangeM / 2;
  const max2 = (r - 1) * (r - 1);
  return own.some((id) => {
    const c = view.cellOf(id);
    return (c.x - target.x) ** 2 + (c.y - target.y) ** 2 <= max2;
  });
}

/** Finds the highest-value enemy cluster reachable for an offensive power. */
function bestClusterTarget(
  view: BotView,
  enemies: readonly number[],
  rangeM: number,
  own: readonly number[],
  globalRange: boolean,
): { target: CellPoint; count: number; score: number } | null {
  const e = view.sim.world.entities;
  const c = view.sim.content;
  let best: { target: CellPoint; count: number; score: number } | null = null;
  const r2 = 36; // 6-cell cluster radius
  for (let i = 0; i < enemies.length; i++) {
    const center = view.cellOf(enemies[i]);
    if (!globalRange && !withinPowerRange(view, center, rangeM, own)) continue;
    let hits = 0;
    let score = 0;
    for (let j = 0; j < enemies.length; j++) {
      const p = view.cellOf(enemies[j]);
      const dx = p.x - center.x;
      const dy = p.y - center.y;
      if (dx * dx + dy * dy <= r2) {
        hits++;
        score += Math.max(50, c.uCost[e.def[enemies[j]]]);
      }
    }
    if (!best || score > best.score || (score === best.score && hits > best.count)) {
      best = { target: center, count: hits, score };
    }
  }
  return best;
}

/** Smarter power usage for hard/brutal: cluster targeting for AoE and timing for buffs. */
function castPowersSmart(view: BotView, plan: Plan): void {
  const army = view.myArmy();
  const own = [...army, ...view.myHubs(false)];
  const front = view.centroid(army) ?? homeCell(view);
  if (!front) return;
  const enemies = view.enemyUnits();
  const baseTarget = attackTarget(view);

  for (let slot = 3; slot >= 0; slot--) {
    if (!view.powerReady(slot)) continue;
    const pw = view.powerDef(slot);
    if (!pw) continue;
    const harmful = pw.effects.some(
      (ef) =>
        ef.kind === "damage" ||
        (ef.kind === "status" && ef.affects === "enemy") ||
        (ef.kind === "terraform" && ef.delta < 0) ||
        ef.kind === "setTerrain",
    );
    const isGlobal = pw.targeting === "global" || pw.targeting === "self";
    let target: CellPoint | null = null;
    if (pw.targeting === "enemyBase") {
      target = baseTarget;
    } else if (pw.targeting === "self" || pw.targeting === "global") {
      if (harmful && enemies.length === 0) continue;
      target = harmful ? (bestClusterTarget(view, enemies, 0, own, true)?.target ?? baseTarget ?? front) : front;
    } else if (harmful) {
      const cluster = bestClusterTarget(view, enemies, pw.def.rangeM, own, isGlobal);
      if (!cluster) continue;
      if (cluster.count < 2 && cluster.score < 240) continue;
      target = cluster.target;
    } else {
      if (army.length < 4) continue;
      if (!withinPowerRange(view, front, pw.def.rangeM, own)) continue;
      target = front;
    }
    if (!target) continue;
    if (pw.targeting === "pointWithVision" && !view.isCellVisible(target.x, target.y)) continue;
    if (!hasEffectAt(view, pw.effects, target)) continue;
    const aim = baseTarget ?? { x: view.width >> 1, y: view.height >> 1 };
    plan.cmds.push({
      kind: CommandKind.CastPower,
      player: view.player,
      slot,
      cx: target.x,
      cy: target.y,
      cx2: aim.x,
      cy2: aim.y,
    });
    return;
  }
}

/** Reserves a dedicated combat unit to walk to an expansion pad so army orders don't recall it. */
function handleExpansion(view: BotView, ctx: BotContext, plan: Plan, maxHubs: number, minArmy: number): number {
  const hubs = view.myHubs(false).length;
  if (hubs >= maxHubs) {
    ctx.mem.expander = undefined;
    return -1;
  }
  const hubCost = view.buildingCost("hub");
  if (plan.supply < hubCost - 80 || view.myArmy().length < minArmy) {
    ctx.mem.expander = undefined;
    return -1;
  }
  const army = view.myArmy();
  const prev = ctx.mem.expander;
  const e = view.sim.world.entities;
  let escortId = -1;
  if (typeof prev === "number" && prev >= 0 && prev < e.highWater && e.alive[prev] && e.owner[prev] === view.player) {
    escortId = prev;
  } else {
    escortId = army[0] ?? -1;
    ctx.mem.expander = escortId >= 0 ? escortId : undefined;
  }
  if (escortId < 0) return -1;
  if (tryExpand(view, plan, [escortId])) {
    ctx.mem.expander = undefined;
    return -1;
  }
  return escortId;
}

/**
 * True while the bot should bank supply for its next hub instead of training: it is tier 2, has
 * a defending force of `minArmyValue` and is not under attack. Without this, production spends
 * every coin first and the hub is never affordable.
 */
function savingForHub(view: BotView, maxHubs: number, minArmyValue: number, underAttack: boolean): boolean {
  return (
    !underAttack &&
    view.tier >= 2 &&
    view.myHubs(false).length < maxHubs &&
    view.supply < view.buildingCost("hub") &&
    view.armyValue() >= minArmyValue &&
    view.pads().some((p) => !p.claimed)
  );
}

function sendArmyExcluding(view: BotView, plan: Plan, army: readonly number[], excludeId: number, to: CellPoint): void {
  const list = excludeId >= 0 ? army.filter((id) => id !== excludeId) : army;
  if (list.length > 0) sendArmy(view, plan, list, to);
}

/**
 * Easy AI: slow reaction cadence (every 30 ticks), max Tier 1, basic barracks + extractor,
 * starter infantry only, rarely casts powers, 1 simple forward terraform play, late push.
 */
export function easy(view: BotView, ctx: BotContext): Command[] {
  if (!shouldThink(view, ctx, 30)) return [];
  const plan = newPlan(view);
  followBuildOrder(view, plan, EASY_ORDER);
  produce(view, plan, ["starterInfantry"], 1);

  if (view.sim.stats.terraformEdits[view.player] < 1) {
    runTerraformPlays(view, ctx, plan, ["plateau"], 0.28, 3, 40);
  }

  const army = view.myArmy();
  const threat = threatAtHome(view, 16);
  const pushSize = num(ctx, "pushSize", 16);
  const pushTick = num(ctx, "pushTick", 20 * 60 * 9);
  if (threat) sendArmy(view, plan, army, threat);
  else if (army.length >= pushSize || view.tick >= pushTick) {
    const t = attackTarget(view);
    if (t) sendArmy(view, plan, army, t);
  } else {
    sendArmy(view, plan, army, stagingPoint(view, 0.25));
  }

  // Rarely casts powers: wait past 2 min, then at most once per minute.
  const lastPower = ctx.mem.lastEasyPower;
  const canCast = view.tick >= 20 * 60 * 2 && (typeof lastPower !== "number" || view.tick - lastPower >= 20 * 60);
  if (canCast) {
    const before = plan.cmds.length;
    castPowers(view, plan);
    if (plan.cmds.length > before) ctx.mem.lastEasyPower = view.tick;
  }
  return plan.cmds;
}

/**
 * Normal AI: thinks every 12 ticks, balanced 5-socket build order + Tier 2, executes 3 distinct
 * terraform plays (forward plateau, choke ridge near contested CP, ramp/bridge access),
 * casts powers and defends home / control points.
 */
export function normal(view: BotView, ctx: BotContext): Command[] {
  if (!shouldThink(view, ctx, 12)) return [];
  const plan = newPlan(view);
  const mainDone = followBuildOrder(view, plan, NORMAL_MAIN);
  const army = view.myArmy();
  const threat = threatAtHome(view, 24);
  let expander = -1;
  if (mainDone) {
    if (view.tier < 2) tryUpgrade(view, plan);
    if (view.tier >= 2) {
      if (view.myHubs(false).length < 2) expander = handleExpansion(view, ctx, plan, 2, 2);
      else followBuildOrder(view, plan, NORMAL_EXP);
      if (count(view, "turret_ground") < 1) tryBuild(view, plan, "turret_ground");
      if (view.pop + 8 >= view.popCap && count(view, "reactor") < 3) tryBuild(view, plan, "reactor");
    }
  }

  const enemy = inspectEnemy(view);
  if (view.tier >= 2) {
    const roles =
      enemy.air >= 2
        ? ["mainTank", "antiAir", "artillery", "mainTank"]
        : ["mainTank", "artillery", "mainTank", "starterInfantry"];
    if (!savingForHub(view, 2, num(ctx, "expandValue", 1400), threat !== null)) produce(view, plan, roles, 2);
  } else if (!mainDone && view.myArmy().length < 4) {
    produce(view, plan, ["starterInfantry"], 1);
  }

  if (view.tier >= 2 || view.upgrading) {
    const dozers = view.myDozers();
    const made = (ctx.mem.dozersMade as number | undefined) ?? 0;
    if (count(view, "foundry") > 0 && dozers.length < 2 && made < 2) {
      if (tryTrain(view, plan, view.unitForRole("terraformer"), 1)) ctx.mem.dozersMade = made + 1;
    }
    runTerraformPlays(view, ctx, plan, ["plateau", "ridge", "ramp"], 0.35, 2, 60);
  }

  const contest = threat ? null : controlThreat(view);
  const pushSize = num(ctx, "pushSize", 20);
  if (threat) sendArmyExcluding(view, plan, army, expander, threat);
  else if (contest) sendArmyExcluding(view, plan, army, expander, contest);
  else if (
    view.armyValue() >= num(ctx, "attackValue", 3200) ||
    army.length >= pushSize ||
    view.tick >= num(ctx, "pushTick", 20 * 60 * 9) ||
    ctx.mem.attacking
  ) {
    ctx.mem.attacking = view.armyValue() >= 900;
    const t = attackTarget(view);
    if (t) sendArmyExcluding(view, plan, army, expander, t);
  } else {
    const cp = army.length >= 4 ? nearestOpenControlPoint(view, stagingPoint(view, 0.5)) : null;
    sendArmyExcluding(view, plan, army, expander, cp ?? stagingPoint(view, 0.35));
  }

  castPowers(view, plan);
  return plan.cmds;
}

/**
 * Hard AI: thinks every 6 ticks, economy-first 5-socket build order into fast Tier 2,
 * adaptive counter-unit production, early expansion, Tier 3 transition, smart powers,
 * and high-ground + flank ramp terraform.
 */
export function hard(view: BotView, ctx: BotContext): Command[] {
  if (!shouldThink(view, ctx, 6)) return [];
  const plan = newPlan(view);
  const enemy = inspectEnemy(view);
  const mainDone = followBuildOrder(view, plan, HARD_MAIN);

  let expander = -1;
  if (mainDone) {
    tryUpgrade(view, plan);
    if (view.tier >= 2 || view.upgrading) {
      if (view.myHubs(false).length < 2) {
        expander = handleExpansion(view, ctx, plan, 2, 2);
      } else {
        followBuildOrder(view, plan, HARD_EXP);
      }
      if (enemy.air >= 1 && count(view, "turret_air") < 1) tryBuild(view, plan, "turret_air");
      if (view.pop + 10 >= view.popCap && view.popCap < 80) tryBuild(view, plan, "reactor");
    }
  }

  const army = view.myArmy();
  const threat = threatAtHome(view, 26);
  if (view.tier >= 2) {
    const t3Cost = view.sim.content.tuning.tierUpgradeCostSupply[1] ?? 600;
    const savingT3 =
      view.tier === 2 &&
      !view.upgrading &&
      view.power >= view.reactorsForNextTier() &&
      view.armyValue() >= 1800 &&
      plan.supply < t3Cost;
    const savingHub = savingForHub(view, 2, num(ctx, "expandValue", 1400), threat !== null);
    if (!savingHub && !savingT3 && !tryTrainSuper(view, plan, army.length, 6)) {
      produce(view, plan, counterRoles(view, enemy, false), 3);
    }
  } else if (!mainDone && army.length < 4) {
    produce(view, plan, ["scout"], 1);
  }

  if (view.tier >= 2 || view.upgrading) {
    const dozers = view.myDozers();
    const made = (ctx.mem.dozersMade as number | undefined) ?? 0;
    if (count(view, "foundry") > 0 && dozers.length < 2 && made < 2) {
      if (tryTrain(view, plan, view.unitForRole("terraformer"), 1)) ctx.mem.dozersMade = made + 1;
    }
    runTerraformPlays(view, ctx, plan, ["plateau", "flank", "ridge"], 0.38, 2, 60);
  }

  const contest = threat ? null : controlThreat(view);
  if (threat) {
    sendArmyExcluding(view, plan, army, expander, threat);
  } else if (contest) {
    sendArmyExcluding(view, plan, army, expander, contest);
  } else if (
    view.armyValue() >= num(ctx, "attackValue", 3200) ||
    view.tick >= num(ctx, "pushTick", 20 * 60 * 9) ||
    ctx.mem.attacking
  ) {
    ctx.mem.attacking = view.armyValue() >= 1000;
    const t = attackTarget(view);
    if (t) sendArmyExcluding(view, plan, army, expander, t);
  } else {
    const cp = army.length >= 3 ? nearestOpenControlPoint(view, stagingPoint(view, 0.5)) : null;
    sendArmyExcluding(view, plan, army, expander, cp ?? stagingPoint(view, 0.38));
  }

  castPowersSmart(view, plan);
  return plan.cmds;
}

/**
 * Brutal AI: Hard's economy with an artillery-led army, earlier Tier 3, more forward
 * positioning and a single high-ground terraform play, so supply goes into units. Its think
 * interval (4 ticks) is below the hosts' 10-tick bot cadence, so it acts no faster than Hard.
 */
export function brutal(view: BotView, ctx: BotContext): Command[] {
  if (!shouldThink(view, ctx, 4)) return [];
  const plan = newPlan(view);
  const enemy = inspectEnemy(view);
  const mainDone = followBuildOrder(view, plan, BRUTAL_MAIN);

  let expander = -1;
  if (mainDone) {
    tryUpgrade(view, plan);
    if (view.tier >= 2 || view.upgrading) {
      const hubs = view.myHubs(false).length;
      if (hubs < 2) {
        expander = handleExpansion(view, ctx, plan, 2, 2);
      } else {
        const expDone = followBuildOrder(view, plan, BRUTAL_EXP);
        if (expDone && hubs < 3) {
          expander = handleExpansion(view, ctx, plan, 3, 4);
        } else if (hubs >= 3) {
          followBuildOrder(view, plan, BRUTAL_THIRD);
        }
      }
      if (enemy.air >= 1 && count(view, "turret_air") < 1) tryBuild(view, plan, "turret_air");
      if (view.pop + 10 >= view.popCap && view.popCap < 80) tryBuild(view, plan, "reactor");
    }
  }

  const army = view.myArmy();
  const threat = threatAtHome(view, 28);
  if (view.tier >= 2) {
    const t3Cost = view.sim.content.tuning.tierUpgradeCostSupply[1] ?? 600;
    const savingT3 =
      view.tier === 2 &&
      !view.upgrading &&
      view.power >= view.reactorsForNextTier() &&
      view.armyValue() >= 1400 &&
      plan.supply < t3Cost;
    const savingHub = savingForHub(view, 2, num(ctx, "expandValue", 1400), threat !== null);
    if (!savingHub && !savingT3) {
      const savingSuper = threat ? false : tryTrainSuper(view, plan, army.length, 5);
      if (!savingSuper) {
        produce(view, plan, counterRoles(view, enemy, true), 4);
      }
    }
  } else if (!mainDone && army.length < 4) {
    produce(view, plan, ["scout"], 1);
  }

  if (view.tier >= 2 || view.upgrading) {
    const dozers = view.myDozers();
    const made = (ctx.mem.dozersMade as number | undefined) ?? 0;
    if (count(view, "foundry") > 0 && dozers.length < 2 && made < 3) {
      if (tryTrain(view, plan, view.unitForRole("terraformer"), 1)) ctx.mem.dozersMade = made + 1;
    }
    runTerraformPlays(view, ctx, plan, ["plateau"], 0.42, 2, 60);
  }

  const contest = threat ? null : controlThreat(view);
  if (threat) {
    sendArmyExcluding(view, plan, army, expander, threat);
  } else if (contest) {
    sendArmyExcluding(view, plan, army, expander, contest);
  } else if (
    view.armyValue() >= num(ctx, "attackValue", 3200) ||
    view.tick >= num(ctx, "pushTick", 20 * 60 * 9) ||
    ctx.mem.attacking
  ) {
    ctx.mem.attacking = view.armyValue() >= 900;
    const t = attackTarget(view);
    if (t) sendArmyExcluding(view, plan, army, expander, t);
  } else {
    const cp = army.length >= 2 ? nearestOpenControlPoint(view, stagingPoint(view, 0.55)) : null;
    sendArmyExcluding(view, plan, army, expander, cp ?? stagingPoint(view, 0.42));
  }

  castPowersSmart(view, plan);
  return plan.cmds;
}
