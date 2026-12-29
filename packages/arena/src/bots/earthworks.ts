/**
 * Dozers: raise firing positions on the bot's side of the points it fights over, keep the
 * Dozers out of the fight, and tell the army where those positions are.
 */
import { CommandKind } from "@faultline/protocol";
import { CellFlag, MAX_HEIGHT, TerrainType } from "@faultline/sim";
import type { BotView, CellPoint } from "../view.ts";
import { type BotContext, type Plan, terraform, tryTrain } from "./common.ts";
import { near, order, strength, type Thing } from "./forces.ts";

export interface Site extends CellPoint {
  /** The control point this position overlooks. */
  cp: number;
  want: number;
}

/** Every cell of the 3×3 patch can be raised by this player. */
function editable(view: BotView, cx: number, cy: number): boolean {
  if (cx < 1 || cy < 1 || cx >= view.width - 1 || cy >= view.height - 1) return false;
  const w = view.sim.world;
  const others = ~(1 << view.player) & 0xff;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const i = (cy + dy) * w.width + (cx + dx);
      if ((w.flags[i] & (CellFlag.Bedrock | CellFlag.Footprint | CellFlag.Ramp)) !== 0) return false;
      if (w.terrain[i] === TerrainType.Bedrock || w.terrain[i] === TerrainType.Water) return false;
      if ((w.anchor[i] & others) !== 0) return false;
    }
  }
  return true;
}

/** The nearest buildable patch a few cells from the point, on the side facing home. */
function findSite(view: BotView, cp: CellPoint, home: CellPoint): CellPoint | null {
  const at = {
    x: cp.x + Math.sign(home.x - cp.x) * (Math.abs(home.x - cp.x) > 6 ? 4 : 0),
    y: cp.y + Math.sign(home.y - cp.y) * (Math.abs(home.y - cp.y) > 6 ? 4 : 0),
  };
  for (let r = 0; r <= 6; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (editable(view, at.x + dx, at.y + dy)) return { x: at.x + dx, y: at.y + dy };
      }
    }
  }
  return null;
}

/** Positions already chosen, built or not. */
export function sites(ctx: BotContext): Site[] {
  let list = ctx.mem.sites as Site[] | undefined;
  if (!list) {
    list = [];
    ctx.mem.sites = list;
  }
  return list;
}

export function earthworks(
  view: BotView,
  ctx: BotContext,
  plan: Plan,
  wanted: number,
  home: CellPoint,
  mine: readonly Thing[],
  theirs: readonly Thing[],
  army: readonly Thing[],
): void {
  if (wanted <= 0) return;
  const dozers = mine.filter((t) => t.kind === "dozer");
  const armyValue = strength(army);
  const made = (ctx.mem.dozersMade as number | undefined) ?? 0;
  // Lost Dozers are replaced once, not forever.
  // One at a time, and only behind an army: a Dozer is supply that does not fight.
  if (
    view.tier >= 2 &&
    !ctx.mem.saving &&
    dozers.length < wanted &&
    made <= wanted &&
    army.length >= 6 &&
    armyValue >= 1100 * (dozers.length + 1)
  ) {
    if (tryTrain(view, plan, view.unitForRole("terraformer"), 1)) ctx.mem.dozersMade = made + 1;
  }
  if (dozers.length === 0) return;

  const list = sites(ctx);
  // The centre first, then the points on this side.
  const points = view.controlPoints().sort((a, b) => {
    const centreOf = (p: CellPoint) => (p.x - (view.width >> 1)) ** 2 + (p.y - (view.height >> 1)) ** 2;
    const fromHome = (p: CellPoint) => (p.x - home.x) ** 2 + (p.y - home.y) ** 2;
    // The middle point may be given as the cell beside the exact centre.
    const outer = (p: CellPoint) => (centreOf(p) > 2 ? 1 : 0);
    return outer(a) - outer(b) || fromHome(a) - fromHome(b);
  });
  for (const cp of points.slice(0, 3)) {
    if (list.some((s) => s.cp === cp.i)) continue;
    const at = findSite(view, cp, home);
    if (at) list.push({ ...at, cp: cp.i, want: Math.min(MAX_HEIGHT, view.heightAt(at.x, at.y) + 2) });
  }

  const enemies = theirs.filter((t) => t.value > 0);
  for (const d of dozers) {
    if (near(enemies, d, 12).length > 0) {
      order(view, plan, [d], home, false);
      continue;
    }
    // Never out of the money being put by for a base or a tier.
    if (!view.isIdle(d.id) || plan.supply < 120 || ctx.mem.saving) continue;
    const site = list.find(
      (s) => view.heightAt(s.x, s.y) < s.want && editable(view, s.x, s.y) && near(enemies, s, 14).length === 0,
    );
    if (site) {
      terraform(view, plan, d.id, site.x, site.y, 1);
      plan.supply -= view.sim.content.dozerCost;
    } else if (view.sim.stats.terraformEdits[view.player] === 0) {
      // Nothing to raise near any point: make a position in front of home instead.
      const x = home.x + Math.sign((view.width >> 1) - home.x) * 10;
      const y = home.y + Math.sign((view.height >> 1) - home.y) * 4;
      if (editable(view, x, y))
        plan.cmds.push({
          kind: CommandKind.Terraform,
          player: view.player,
          unit: d.id,
          cx: x,
          cy: y,
          radius: 1,
          delta: 1,
        });
    }
  }
}
