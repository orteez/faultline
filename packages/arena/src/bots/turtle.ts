/** turtle: turrets and an anchor first, army holds near home; late push with a maxed army. */
import type { Command } from "@faultline/protocol";
import type { BotView } from "../view.ts";
import {
  attackTarget,
  type BotContext,
  castPowers,
  controlThreat,
  count,
  followBuildOrder,
  newPlan,
  num,
  produce,
  sendArmy,
  stagingPoint,
  threatAtHome,
  tryBuild,
  tryUpgrade,
} from "./common.ts";

const ORDER: readonly string[] = [
  "turret_ground",
  "barracks",
  "extractor",
  "turret_anchor",
  "reactor",
  "turret_ground",
  "reactor",
  "foundry",
  "turret_air",
];

export function turtle(view: BotView, ctx: BotContext): Command[] {
  const plan = newPlan(view);
  if (followBuildOrder(view, plan, ORDER)) {
    tryUpgrade(view, plan);
    if (count(view, "reactor") < 4) tryBuild(view, plan, "reactor");
  }
  produce(
    view,
    plan,
    view.tier >= 2 ? ["mainTank", "artillery", "antiAir"] : ["antiVehicleInfantry", "starterInfantry"],
  );
  const army = view.myArmy();
  const threat = threatAtHome(view, 30);
  const contest = threat ? null : controlThreat(view);
  if (threat) sendArmy(view, plan, army, threat);
  else if (contest) sendArmy(view, plan, army, contest);
  else if (view.tick >= num(ctx, "pushTick", 20 * 60 * 10) || view.pop >= view.popCap - 4) {
    const t = attackTarget(view);
    if (t) sendArmy(view, plan, army, t);
  } else sendArmy(view, plan, army, stagingPoint(view, 0.2));
  castPowers(view, plan);
  return plan.cmds;
}
