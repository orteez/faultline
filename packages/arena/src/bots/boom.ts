/** boom: economy first (extractors, reactors, tier 2, expansion), then a big tank army. */
import type { Command } from "@faultline/protocol";
import type { BotView } from "../view.ts";
import {
  attackTarget,
  type BotContext,
  castPowers,
  controlThreat,
  followBuildOrder,
  nearestOpenControlPoint,
  newPlan,
  num,
  produce,
  sendArmy,
  stagingPoint,
  threatAtHome,
  tryExpand,
  tryUpgrade,
} from "./common.ts";

const MAIN = ["extractor", "extractor", "reactor", "reactor", "foundry"];
const EXPANSION = [...MAIN, "barracks", "extractor", "extractor", "reactor", "reactor"];

export function boom(view: BotView, ctx: BotContext): Command[] {
  const plan = newPlan(view);
  if (followBuildOrder(view, plan, MAIN)) {
    tryUpgrade(view, plan);
    if (view.myHubs(false).length < 2) tryExpand(view, plan, view.myArmy().slice(0, 1));
    else followBuildOrder(view, plan, EXPANSION);
  }
  if (view.tier >= 2) {
    // Anti-air only once there is something in the air to shoot.
    const air = view.enemyUnits().some((id) => view.isFlying(id));
    produce(view, plan, air ? ["mainTank", "antiAir", "mainTank", "artillery"] : ["mainTank", "mainTank", "artillery"]);
  } else if (view.myArmy().length < num(ctx, "earlyArmy", 6)) produce(view, plan, ["scout"]);
  const army = view.myArmy();
  const threat = threatAtHome(view, 24);
  const attackAt = num(ctx, "attackTick", 20 * 60 * 8);
  const contest = threat ? null : controlThreat(view);
  if (threat) sendArmy(view, plan, army, threat);
  else if (contest) sendArmy(view, plan, army, contest);
  else if (view.armyValue() >= num(ctx, "attackValue", 3000) || view.tick >= attackAt) {
    const t = attackTarget(view);
    if (t) sendArmy(view, plan, army, t);
  } else {
    const cp = nearestOpenControlPoint(view, stagingPoint(view, 0.5));
    sendArmy(view, plan, army, cp ?? stagingPoint(view, 0.35));
  }
  castPowers(view, plan);
  return plan.cmds;
}
