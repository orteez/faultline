/**
 * Where the difficulty brain's army goes: defend the base, deny the control-point clock, take
 * points, attack on one or two fronts, and get out of fights it is losing.
 */
import { UnitFlag } from "@faultline/sim";
import type { BotView, CellPoint } from "../view.ts";
import { attackTarget, type BotContext, homeCell, num, type Plan, stagingPoint } from "./common.ts";
import { sites } from "./earthworks.ts";
import { centre, dist2, near, nearestThing, order, strength, type Thing } from "./forces.ts";
import type { Profile } from "./profiles.ts";

/** How long a group that fell back stays back before it may advance again. */
const REGROUP_TICKS = 240;
/** The first moments belong to the base: nobody marches out to meet a player who is still building. */
const OPENING_TICKS = 20 * 45;
/** A flanking group gives up on its waypoint after this long. */
const FLANK_TICKS = 700;

interface Memory {
  attacking: boolean;
  flank: number[];
  /** Tick the flank group formed. */
  flankSince: number;
  flankArrived: boolean;
  /** Tick until which each named group is falling back. */
  back: Record<string, number>;
}

function memory(ctx: BotContext): Memory {
  let m = ctx.mem.war as Memory | undefined;
  if (!m) {
    m = { attacking: false, flank: [], flankSince: 0, flankArrived: false, back: {} };
    ctx.mem.war = m;
  }
  return m;
}

function remove(pool: Thing[], out: readonly Thing[]): void {
  const gone = new Set(out);
  let n = 0;
  for (const t of pool) if (!gone.has(t)) pool[n++] = t;
  pool.length = n;
}

/** Removes and returns the `n` units of `pool` nearest to `to`. */
function detach(pool: Thing[], to: CellPoint, n: number): Thing[] {
  const picked = [...pool].sort((a, b) => dist2(a, to) - dist2(b, to) || a.id - b.id).slice(0, Math.max(0, n));
  remove(pool, picked);
  return picked;
}

/** Where the army waits: the point it most wants to hold, from the raised position if built. */
function holdPoint(view: BotView, ctx: BotContext, army: readonly Thing[]): CellPoint {
  if (army.length < 4 || view.tick < OPENING_TICKS) return stagingPoint(view, 0.25);
  const points = view.controlPoints();
  const mid = { x: view.width >> 1, y: view.height >> 1 };
  const home = homeCell(view) ?? mid;
  // Free or enemy points first, nearest the middle; with all of them held, the foremost own one.
  const open = points.filter((p) => p.owner !== view.team);
  const pool = open.length > 0 ? open : points;
  let best = pool[0];
  for (const p of pool) {
    if (dist2(p, mid) + dist2(p, home) / 2 < dist2(best, mid) + dist2(best, home) / 2) best = p;
  }
  if (!best) return stagingPoint(view, 0.35);
  if (best.owner === view.team) {
    const site = sites(ctx).find((s) => s.cp === best.i);
    if (site && view.heightAt(site.x, site.y) >= site.want) return site;
  }
  return best;
}

/** A point out to one side of the straight line from home to the target. */
function sidePoint(view: BotView, home: CellPoint, target: CellPoint, away: CellPoint): CellPoint {
  const mx = (home.x + target.x) >> 1;
  const my = (home.y + target.y) >> 1;
  const px = Math.round((target.y - home.y) * 0.4);
  const py = Math.round((home.x - target.x) * 0.4);
  const clamp = (v: number, max: number) => Math.max(6, Math.min(max - 7, v));
  const a = { x: clamp(mx + px, view.width), y: clamp(my + py, view.height) };
  const b = { x: clamp(mx - px, view.width), y: clamp(my - py, view.height) };
  return dist2(a, away) >= dist2(b, away) ? a : b;
}

export function command(
  view: BotView,
  ctx: BotContext,
  plan: Plan,
  profile: Profile,
  mine: readonly Thing[],
  theirs: readonly Thing[],
  expander: number,
): void {
  const m = memory(ctx);
  const home = homeCell(view);
  if (!home) return;
  const hubs = mine.filter((t) => t.kind === "hub");
  const army = mine.filter((t) => t.def >= 0 && t.kind !== "dozer" && t.id !== expander);
  if (army.length === 0) return;
  const ground = army.filter((t) => t.kind !== "air");
  const air = army.filter((t) => t.kind === "air");
  const foes = theirs.filter((t) => t.value > 0);
  const enemyUnits = theirs.filter((t) => t.def >= 0);
  const enemyHome = attackTarget(view) ?? stagingPoint(view, 1.8);
  const rally = stagingPoint(view, 0.2);

  /** Sends a group on, unless it has run into more than it can beat away from home. */
  const advance = (name: string, group: readonly Thing[], to: CellPoint, committed = false): void => {
    const at = centre(group);
    if (!at) return;
    if (profile.retreatAt > 0 && !committed && !hubs.some((h) => dist2(h, at) <= 22 * 22)) {
      // Measured from the unit nearest the enemy, so a long column does not hide a fight.
      const foe = nearestThing(foes, at);
      const tip = foe ? nearestThing(group, foe) : null;
      if (tip && foe && dist2(tip, foe) <= 16 * 16) {
        const ours = strength(near(mine, tip, 16));
        const them = strength(near(foes, tip, 16));
        if (them > ours * profile.retreatAt) m.back[name] = view.tick + REGROUP_TICKS;
      }
    }
    if (view.tick < (m.back[name] ?? 0) && !committed) {
      order(view, plan, group, rally, false);
      return;
    }
    // Units do not march off one at a time into an army: they gather until they are its match.
    if (profile.retreatAt > 0 && !committed && !hubs.some((h) => dist2(h, to) <= 30 * 30)) {
      if (strength(near(foes, to, 18)) > strength(group)) {
        order(view, plan, group, stagingPoint(view, 0.35));
        return;
      }
    }
    order(view, plan, group, to);
  };

  // Gunships strike where there is no anti-air: Dozers and artillery first, then outlying bases.
  if (air.length > 0) {
    const guns = foes.filter((t) => t.antiAir);
    const flags = view.sim.content.uFlags;
    const soft = enemyUnits.filter(
      (t) => t.kind === "dozer" || (flags[t.def] & UnitFlag.NoAir) !== 0 || t.kind === "infantry",
    );
    const at = centre(air) as CellPoint;
    const bases = theirs.filter((t) => t.kind === "hub" && near(guns, t, 12).length === 0);
    const prey = nearestThing(
      soft.filter((t) => strength(near(guns, t, 10)) <= strength(air)),
      at,
    );
    if (strength(near(guns, at, 12)) > strength(air) * 0.8) order(view, plan, air, rally, false);
    else order(view, plan, air, prey ?? nearestThing(bases, at) ?? (air.length >= 3 ? enemyHome : rally));
  }

  const pool = [...ground];
  if (pool.length === 0) return;

  // 1. Defend. A small raid gets a matching force; a real attack gets everyone.
  const raiders = enemyUnits.filter((t) => hubs.some((h) => dist2(h, t) <= 24 * 24));
  const raidAt = centre(raiders);
  if (raidAt) {
    const need = strength(raiders) * 1.8;
    if (need >= strength(pool) * 0.6) {
      order(view, plan, pool.splice(0), raidAt);
    } else {
      const sorted = [...pool].sort((a, b) => dist2(a, raidAt) - dist2(b, raidAt) || a.id - b.id);
      let have = 0;
      let n = 0;
      while (n < sorted.length && have < need) have += sorted[n++].value;
      order(view, plan, detach(pool, raidAt, n), raidAt);
    }
    if (pool.length === 0) return;
  }

  const points = view.controlPoints();
  const theirPoints = points.filter((p) => p.owner !== 255 && p.owner !== view.team);

  // 2. The control-point clock: with three enemy points it is running, so everyone goes.
  if (profile.contestAt > 0 && theirPoints.length >= profile.contestAt) {
    const from = centre(pool) as CellPoint;
    // The point with the least around it, weighed against the walk.
    let pick = theirPoints[0];
    let bs = Number.POSITIVE_INFINITY;
    for (const p of theirPoints) {
      const s = strength(near(foes, p, 14)) + dist2(p, from) / 4;
      if (s < bs) {
        bs = s;
        pick = p;
      }
    }
    if (theirPoints.length >= view.sim.content.cpToHold) {
      advance("clock", pool.splice(0), pick, true);
      return;
    }
    advance("contest", detach(pool, pick, Math.max(3, Math.ceil(pool.length * 0.4))), pick);
    if (pool.length === 0) return;
  }

  // 3. Small parties take points nobody is guarding.
  if (profile.cappers > 0 && view.tick >= OPENING_TICKS && pool.length > profile.cappers + 3) {
    const free = points.filter((p) => p.owner !== view.team && near(foes, p, 14).length === 0);
    free.sort((a, b) => dist2(a, home) - dist2(b, home) || a.i - b.i);
    const goal = free[0];
    if (goal) order(view, plan, detach(pool, goal, profile.cappers), goal);
  }

  // 4. The main body, and on Hard and up a second group from the side.
  const value = strength(pool) + strength(air);
  const attackValue = num(ctx, "attackValue", profile.attackValue);
  if (view.tick < profile.attackFrom) m.attacking = false;
  else if (
    value >= attackValue ||
    view.tick >= num(ctx, "pushTick", profile.pushTick) ||
    (view.popCap >= 60 && view.pop >= view.popCap - 6)
  )
    m.attacking = true;
  // A wave that has mostly died goes home and rebuilds.
  if (m.attacking && value < attackValue * 0.35) m.attacking = false;

  if (!m.attacking) {
    m.flank = [];
    advance("main", pool, profile.takesPoints ? holdPoint(view, ctx, pool) : stagingPoint(view, 0.3));
    return;
  }

  let flank: Thing[] = [];
  if (profile.flankShare > 0) {
    const members = new Set(m.flank);
    flank = pool.filter((t) => members.has(t.id));
    remove(pool, flank);
    if (flank.length < 3 && pool.length + flank.length >= 10) {
      const want = Math.floor((pool.length + flank.length) * profile.flankShare) - flank.length;
      flank.push(...detach(pool, sidePoint(view, home, enemyHome, centre(foes) ?? enemyHome), want));
      m.flankSince = view.tick;
      m.flankArrived = false;
    }
    m.flank = flank.map((t) => t.id);
  }
  advance("main", pool, enemyHome);
  if (flank.length > 0) {
    // The second front: an outlying enemy base if there is one, else the same base from the side.
    const outlying = theirs
      .filter((t) => t.kind === "hub" && dist2(t, enemyHome) > 20 * 20)
      .sort((a, b) => strength(near(foes, a, 14)) - strength(near(foes, b, 14)) || a.id - b.id)[0];
    const goal: CellPoint = outlying ?? enemyHome;
    const via = sidePoint(view, home, goal, outlying ? enemyHome : (centre(foes) ?? enemyHome));
    const at = centre(flank) as CellPoint;
    if (dist2(at, via) <= 12 * 12 || view.tick - m.flankSince > FLANK_TICKS) m.flankArrived = true;
    advance("flank", flank, m.flankArrived ? goal : via);
  }
}
