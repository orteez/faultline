/** Crystals pay: the player who breaks crystal open gets Supply at once (rules.crystals). */
import { RULES } from "@faultline/content";
import { CommandKind } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { FLAG_ATTACK_MOVE } from "../src/constants.ts";
import { NO_ENTITY, Order } from "../src/entities.ts";
import type { Sim, SimEvent } from "../src/sim.ts";
import { TerrainType } from "../src/terrain.ts";
import { cast, flatMatch, put, strikeNow } from "./helpers.ts";

const { coreSupply, cellSupply } = RULES.crystals;
const at = (sim: Sim, x: number, y: number) => y * sim.world.width + x;

/** A neutral core at (x, y), as a meteor leaves it. */
function core(sim: Sim, x: number, y: number): number {
  const b = sim.content.buildingIndex.get("crystal_core") as number;
  return sim.spawnStructure(b, 255, (x * 2 + 1) * 65536, (y * 2 + 1) * 65536, 0);
}

/** Runs `ticks` steps and returns every bounty paid in them. */
function bounties(sim: Sim, ticks: number): Extract<SimEvent, { type: "bounty" }>[] {
  const out: Extract<SimEvent, { type: "bounty" }>[] = [];
  for (let i = 0; i < ticks; i++) {
    sim.step();
    for (const ev of sim.events) if (ev.type === "bounty") out.push(ev);
  }
  return out;
}

const attack = (sim: Sim, p: number, units: number[], target: number) =>
  sim.applyCommand({ kind: CommandKind.Attack, player: p, units, target, flags: 0 });

function patch(sim: Sim, x: number, y: number, n: number): number[] {
  const cells: number[] = [];
  for (let i = 0; i < n; i++) cells.push(at(sim, x + i, y));
  for (const c of cells) sim.world.terrain[c] = TerrainType.Crystal;
  sim.world.regions.rebuildAll();
  return cells;
}

describe("crystal cores", () => {
  it("are left alone by units that were not told to attack them", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const idle = put(sim, "vg_hammer_tank", 0, 30, 30);
    const moving = put(sim, "vg_hammer_tank", 0, 28, 30);
    const t = core(sim, 33, 30);
    // An enemy building behind the core, so that there is something to look for here and the core is nearer.
    const barracks = sim.content.buildingIndex.get("barracks") as number;
    const enemy = sim.spawnStructure(barracks, 1, 79 * 65536, 61 * 65536, 0);
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [moving],
      x: 41 * 65536,
      y: 61 * 65536,
      flags: FLAG_ATTACK_MOVE,
    });
    expect(e.order[moving]).toBe(Order.AttackMove);
    for (let i = 0; i < 200; i++) {
      sim.step();
      expect(e.target[idle]).not.toBe(t);
      expect(e.target[moving]).not.toBe(t);
    }
    expect(e.hp[t]).toBe(e.maxHp[t]);
    // The building was fair game, so the units were looking.
    expect(e.hp[enemy]).toBeLessThan(e.maxHp[enemy]);
  });

  it("pay the player whose hit destroys them, once", () => {
    const sim = flatMatch();
    const e = sim.world.entities;
    const mine = put(sim, "vg_hammer_tank", 0, 30, 30);
    // An enemy far off, so that nothing here fights anything but the core.
    put(sim, "vd_carapace", 1, 50, 50);
    const t = core(sim, 33, 30);
    attack(sim, 0, [mine], t);
    expect(e.order[mine]).toBe(Order.Attack);
    expect(e.target[mine]).toBe(t);
    e.hp[t] = 1;
    const before = [sim.world.supply[0], sim.world.supply[1]];
    const paid = bounties(sim, 100);
    expect(e.isAlive(t)).toBe(false);
    expect(paid).toEqual([{ type: "bounty", player: 0, amount: coreSupply, cx: 33, cy: 30 }]);
    expect(sim.stats.supplyFromCrystals[0]).toBe(coreSupply);
    expect(sim.stats.supplyFromCrystals[1]).toBe(0);
    // Over the same ticks both earned the same income, so the bounty is the whole difference.
    expect(sim.world.supply[0] - before[0] - (sim.world.supply[1] - before[1])).toBe(coreSupply * 65536);
    // Not a kill: no leader points, no experience, no statistics for hitting a rock.
    expect(sim.stats.kills[0]).toBe(0);
    expect(sim.players.lpKill[0]).toBe(0);
    expect(e.xp[mine]).toBe(0);
    expect(sim.stats.firstFightTick).toBe(-1);
  });

  it("goes to whoever lands the last hit when both sides attack", () => {
    const run = (first: number) => {
      const sim = flatMatch();
      const e = sim.world.entities;
      const a = put(sim, "vg_hammer_tank", 0, 28, 30);
      const b = put(sim, "vg_hammer_tank", 1, 38, 30);
      const t = core(sim, 33, 30);
      attack(sim, 0, [a], t);
      attack(sim, 1, [b], t);
      e.hp[t] = 1;
      e.cooldown[first === 0 ? b : a] = 1000;
      return bounties(sim, 100).map((p) => p.player);
    };
    expect(run(0)).toEqual([0]);
    expect(run(1)).toEqual([1]);
  });

  it("pay the caster of a damaging power", () => {
    const sim = flatMatch();
    const t = core(sim, 33, 30);
    sim.world.entities.hp[t] = 1;
    cast(sim, 0, 0, 33, 30);
    const paid = bounties(sim, 200);
    expect(paid.map((p) => [p.player, p.amount])).toEqual([[0, coreSupply]]);
  });

  it("are left by a meteor, and pay nobody when a disaster breaks them", () => {
    const sim = flatMatch();
    const w = sim.world;
    strikeNow(sim, "meteor_shower", 32, 40);
    expect(bounties(sim, 60)).toEqual([]);
    const c = sim.content.buildingIndex.get("crystal_core");
    let found = NO_ENTITY;
    for (let id = 0; id < w.entities.highWater; id++)
      if (w.entities.alive[id] && w.entities.def[id] === c && w.entities.team[id] === 255) found = id;
    expect(found).not.toBe(NO_ENTITY);
    w.entities.hp[found] = 1;
    strikeNow(sim, "meteor_shower", 31, 40);
    bounties(sim, 2);
    expect(sim.stats.supplyFromCrystals[0] + sim.stats.supplyFromCrystals[1]).toBe(0);
  });
});

describe("crystal ground", () => {
  it("breaks into open ground under a Dozer edit and pays its owner for every cell", () => {
    const sim = flatMatch();
    const w = sim.world;
    const e = w.entities;
    const cells = patch(sim, 32, 30, 2);
    const dozer = put(sim, "vg_dozer", 0, 29, 30);
    sim.step([{ kind: CommandKind.Terraform, player: 0, unit: dozer, cx: 32, cy: 30, radius: 1, delta: -1 }]);
    const paid = bounties(sim, 200);
    expect(e.order[dozer]).toBe(Order.Idle);
    for (const c of cells) expect(w.terrain[c]).toBe(TerrainType.Grass);
    expect(paid.map((p) => [p.player, p.amount])).toEqual([[0, 2 * cellSupply]]);
    // Walkable now.
    const walker = put(sim, "vg_hammer_tank", 0, 29, 30);
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [walker],
      x: 65 * 65536,
      y: 61 * 65536,
      flags: 0,
    });
    sim.run(100);
    expect(e.posX[walker] >> 17).toBe(32);
  });

  it("breaks under a lowering power, once, however many effects cross it", () => {
    const sim = flatMatch();
    const cells = patch(sim, 30, 30, 4);
    // Orbital Lance: a trench sweep and a damage sweep over the same cells.
    cast(sim, 0, 3, 26, 30, 40, 30);
    const paid = bounties(sim, 200);
    for (const c of cells) expect(sim.world.terrain[c]).toBe(TerrainType.Grass);
    expect(paid.every((p) => p.player === 0)).toBe(true);
    expect(paid.reduce((n, p) => n + p.amount, 0)).toBe(4 * cellSupply);
    expect(sim.stats.supplyFromCrystals[0]).toBe(4 * cellSupply);
  });

  it("breaks without paying anyone under an earthquake", () => {
    const sim = flatMatch();
    patch(sim, 20, 32, 20);
    strikeNow(sim, "earthquake", 4, 32, 60, 32);
    expect(bounties(sim, 200)).toEqual([]);
    expect(sim.stats.supplyFromCrystals[0] + sim.stats.supplyFromCrystals[1]).toBe(0);
  });

  it("replays to the same state from the same seed", () => {
    const run = () => {
      const sim = flatMatch();
      patch(sim, 30, 30, 4);
      cast(sim, 0, 3, 26, 30, 40, 30);
      sim.run(150);
      return sim.stateHash();
    };
    expect(run()).toBe(run());
  });
});
