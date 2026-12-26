/** Base building, expansion and unit production for the difficulty brain. */
import { PROD_QUEUE_MAX } from "@faultline/sim";
import type { BotView } from "../view.ts";
import {
  type BotContext,
  count,
  followBuildOrder,
  type Plan,
  tryBuild,
  tryExpand,
  tryTrain,
  tryUpgrade,
} from "./common.ts";
import type { Thing } from "./forces.ts";
import type { Profile } from "./profiles.ts";

/** Enemy army as last seen, in supply value. It fades slowly, so fog does not erase it at once. */
export interface Intel {
  infantry: number;
  vehicle: number;
  air: number;
  turret: number;
  antiAir: number;
}

export function updateIntel(ctx: BotContext, theirs: readonly Thing[]): Intel {
  const now: Intel = { infantry: 0, vehicle: 0, air: 0, turret: 0, antiAir: 0 };
  for (const t of theirs) {
    if (t.kind === "infantry" || t.kind === "vehicle" || t.kind === "air" || t.kind === "turret")
      now[t.kind] += t.value;
    if (t.dedicatedAntiAir) now.antiAir += t.value;
  }
  const last = ctx.mem.intel as Intel | undefined;
  if (last) {
    for (const k of Object.keys(now) as (keyof Intel)[]) now[k] = Math.max(now[k], Math.floor(last[k] * 0.98));
  }
  ctx.mem.intel = now;
  return now;
}

/** Share of the army, by supply value, that each role should make up. */
export function armyMix(profile: Profile, intel: Intel, tierOne: boolean): Record<string, number> {
  if (!profile.counters) return { starterInfantry: 3, antiVehicleInfantry: 1, mainTank: 3, scout: 0.5 };
  const total = Math.max(1, intel.infantry + intel.vehicle + intel.air);
  const inf = intel.infantry / total;
  const veh = intel.vehicle / total;
  const air = intel.air / total;
  const mix: Record<string, number> = {
    mainTank: 3 + 3 * veh,
    antiVehicleInfantry: 0.5 + 2 * veh,
    starterInfantry: 1 + 2 * inf,
    artillery: profile.artillery * (1.5 + 2 * inf + (intel.turret >= 400 ? 2 : 0)),
    antiAir: intel.air > 0 ? 1 + 8 * air : 0,
  };
  // A tier-1 Foundry without a Barracks can only offer the scout.
  if (tierOne) mix.scout = 0.5;
  // Gunships come over the terrain from wherever they like, unless the enemy has built for them.
  if (profile.aircraft > 0 && intel.antiAir < 600) mix.aircraft = profile.aircraft;
  return mix;
}

/**
 * Trains the role furthest below its share. It saves up for that unit and does not buy something
 * cheaper, so the army ends up as asked.
 */
export function train(
  view: BotView,
  plan: Plan,
  mix: Record<string, number>,
  mine: readonly Thing[],
  cap: number,
): void {
  const c = view.sim.content;
  const roles: { u: number; weight: number; have: number }[] = [];
  for (const role of Object.keys(mix)) {
    const u = view.unitForRole(role);
    if (u < 0 || mix[role] <= 0 || c.uTier[u] > view.tier) continue;
    if (view.myBuildings(view.producerOf(u), true).length === 0) continue;
    roles.push({ u, weight: mix[role], have: 0 });
  }
  if (roles.length === 0) return;
  let total = 0;
  for (const t of mine) {
    const role = roles.find((r) => r.u === t.def);
    if (role) role.have += c.uCost[t.def];
    if (t.def >= 0 && t.kind !== "dozer") total += c.uCost[t.def];
  }
  const e = view.sim.world.entities;
  for (const t of mine) {
    if (t.kind !== "building") continue;
    for (let k = 0; k < view.queueLength(t.id); k++) {
      const u = e.prodQueue[t.id * PROD_QUEUE_MAX + k];
      const role = roles.find((r) => r.u === u);
      if (role) role.have += c.uCost[u];
      total += c.uCost[u];
    }
  }
  const weights = roles.reduce((n, r) => n + r.weight, 0);
  for (let pass = 0; pass < 4 && total < cap; pass++) {
    const order = [...roles].sort(
      (a, b) => (b.weight / weights) * (total + 300) - b.have - ((a.weight / weights) * (total + 300) - a.have),
    );
    let bought = false;
    for (const r of order) {
      if (tryTrain(view, plan, r.u, 2)) {
        r.have += c.uCost[r.u];
        total += c.uCost[r.u];
        bought = true;
        break;
      }
      // Short of supply: wait for this one. Full queue or population: try the next.
      if (plan.supply < c.uCost[r.u]) return;
    }
    if (!bought) return;
  }
}

/** Walks one unit to a free pad and claims it. Returns that unit's id so the army leaves it alone. */
export function expand(view: BotView, ctx: BotContext, plan: Plan, maxHubs: number, army: readonly Thing[]): number {
  const done = () => {
    ctx.mem.expander = undefined;
    return -1;
  };
  if (view.myHubs(false).length >= maxHubs) return done();
  if (plan.supply < view.buildingCost("hub") - 80 || army.length < 2) return done();
  const previous = ctx.mem.expander;
  let escort = army.find((t) => t.id === previous);
  if (!escort) escort = army.find((t) => t.kind !== "air");
  if (!escort) return done();
  ctx.mem.expander = escort.id;
  if (tryExpand(view, plan, [escort.id])) return done();
  return escort.id;
}

/** Everything that spends supply apart from Dozers. Returns the unit reserved for expanding. */
export function economy(
  view: BotView,
  ctx: BotContext,
  plan: Plan,
  profile: Profile,
  mine: readonly Thing[],
  intel: Intel,
  underAttack: boolean,
): number {
  const army = mine.filter((t) => t.def >= 0 && t.kind !== "dozer");
  const armyValue = army.reduce((n, t) => n + t.value, 0);
  const hubs = view.myHubs(false).length;
  const mainDone = followBuildOrder(view, plan, profile.main);
  let expander = -1;
  let saving = false;

  if (mainDone) {
    const t3Army = 1350;
    const tierReady = view.tier === 1 || (view.tick >= profile.tierThreeFrom && armyValue >= t3Army);
    if (view.tier < profile.maxTier && tierReady) tryUpgrade(view, plan);
    if (view.pop + 10 >= view.popCap && view.popCap < 80) tryBuild(view, plan, "reactor");
    if (profile.maxHubs > 1 && (view.tier >= 2 || view.upgrading)) {
      if (hubs >= 2) {
        // Hard and Brutal always field aircraft; Normal mixes in an Airpad on ~35% of matches once its 3rd reactor stands.
        if (profile.aircraft > 0 && profile.aircraft < 1 && ctx.mem.wantsAir === undefined) {
          ctx.mem.wantsAir = ctx.rng.nextRange(0, 100) < 35;
        }
        const wantsAir = profile.aircraft >= 1 || ctx.mem.wantsAir === true;
        const airpadDue =
          wantsAir &&
          count(view, "extractor") >= 3 &&
          (profile.aircraft >= 1 || count(view, "reactor") >= 3) &&
          count(view, "airpad") < 1 &&
          view.myHubs().some((h) => view.freeSlot(h, "socket") >= 0);
        // It holds the money for it: anything cheaper would take the socket first.
        if (airpadDue) tryBuild(view, plan, "airpad");
        else followBuildOrder(view, plan, profile.expansion);
        if (count(view, "turret_ground") < hubs * profile.turrets) tryBuild(view, plan, "turret_ground");
      }
      // A third base only once the second is paying and an army is out.
      const wantHubs = hubs < 2 ? 2 : armyValue >= 2500 && view.tier >= 3 ? profile.maxHubs : hubs;
      if (hubs < wantHubs) expander = expand(view, ctx, plan, wantHubs, army);
      // Without saving, production spends every coin first and the hub is never affordable.
      // It keeps holding the money until the hub is placed, while the escort walks to the pad.
      saving = !underAttack && hubs < wantHubs && armyValue >= profile.expandAt && view.pads().some((p) => !p.claimed);
    }
    if (intel.air > 0 && count(view, "turret_air") < 1) tryBuild(view, plan, "turret_air");
    if (
      !underAttack &&
      view.tier < profile.maxTier &&
      tierReady &&
      !view.upgrading &&
      view.power >= view.reactorsForNextTier() &&
      armyValue >= (view.tier === 1 ? 700 : t3Army) &&
      plan.supply < (view.sim.content.tuning.tierUpgradeCostSupply[view.tier - 1] ?? 0)
    )
      saving = true;
  }

  ctx.mem.saving = saving;
  if (saving) return expander;
  const titan = view.unitForRole("super");
  if (view.tier >= 3 && titan >= 0 && !underAttack && armyValue >= 1150) {
    const e = view.sim.world.entities;
    const producers = view.myBuildings(view.producerOf(titan), true);
    const hasSuper =
      mine.some((t) => t.def === titan) ||
      producers.some((b) => {
        for (let k = 0; k < view.queueLength(b); k++) if (e.prodQueue[b * PROD_QUEUE_MAX + k] === titan) return true;
        return false;
      });
    if (!hasSuper && producers.length > 0) {
      const superPop = view.sim.content.uPop[titan];
      if (view.pop + superPop > view.popCap && view.popCap < 80) tryBuild(view, plan, "reactor");
      if (tryTrain(view, plan, titan, 2)) {
        // Super unit queued; spend any remaining supply normally.
      } else if (producers.some((b) => view.queueLength(b) < 2)) {
        return expander;
      }
    }
  }
  // Before the producers it wants exist, a few cheap units are enough to hold the door.
  const cap = mainDone || view.tier >= 2 || army.length < 4 ? profile.armyCap : 0;
  train(view, plan, armyMix(profile, intel, view.tier === 1), mine, cap);
  return expander;
}
