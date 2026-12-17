/** random: a seeded random-legal-ish action each think. Useful as a floor and as a fuzzer. */
import { type Command, CommandKind } from "@faultline/protocol";
import type { BotView } from "../view.ts";
import { type BotContext, castPowers, moveUnits, newPlan, terraform, tryBuild, tryTrain } from "./common.ts";

export function random(view: BotView, ctx: BotContext): Command[] {
  const plan = newPlan(view);
  const rng = ctx.rng;
  const c = view.sim.content;
  const roll = rng.nextRange(0, 100);
  if (roll < 30) {
    const buildable = c.source.buildings.filter((b) => b.buildable && b.slot !== "pad");
    tryBuild(view, plan, buildable[rng.nextRange(0, buildable.length)].id);
  } else if (roll < 65) {
    const mine = c.units.map((_, i) => i).filter((i) => c.uFaction[i] === view.faction);
    tryTrain(view, plan, mine[rng.nextRange(0, mine.length)], 3);
  } else if (roll < 90) {
    const army = view.myArmy();
    if (army.length > 0) {
      const n = rng.nextRange(1, army.length + 1);
      const pick = army.slice(0, n);
      const enemies = view.enemyHubs();
      const to =
        enemies.length > 0 && rng.chance(1, 2)
          ? view.cellOf(enemies[rng.nextRange(0, enemies.length)])
          : { x: rng.nextRange(0, view.width), y: rng.nextRange(0, view.height) };
      moveUnits(view, plan, pick, to, rng.chance(3, 4));
    }
  } else if (roll < 95) {
    const dozers = view.myDozers();
    if (dozers.length > 0) {
      const d = dozers[rng.nextRange(0, dozers.length)];
      const at = view.cellOf(d);
      const x = Math.max(1, Math.min(view.width - 2, at.x + rng.nextRange(-8, 9)));
      const y = Math.max(1, Math.min(view.height - 2, at.y + rng.nextRange(-8, 9)));
      terraform(view, plan, d, x, y, rng.chance(1, 2) ? 1 : -1);
    }
  } else if (view.tier < 3) {
    const hub = view.myHubs()[0];
    if (hub !== undefined)
      plan.cmds.push({ kind: CommandKind.Build, player: view.player, hub, socket: 255, buildingType: 0 });
  }
  castPowers(view, plan);
  return plan.cmds;
}
