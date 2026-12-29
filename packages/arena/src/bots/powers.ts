/**
 * Leader powers for the difficulty brain: damage and control on the densest enemy group (or
 * their structures), buffs and reinforcements when a fight is on, high ground under its own line.
 */
import type { Effect } from "@faultline/content";
import { CommandKind } from "@faultline/protocol";
import type { BotView, CellPoint } from "../view.ts";
import { hasEffectAt, type Plan } from "./common.ts";
import { centre, dist2, near, nearestThing, type Thing } from "./forces.ts";

const isHarmful = (e: Effect) =>
  e.kind === "damage" ||
  (e.kind === "status" && e.affects === "enemy") ||
  (e.kind === "terraform" && e.delta < 0) ||
  (e.kind === "setTerrain" && e.terrain !== "forest");

/** Enemy position with the most value packed around it, among those in range. */
function cluster(
  targets: readonly Thing[],
  reaches: (at: CellPoint) => boolean,
): { at: CellPoint; value: number; n: number } | null {
  let best: { at: CellPoint; value: number; n: number } | null = null;
  for (const t of targets) {
    if (!reaches(t)) continue;
    let value = 0;
    let n = 0;
    // A plain loop: this runs for every pair of targets.
    for (const o of targets) {
      if ((o.x - t.x) ** 2 + (o.y - t.y) ** 2 > 36) continue;
      value += Math.max(100, o.value);
      n++;
    }
    if (!best || value > best.value) best = { at: { x: t.x, y: t.y }, value, n };
  }
  return best;
}

export function powers(
  view: BotView,
  plan: Plan,
  army: readonly Thing[],
  mine: readonly Thing[],
  theirs: readonly Thing[],
  enemyBase: CellPoint | null,
): boolean {
  const own = [...army, ...mine.filter((t) => t.kind === "hub")];
  const units = theirs.filter((t) => t.def >= 0);
  const structures = theirs.filter((t) => t.def < 0);
  // The front: where its units are closest to the enemy.
  const enemyCentre = centre(units);
  const lead = enemyCentre ? nearestThing(army, enemyCentre) : null;
  const front = lead ? centre(near(army, lead, 8)) : centre(army);
  const facing = front ? near(units, front, 18) : [];
  const engaged = facing.length >= 2 && front !== null;

  for (let slot = 3; slot >= 0; slot--) {
    if (!view.powerReady(slot)) continue;
    const pw = view.powerDef(slot);
    if (!pw) continue;
    // An ice bridge is no attack, and the bot does not route over one: casting it only spends energy.
    if (pw.effects.every((e) => e.kind === "setTerrain" && e.onlyOn?.every((t) => t === "water"))) continue;
    const range = pw.def.rangeM;
    const reaches = (at: CellPoint) => range <= 0 || own.some((o) => dist2(o, at) <= (range / 2 - 1) ** 2);
    let target: CellPoint | null = null;
    let aim: CellPoint | null = enemyBase;
    const harmful = pw.effects.some(isHarmful);
    const raise = pw.effects.some((e) => e.kind === "terraform" && e.delta > 0);
    if (pw.targeting === "enemyBase") {
      target = enemyBase;
    } else if (raise && !harmful) {
      if (engaged && front) {
        // A ridge across its own line, square to the enemy.
        const foe = centre(facing) as CellPoint;
        const px = Math.sign(front.y - foe.y) * 5;
        const py = Math.sign(foe.x - front.x) * 5;
        target = { x: front.x - px, y: front.y - py };
        aim = { x: front.x + px, y: front.y + py };
      }
    } else if (harmful) {
      const onStructures = pw.effects.some((e) => e.kind === "damage" && (e.affects as string).includes("structures"));
      const everywhere = pw.targeting === "global" || pw.targeting === "self";
      const hit = cluster(onStructures ? [...structures, ...units] : units, everywhere ? () => true : reaches);
      // Not worth the energy on a lone unit.
      if (hit && (hit.n >= 3 || hit.value >= 400 || (onStructures && hit.n >= 2))) target = hit.at;
      if (target) aim = enemyCentre ?? enemyBase;
    } else if (engaged) {
      target = front;
      aim = centre(facing);
    }
    if (!target) continue;
    target = {
      x: Math.max(0, Math.min(view.width - 1, target.x)),
      y: Math.max(0, Math.min(view.height - 1, target.y)),
    };
    if (pw.targeting !== "global" && pw.targeting !== "self" && pw.targeting !== "enemyBase" && !reaches(target))
      continue;
    if (pw.targeting === "pointWithVision" && !view.isCellVisible(target.x, target.y)) continue;
    if (!hasEffectAt(view, pw.effects, target)) continue;
    const toward = aim ?? { x: view.width >> 1, y: view.height >> 1 };
    plan.cmds.push({
      kind: CommandKind.CastPower,
      player: view.player,
      slot,
      cx: target.x,
      cy: target.y,
      cx2: Math.max(0, Math.min(view.width - 1, toward.x)),
      cy2: Math.max(0, Math.min(view.height - 1, toward.y)),
    });
    return true;
  }
  return false;
}
