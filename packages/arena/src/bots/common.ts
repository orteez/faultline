/**
 * Shared bot vocabulary. A bot is a pure, deterministic function of the observable world
 * (BotView) plus its own seeded Rng, params and memory → Command[]. Bots act only through
 * @faultline/protocol commands, which the arena enqueues exactly like player input.
 */
import type { Effect } from "@faultline/content";
import type { Rng } from "@faultline/fixed";
import { type Command, CommandKind, MAX_UNITS_PER_COMMAND } from "@faultline/protocol";
import { FLAG_ATTACK_MOVE, Order, SOCKET_UPGRADE, TERRAIN_NAMES } from "@faultline/sim";
import type { BotView, CellPoint } from "../view.ts";

export type BotParams = Record<string, unknown>;

export interface BotContext {
  /** Bot-private PRNG stream (seeded from match seed + slot). */
  rng: Rng;
  params: BotParams;
  /** Bot-private memory that persists between thinks (plain data only). */
  mem: Record<string, unknown>;
}

export type Bot = (view: BotView, ctx: BotContext) => Command[];

/** Spending plan for one think: what the bot believes it still has after its own commands. */
export interface Plan {
  supply: number;
  pop: number;
  cmds: Command[];
}

export function newPlan(view: BotView): Plan {
  return { supply: view.supply, pop: view.pop, cmds: [] };
}

/**
 * A numeric bot parameter. An explicit `params[k]` is used as-is; otherwise the default is
 * jittered once per match by ±`params.jitter` percent (default 15, 0 disables) from the bot's
 * seeded Rng, so different seeds play measurably different games even on a fixed map.
 */
export function num(ctx: BotContext, k: string, d: number): number {
  const v = ctx.params[k];
  if (typeof v === "number") return v;
  const key = `$${k}`;
  const memo = ctx.mem[key];
  if (typeof memo === "number") return memo;
  const j = typeof ctx.params.jitter === "number" ? Math.max(0, Math.trunc(ctx.params.jitter as number)) : 15;
  const scaled = (d * (100 + (j > 0 ? ctx.rng.nextRange(-j, j + 1) : 0))) / 100;
  const out = Number.isInteger(d) ? Math.round(scaled) : scaled;
  ctx.mem[key] = out;
  return out;
}

const toQ16 = (cell: number) => cell * 2 * 65536 + 65536;

/** Move (attack-move by default) in chunks of ≤ 255 units. */
export function moveUnits(view: BotView, plan: Plan, units: readonly number[], to: CellPoint, attack = true): void {
  for (let i = 0; i < units.length; i += MAX_UNITS_PER_COMMAND) {
    plan.cmds.push({
      kind: CommandKind.Move,
      player: view.player,
      flags: attack ? FLAG_ATTACK_MOVE : 0,
      units: units.slice(i, i + MAX_UNITS_PER_COMMAND),
      x: toQ16(to.x),
      y: toQ16(to.y),
    });
  }
}

/** Attack-move units that are not already heading to `to` (avoids re-issuing every think). */
export function sendArmy(view: BotView, plan: Plan, units: readonly number[], to: CellPoint): void {
  const e = view.sim.world.entities;
  const out = units.filter((id) => {
    if (e.order[id] === Order.AttackMove) return e.jobX[id] !== to.x || e.jobY[id] !== to.y;
    if (e.order[id] === Order.Attack) return false;
    return e.order[id] !== Order.Terraform;
  });
  if (out.length > 0) moveUnits(view, plan, out, to, true);
}

/** Number of my buildings of a def (including under construction). */
export function count(view: BotView, building: string): number {
  return view.myBuildings(building).length;
}

/** Builds `building` in the first hub with a free slot (and a free node for extractors). */
export function tryBuild(view: BotView, plan: Plan, building: string): boolean {
  const b = view.buildingIndex(building);
  const c = view.sim.content;
  const cost = c.bCost[b];
  if (plan.supply < cost) return false;
  const kind = c.bSlot[b] === 2 ? "turret" : "socket";
  for (const hub of view.myHubs()) {
    if (c.bRequiresNode[b] && !view.hasFreeNode(hub)) continue;
    const slot = view.freeSlot(hub, kind);
    if (slot < 0) continue;
    plan.cmds.push({ kind: CommandKind.Build, player: view.player, hub, socket: slot, buildingType: b });
    plan.supply -= cost;
    return true;
  }
  return false;
}

/** Queues one unit (index) at a completed producer with a short queue. */
export function tryTrain(view: BotView, plan: Plan, u: number, maxQueue = 2): boolean {
  if (u < 0) return false;
  const c = view.sim.content;
  if (plan.supply < c.uCost[u] || plan.pop + c.uPop[u] > view.popCap || c.uTier[u] > view.tier) return false;
  if (c.uFaction[u] !== view.faction) return false;
  for (const b of view.myBuildings(view.producerOf(u), true)) {
    if (view.queueLength(b) >= maxQueue) continue;
    plan.cmds.push({ kind: CommandKind.Train, player: view.player, building: b, unitType: u, count: 1 });
    plan.supply -= c.uCost[u];
    plan.pop += c.uPop[u];
    return true;
  }
  return false;
}

/** Starts the next tier upgrade when reactors allow it. */
export function tryUpgrade(view: BotView, plan: Plan): boolean {
  if (view.upgrading || view.tier >= 3) return false;
  const need = view.reactorsForNextTier();
  const cost = view.sim.content.tuning.tierUpgradeCostSupply[view.tier - 1] ?? 0;
  if (need < 0 || view.power < need || plan.supply < cost) return false;
  const hub = view.myHubs()[0];
  if (hub === undefined) return false;
  plan.cmds.push({ kind: CommandKind.Build, player: view.player, hub, socket: SOCKET_UPGRADE, buildingType: 0 });
  plan.supply -= cost;
  return true;
}

/** Sends a unit to the nearest free expansion pad and claims it when affordable. */
export function tryExpand(view: BotView, plan: Plan, escort: readonly number[]): boolean {
  const hubCost = view.buildingCost("hub");
  if (plan.supply < hubCost || escort.length === 0) return false;
  const home = homeCell(view);
  if (!home) return false;
  let best = -1;
  let bd = Number.POSITIVE_INFINITY;
  for (const p of view.pads()) {
    if (p.claimed) continue;
    const d = (p.x - home.x) ** 2 + (p.y - home.y) ** 2;
    if (d < bd) {
      bd = d;
      best = p.i;
    }
  }
  if (best < 0) return false;
  const pad = view.pads()[best];
  const u = view.nearest(escort, pad.x, pad.y);
  const at = view.cellOf(u);
  if ((at.x - pad.x) ** 2 + (at.y - pad.y) ** 2 > 100) {
    moveUnits(view, plan, [u], pad, false);
    return false;
  }
  plan.cmds.push({
    kind: CommandKind.Build,
    player: view.player,
    hub: best,
    socket: 0,
    buildingType: view.buildingIndex("hub"),
  });
  plan.supply -= hubCost;
  return true;
}

export function homeCell(view: BotView): CellPoint | null {
  const hubs = view.myHubs(false);
  return hubs.length > 0 ? view.cellOf(hubs[0]) : null;
}

/** A point `frac` (0..1) of the way from my home toward the map centre. */
export function stagingPoint(view: BotView, frac: number): CellPoint {
  const home = homeCell(view) ?? { x: view.width >> 1, y: view.height >> 1 };
  const mx = view.width >> 1;
  const my = view.height >> 1;
  return { x: Math.round(home.x + (mx - home.x) * frac), y: Math.round(home.y + (my - home.y) * frac) };
}

/**
 * Nearest enemy hub to my home (or the nearest enemy unit), as a cell. Under fog: a visible
 * hub, else a remembered one, else a visible unit, else somewhere worth scouting.
 */
export function attackTarget(view: BotView): CellPoint | null {
  const home = homeCell(view) ?? { x: view.width >> 1, y: view.height >> 1 };
  const hubs = view.enemyHubs();
  const h = view.nearest(hubs, home.x, home.y);
  if (h >= 0) return view.cellOf(h);
  if (view.fog) {
    let best: CellPoint | null = null;
    let bd = Number.POSITIVE_INFINITY;
    for (const c of view.rememberedEnemyHubs()) {
      const d = (c.x - home.x) ** 2 + (c.y - home.y) ** 2;
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    if (best) return best;
  }
  const u = view.nearest(view.enemyUnits(), home.x, home.y);
  if (u >= 0) return view.cellOf(u);
  return view.fog ? view.scoutTarget(home) : null;
}

/** Enemy units within `r` cells of any of my hubs → their centroid, else null. */
export function threatAtHome(view: BotView, r: number): CellPoint | null {
  const hubs = view.myHubs(false).map((h) => view.cellOf(h));
  const near = view.enemyUnits().filter((id) => {
    const c = view.cellOf(id);
    return hubs.some((h) => (h.x - c.x) ** 2 + (h.y - c.y) ** 2 <= r * r);
  });
  return view.centroid(near);
}

/** Uncaptured (or enemy) control point nearest to `from`. */
export function nearestOpenControlPoint(view: BotView, from: CellPoint): CellPoint | null {
  let best: CellPoint | null = null;
  let bd = Number.POSITIVE_INFINITY;
  for (const cp of view.controlPoints()) {
    if (cp.owner === view.team) continue;
    const d = (cp.x - from.x) ** 2 + (cp.y - from.y) ** 2;
    if (d < bd) {
      bd = d;
      best = { x: cp.x, y: cp.y };
    }
  }
  return best;
}

function withinRange(view: BotView, target: CellPoint, rangeM: number, own: readonly number[]): boolean {
  if (rangeM <= 0) return true;
  const r = rangeM / 2;
  return own.some((id) => {
    const c = view.cellOf(id);
    return (c.x - target.x) ** 2 + (c.y - target.y) ** 2 <= (r - 1) * (r - 1);
  });
}

/**
 * False when a power would do nothing at `target`: every effect converts terrain that is not
 * there (Mara's Freeze on dry land), so casting it only wastes Command Energy.
 */
export function hasEffectAt(view: BotView, effects: readonly Effect[], target: CellPoint): boolean {
  const w = view.sim.world;
  const terrain = TERRAIN_NAMES[w.terrain[target.y * w.width + target.x]];
  return effects.some((e) => e.kind !== "setTerrain" || !e.onlyOn || e.onlyOn.some((t) => t === terrain));
}

/**
 * Casts every ready power at a sensible target derived from its effects:
 * harmful effects at the enemy cluster nearest my army, buffs / raises / spawns on my army.
 */
export function castPowers(view: BotView, plan: Plan): void {
  const army = view.myArmy();
  const own = [...army, ...view.myHubs(false)];
  const front = view.centroid(army) ?? homeCell(view);
  if (!front) return;
  const enemies = view.enemyUnits();
  const foe = view.nearest(enemies, front.x, front.y);
  const enemyAt = foe >= 0 ? view.cellOf(foe) : attackTarget(view);
  for (let slot = 3; slot >= 0; slot--) {
    if (!view.powerReady(slot)) continue;
    const pw = view.powerDef(slot);
    if (!pw) continue;
    const harmful = pw.effects.some(
      (e) =>
        e.kind === "damage" ||
        (e.kind === "status" && e.affects === "enemy") ||
        (e.kind === "terraform" && e.delta < 0) ||
        (e.kind === "setTerrain" && e.terrain !== "forest"),
    );
    let target: CellPoint | null = harmful ? enemyAt : front;
    if (pw.targeting === "global" || pw.targeting === "self") target = front;
    if (pw.targeting === "enemyBase") target = attackTarget(view);
    if (!target) continue;
    if (pw.targeting === "pointWithVision" && !view.isCellVisible(target.x, target.y)) continue;
    if (!hasEffectAt(view, pw.effects, target)) continue;
    if (harmful && foe < 0 && pw.targeting !== "enemyBase" && pw.targeting !== "global") continue;
    if (pw.targeting !== "global" && pw.targeting !== "enemyBase" && pw.targeting !== "self") {
      if (!withinRange(view, target, pw.def.rangeM, own)) continue;
    }
    // Lines aim from the target toward the enemy (or away from home for buffs).
    const aim = enemyAt ?? { x: view.width >> 1, y: view.height >> 1 };
    plan.cmds.push({
      kind: CommandKind.CastPower,
      player: view.player,
      slot,
      cx: target.x,
      cy: target.y,
      cx2: aim.x,
      cy2: aim.y,
    });
    return; // one power per think
  }
}

/**
 * Standard macro: trains toward an even mix of `roles` (listed roles may repeat to weight
 * them). Picks the role with the fewest alive units per weight and saves up for it rather
 * than spending on whatever is cheapest.
 */
export function produce(view: BotView, plan: Plan, roles: readonly string[], maxQueue = 2): void {
  const e = view.sim.world.entities;
  const units: number[] = [];
  const weight: number[] = [];
  for (const r of roles) {
    const u = view.unitIndex(r);
    if (u < 0 || view.sim.content.uTier[u] > view.tier) continue;
    const k = units.indexOf(u);
    if (k >= 0) weight[k]++;
    else {
      units.push(u);
      weight.push(1);
    }
  }
  if (units.length === 0) return;
  const have = units.map(() => 0);
  for (const id of view.myUnits()) {
    const k = units.indexOf(e.def[id]);
    if (k >= 0) have[k]++;
  }
  for (let pass = 0; pass < 3; pass++) {
    let pick = 0;
    for (let k = 1; k < units.length; k++) if (have[k] * weight[pick] < have[pick] * weight[k]) pick = k;
    if (!tryTrain(view, plan, units[pick], maxQueue)) return;
    have[pick]++;
  }
}

/** Dozer terraform at (x, y): raise (+1) or lower (-1) a 3x3 area. */
export function terraform(view: BotView, plan: Plan, dozer: number, x: number, y: number, delta: number): void {
  plan.cmds.push({ kind: CommandKind.Terraform, player: view.player, unit: dozer, cx: x, cy: y, radius: 1, delta });
}

/**
 * Walks a build order with cumulative counts ("extractor" twice = 2 extractors) and tries the
 * first unmet entry. Returns true when every entry is already met.
 */
export function followBuildOrder(view: BotView, plan: Plan, order: readonly string[]): boolean {
  const want = new Map<string, number>();
  for (const b of order) {
    const n = (want.get(b) ?? 0) + 1;
    want.set(b, n);
    if (count(view, b) < n) {
      if (b === "extractor" && !view.myHubs().some((h) => view.hasFreeNode(h))) continue;
      tryBuild(view, plan, b);
      return false;
    }
  }
  return true;
}

/**
 * If an enemy team holds enough control points to start (or run) the hold-to-win clock,
 * returns the enemy-held point nearest my army so the bot can contest it.
 */
export function controlThreat(view: BotView): CellPoint | null {
  const need = view.sim.content.cpToHold;
  const held = new Map<number, number>();
  for (const cp of view.controlPoints()) if (cp.owner !== 255) held.set(cp.owner, (held.get(cp.owner) ?? 0) + 1);
  let worst = -1;
  for (const [team, n] of held) if (team !== view.team && n >= need - 1) worst = team;
  if (worst < 0) return null;
  const from = view.centroid(view.myArmy()) ?? homeCell(view);
  if (!from) return null;
  let best: CellPoint | null = null;
  let bd = Number.POSITIVE_INFINITY;
  for (const cp of view.controlPoints()) {
    if (cp.owner !== worst) continue;
    const d = (cp.x - from.x) ** 2 + (cp.y - from.y) ** 2;
    if (d < bd) {
      bd = d;
      best = { x: cp.x, y: cp.y };
    }
  }
  return best;
}
