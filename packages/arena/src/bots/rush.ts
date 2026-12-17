/** rush: one barracks ASAP, cheap infantry + scouts, constant attack waves at the nearest enemy hub. */
import type { Command } from "@faultline/protocol";
import type { BotView } from "../view.ts";
import {
  attackTarget,
  type BotContext,
  castPowers,
  controlThreat,
  count,
  newPlan,
  num,
  produce,
  sendArmy,
  threatAtHome,
  tryBuild,
} from "./common.ts";

export function rush(view: BotView, ctx: BotContext): Command[] {
  const plan = newPlan(view);
  const wave = num(ctx, "waveSize", 6);
  if (count(view, "barracks") < 1) tryBuild(view, plan, "barracks");
  else if (count(view, "extractor") < 1) tryBuild(view, plan, "extractor");
  else if (count(view, "barracks") < 2 && plan.supply > 250) tryBuild(view, plan, "barracks");
  else if (count(view, "reactor") < 1 && view.pop + 8 > view.popCap) tryBuild(view, plan, "reactor");
  produce(view, plan, ["starterInfantry", "antiVehicleInfantry", "starterInfantry"]);
  const army = view.myArmy();
  const threat = threatAtHome(view, 20);
  const contest = threat ? null : controlThreat(view);
  if (threat) sendArmy(view, plan, army, threat);
  else if (contest) sendArmy(view, plan, army, contest);
  else if (army.length >= wave || ctx.mem.attacking) {
    ctx.mem.attacking = army.length >= Math.max(2, wave >> 1);
    const t = attackTarget(view);
    if (t) sendArmy(view, plan, army, t);
  }
  castPowers(view, plan);
  return plan.cmds;
}
