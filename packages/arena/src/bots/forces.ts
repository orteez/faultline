/**
 * The bot's picture of both armies, taken once per think, and the orders it gives its own.
 * Strength is supply cost scaled by remaining health; enemies are only those the team can see.
 */
import { CommandKind, MAX_UNITS_PER_COMMAND } from "@faultline/protocol";
import { ArmorClass, CELL_POS_SHIFT, EntityType, FLAG_ATTACK_MOVE, Order, UnitFlag } from "@faultline/sim";
import type { BotView, CellPoint } from "../view.ts";
import type { Plan } from "./common.ts";

export type Kind = "infantry" | "vehicle" | "air" | "dozer" | "turret" | "building" | "hub";

export interface Thing {
  id: number;
  x: number;
  y: number;
  kind: Kind;
  value: number;
  /** Unit def index, or -1 for structures. */
  def: number;
  /** Can hit aircraft. */
  antiAir: boolean;
  /** Built to shoot aircraft. */
  dedicatedAntiAir: boolean;
}

export const dist2 = (a: CellPoint, b: CellPoint): number => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;

export function survey(view: BotView): { mine: Thing[]; theirs: Thing[] } {
  const e = view.sim.world.entities;
  const c = view.sim.content;
  const mine: Thing[] = [];
  const theirs: Thing[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id]) continue;
    const own = e.owner[id] === view.player;
    if (!own && (e.team[id] === view.team || !view.canSee(id))) continue;
    const type = e.type[id];
    const def = e.def[id];
    const t: Thing = {
      id,
      x: e.posX[id] >> CELL_POS_SHIFT,
      y: e.posY[id] >> CELL_POS_SHIFT,
      kind: "building",
      value: 0,
      def: -1,
      antiAir: false,
      dedicatedAntiAir: false,
    };
    if (e.isUnit(id)) {
      const flags = c.uFlags[def];
      t.def = def;
      t.kind =
        type === EntityType.Dozer
          ? "dozer"
          : (flags & UnitFlag.Flying) !== 0
            ? "air"
            : c.uArmor[def] === ArmorClass.Infantry
              ? "infantry"
              : "vehicle";
      // Spawned units (rifle squads from Reinforce, swarms) still have their def's cost.
      t.value = Math.floor((c.uCost[def] * e.hp[id]) / Math.max(1, c.uHp[def]));
      t.antiAir = c.uDamage[def] > 0 && (flags & UnitFlag.NoAir) === 0;
      t.dedicatedAntiAir = (flags & UnitFlag.AntiAirOnly) !== 0;
    } else if (type === EntityType.Hub) {
      t.kind = "hub";
    } else if (type === EntityType.Building) {
      if (c.bSlot[def] === 2) {
        t.kind = "turret";
        // A turret holds ground far above its price.
        t.value = c.bCost[def] * 3;
        t.antiAir = true;
      }
    } else continue;
    (own ? mine : theirs).push(t);
  }
  return { mine, theirs };
}

export function strength(things: readonly Thing[]): number {
  let v = 0;
  for (const t of things) v += t.value;
  return v;
}

export function near(things: readonly Thing[], at: CellPoint, radius: number): Thing[] {
  const r2 = radius * radius;
  return things.filter((t) => dist2(t, at) <= r2);
}

export function centre(things: readonly Thing[]): CellPoint | null {
  if (things.length === 0) return null;
  let x = 0;
  let y = 0;
  for (const t of things) {
    x += t.x;
    y += t.y;
  }
  return { x: Math.floor(x / things.length), y: Math.floor(y / things.length) };
}

export function nearestThing(things: readonly Thing[], to: CellPoint): Thing | null {
  let best: Thing | null = null;
  let bd = Number.POSITIVE_INFINITY;
  for (const t of things) {
    const d = dist2(t, to);
    if (d < bd) {
      bd = d;
      best = t;
    }
  }
  return best;
}

/**
 * Sends units somewhere, skipping those already on that order so that paths are not restarted
 * every think. An attack-move leaves units that are shooting alone; a plain move pulls them out.
 */
export function order(view: BotView, plan: Plan, units: readonly Thing[], to: CellPoint, attack = true): void {
  const e = view.sim.world.entities;
  const x = Math.max(1, Math.min(view.width - 2, to.x));
  const y = Math.max(1, Math.min(view.height - 2, to.y));
  const ids: number[] = [];
  for (const u of units) {
    const id = u.id;
    const current = e.order[id];
    const heading = e.jobX[id] === x && e.jobY[id] === y;
    if (attack) {
      if (current === Order.Attack) continue;
      if (current === Order.AttackMove && heading) continue;
    } else if (current === Order.Move && heading) continue;
    if (current === Order.Idle && (u.x - x) ** 2 + (u.y - y) ** 2 <= 9) continue;
    ids.push(id);
  }
  for (let i = 0; i < ids.length; i += MAX_UNITS_PER_COMMAND) {
    plan.cmds.push({
      kind: CommandKind.Move,
      player: view.player,
      flags: attack ? FLAG_ATTACK_MOVE : 0,
      units: ids.slice(i, i + MAX_UNITS_PER_COMMAND),
      x: x * 2 * 65536 + 65536,
      y: y * 2 * 65536 + 65536,
    });
  }
}
