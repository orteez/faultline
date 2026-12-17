/**
 * terraformer: builds Dozers and raises a high-ground plateau at a forward staging point
 * (toward the centre), parks the army on it, uses terraform powers, then pushes.
 */
import type { Command } from "@faultline/protocol";
import type { BotView } from "../view.ts";
import {
  attackTarget,
  type BotContext,
  castPowers,
  controlThreat,
  followBuildOrder,
  newPlan,
  num,
  produce,
  sendArmy,
  stagingPoint,
  terraform,
  threatAtHome,
  tryTrain,
  tryUpgrade,
} from "./common.ts";

const ORDER: readonly string[] = ["barracks", "extractor", "foundry", "reactor", "reactor"];

export function terraformer(view: BotView, ctx: BotContext): Command[] {
  const plan = newPlan(view);
  if (followBuildOrder(view, plan, ORDER)) tryUpgrade(view, plan);
  const dozers = view.myDozers();
  const made = (ctx.mem.dozersMade as number | undefined) ?? 0;
  if (dozers.length < num(ctx, "dozers", 2) && made < num(ctx, "maxDozers", 6)) {
    if (tryTrain(view, plan, view.unitForRole("terraformer"), 1)) ctx.mem.dozersMade = made + 1;
  }
  produce(
    view,
    plan,
    view.tier >= 2 ? ["mainTank", "artillery", "starterInfantry"] : ["starterInfantry", "antiVehicleInfantry"],
  );

  // Plateau target: a 5x5 block at the staging point, raised to `targetHeight`.
  // Offset sideways from the hub→centre lane: lane cells are bedrock and can't be raised.
  const lane = stagingPoint(view, num(ctx, "stageFrac", 0.4));
  const home = stagingPoint(view, 0);
  const off = num(ctx, "laneOffset", 6);
  const horizontal = Math.abs(lane.x - home.x) >= Math.abs(lane.y - home.y);
  const stage = horizontal ? { x: lane.x, y: lane.y + off } : { x: lane.x + off, y: lane.y };
  const want = Math.min(7, num(ctx, "targetHeight", view.sim.content.tuning.highGroundLevel + 1));
  const spots = [
    { x: stage.x - 1, y: stage.y - 1 },
    { x: stage.x + 2, y: stage.y - 1 },
    { x: stage.x - 1, y: stage.y + 2 },
    { x: stage.x + 2, y: stage.y + 2 },
  ];
  // Dozers only work once the army holds the site (they are unarmed).
  const guards = view.myArmy().filter((id) => {
    const c = view.cellOf(id);
    return (c.x - stage.x) ** 2 + (c.y - stage.y) ** 2 <= 144;
  }).length;
  let k = 0;
  for (const d of dozers) {
    if (!view.isIdle(d) || guards < num(ctx, "guards", 4)) continue;
    // Pick the lowest spot that still needs raising (spread dozers over spots).
    for (let j = 0; j < spots.length; j++) {
      const s = spots[(k + j) % spots.length];
      if (s.x < 1 || s.y < 1 || s.x >= view.width - 1 || s.y >= view.height - 1) continue;
      if (view.heightAt(s.x, s.y) < want && plan.supply >= 40) {
        terraform(view, plan, d, s.x, s.y, 1);
        plan.supply -= 40;
        k++;
        break;
      }
    }
  }
  const army = view.myArmy();
  const threat = threatAtHome(view, 24);
  const contest = threat ? null : controlThreat(view);
  if (threat) sendArmy(view, plan, army, threat);
  else if (contest) sendArmy(view, plan, army, contest);
  else if (army.length >= num(ctx, "pushSize", 12) || view.tick >= num(ctx, "pushTick", 20 * 60 * 9)) {
    const t = attackTarget(view);
    if (t) sendArmy(view, plan, army, t);
  } else sendArmy(view, plan, army, stage);
  castPowers(view, plan);
  return plan.cmds;
}
