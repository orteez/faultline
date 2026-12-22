import { fromInt, Rng } from "@faultline/fixed";
import { type Command, CommandKind, NO_UNIT, PlayerControlMode, SYSTEM_PLAYER } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { CELL_POS_SHIFT, FLAG_ATTACK_MOVE, STATUS_SLOTS } from "../src/constants.ts";
import { dumpState, hashDump } from "../src/dump.ts";
import { EntityType, NO_ENTITY, Order, StatusSlot } from "../src/entities.ts";
import { DEFAULT_CONTENT, type GameContent, UnitFlag } from "../src/game-content.ts";
import { Sim, type SimConfig } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { TerrainType } from "../src/terrain.ts";

const centre = (cell: number) => fromInt(cell * 2 + 1);
const unitDef = (sim: Sim, id: string) => sim.content.unitIndex.get(id) as number;

/** A flat, open map with every starting unit removed (hubs stay). */
function arena(extra: Partial<SimConfig> = {}): Sim {
  const sim = new Sim({ seed: 5, width: 128, height: 128, fog: true, ...extra });
  const w = sim.world;
  w.heights.fill(2);
  w.baseHeights.fill(2);
  w.terrain.fill(TerrainType.Grass);
  w.flags.fill(0);
  w.regions.rebuildAll();
  const e = w.entities;
  for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.isUnit(id)) e.destroy(id);
  sim.vis.update(sim);
  return sim;
}

const spawn = (sim: Sim, p: number, x: number, y: number, def = "vg_rifle_squad") =>
  sim.spawnUnit(unitDef(sim, def), p, centre(x), centre(y));

const cell = (sim: Sim, x: number, y: number) => y * sim.world.width + x;

/** Straight-from-the-ADR reference: every viewer against every cell. */
function bruteForce(sim: Sim): boolean[][] {
  const { width: W, height: H, heights, terrain, entities: e } = sim.world;
  const c = sim.content;
  const out = Array.from({ length: sim.vis.teams }, () => new Array<boolean>(W * H).fill(false));
  const view = (team: number, cx: number, cy: number, sightM: number, flying: boolean, blindPct = 0) => {
    const level = heights[cy * W + cx];
    let r = sightM;
    if (!flying && level >= c.tuning.highGroundLevel) r += Math.trunc((r * c.hgVisionPct) / 100);
    r -= Math.trunc((r * blindPct) / 100);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const d2 = (x - cx) ** 2 + (y - cy) ** 2;
        if (4 * d2 > r * r) continue;
        const i = y * W + x;
        if (!flying && heights[i] > level + 1) continue;
        if (!flying && terrain[i] === TerrainType.Forest && d2 > 4) continue;
        out[team][i] = true;
      }
  };
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.team[id] >= sim.vis.teams) continue;
    const def = e.def[id];
    const unit = e.isUnit(id);
    const sight = unit ? c.uSightM[def] : Math.max(c.tuning.structureSightM, c.bRange[def] >> 16);
    const blind = id * STATUS_SLOTS + StatusSlot.Blind;
    view(
      e.team[id],
      e.posX[id] >> CELL_POS_SHIFT,
      e.posY[id] >> CELL_POS_SHIFT,
      sight,
      unit && (c.uFlags[def] & UnitFlag.Flying) !== 0,
      e.statusUntil[blind] > sim.tick ? e.statusMag[blind] : 0,
    );
  }
  for (let i = 0; i < sim.cpX.length; i++) {
    const team = sim.cpOwner[i];
    if (team < sim.vis.teams)
      view(team, sim.cpX[i] >> CELL_POS_SHIFT, sim.cpY[i] >> CELL_POS_SHIFT, c.tuning.controlPointSightM, false);
  }
  for (const r of sim.vis.reveals) if (r.until > sim.tick) for (const i of r.cells) out[r.team][i] = true;
  return out;
}

describe("visibility matches a brute-force reference (ADR-0033)", () => {
  it("1,000 random maps and unit layouts", () => {
    const sim = new Sim({ seed: 9, width: 48, height: 48, fog: true });
    const w = sim.world;
    const e = w.entities;
    const rng = new Rng(0x0f06);
    const buildings = sim.content.source.buildings.map((_, i) => i);
    for (let round = 0; round < 1000; round++) {
      const rough = rng.nextRange(1, 8);
      const forestPct = rng.nextRange(0, 50);
      for (let i = 0; i < w.cellCount; i++) {
        w.heights[i] = rng.nextRange(0, rough + 1);
        w.terrain[i] = rng.nextRange(0, 100) < forestPct ? TerrainType.Forest : TerrainType.Grass;
      }
      for (let id = 0; id < e.highWater; id++) if (e.alive[id]) e.destroy(id);
      for (let k = rng.nextRange(1, 9); k > 0; k--) {
        const p = rng.nextRange(0, 2);
        const x = centre(rng.nextRange(0, 48));
        const y = centre(rng.nextRange(0, 48));
        const id =
          rng.nextRange(0, 5) === 0
            ? sim.spawnStructure(buildings[rng.nextRange(0, buildings.length)], p, x, y, 0)
            : sim.spawnUnit(rng.nextRange(0, sim.content.units.length), p, x, y);
        if (id !== NO_ENTITY && rng.nextRange(0, 6) === 0) {
          e.statusUntil[id * STATUS_SLOTS + StatusSlot.Blind] = sim.tick + 100;
          e.statusMag[id * STATUS_SLOTS + StatusSlot.Blind] = rng.nextRange(1, 101);
        }
      }
      for (let i = 0; i < sim.cpOwner.length; i++) sim.cpOwner[i] = rng.nextRange(0, 8) === 0 ? 0 : 255;
      sim.vis.reveals.length = 0;
      if (round % 7 === 0) sim.vis.addReveal(1, [rng.nextRange(0, w.cellCount)], sim.tick + 10);
      const before = sim.vis.explored.slice();
      sim.vis.update(sim);
      const want = bruteForce(sim);
      for (let team = 0; team < sim.vis.teams; team++)
        for (let i = 0; i < w.cellCount; i++) {
          if (sim.vis.has(team, i) !== want[team][i])
            throw new Error(`round ${round} team ${team} cell ${i}: got ${sim.vis.has(team, i)}`);
          const was = ((before[team * sim.vis.words + (i >>> 5)] >>> (i & 31)) & 1) !== 0;
          if (sim.vis.hasExplored(team, i) !== (was || want[team][i]))
            throw new Error(`explored ${round} ${team} ${i}`);
        }
    }
  }, 120_000);
});

describe("fog rules (ADR-0033)", () => {
  it("is off by default and costs no state", () => {
    const sim = new Sim({ seed: 1 });
    expect(sim.config.fog).toBe(false);
    expect(sim.vis.visible.length).toBe(0);
    expect(sim.vis.has(1, 0)).toBe(true);
  });

  it("shares vision between allies and rebuilds only every 4th tick", () => {
    const sim = new Sim({ seed: 1, fog: true, players: [{ team: 0 }, { team: 0 }, { team: 1 }, { team: 1 }] });
    const e = sim.world.entities;
    for (let id = 0; id < e.highWater; id++)
      if (e.alive[id] && e.owner[id] === 1) expect(sim.canSeeEntity(0, id)).toBe(true);
    sim.run(1);
    const u = sim.spawnUnit(unitDef(sim, "vg_rifle_squad"), 0, centre(64), centre(64));
    const at = cell(sim, 64, 64);
    sim.run(3);
    expect(sim.vis.has(0, at)).toBe(false);
    sim.run(1);
    expect(sim.vis.has(0, at)).toBe(true);
    e.destroy(u);
    sim.run(4);
    expect(sim.vis.has(0, at)).toBe(false);
    expect(sim.vis.hasExplored(0, at)).toBe(true);
  });

  it("auto-targets only visible enemies and rejects Attack on hidden ones", () => {
    const sim = arena();
    const a = spawn(sim, 0, 50, 60);
    const b = spawn(sim, 1, 55, 60);
    // Put the enemy two levels up: inside weapon sight, but hidden.
    sim.world.heights[cell(sim, 55, 60)] = 4;
    sim.vis.update(sim);
    const e = sim.world.entities;
    sim.step([{ kind: CommandKind.Attack, player: 0, flags: 0, units: [a], target: b }]);
    expect(sim.stats.hiddenTargetRejects[0]).toBe(1);
    expect(e.order[a]).toBe(Order.Idle);
    sim.run(8);
    expect(e.target[a]).toBe(NO_ENTITY);
    sim.world.heights[cell(sim, 55, 60)] = 2;
    sim.run(8);
    expect(e.target[a]).toBe(b);
  });

  it("walks to the last seen cell and goes idle when the target is lost", () => {
    const sim = arena();
    const a = spawn(sim, 0, 40, 60);
    const b = spawn(sim, 1, 49, 60);
    const e = sim.world.entities;
    sim.vis.update(sim);
    sim.step([{ kind: CommandKind.Attack, player: 0, flags: 0, units: [a], target: b }]);
    expect(e.order[a]).toBe(Order.Attack);
    // The target slips away out of sight.
    e.posX[b] = centre(100);
    e.targetX[b] = centre(100);
    sim.step();
    expect(e.order[a]).toBe(Order.Move);
    expect(e.target[a]).toBe(NO_ENTITY);
    expect(e.targetX[a]).toBe(centre(49));
    sim.run(400);
    expect(e.order[a]).toBe(Order.Idle);
    expect(e.posX[a] >> CELL_POS_SHIFT).toBe(49);
  });

  it("requires sight for pointWithVision powers and unitless terraforming", () => {
    const sim = arena({ players: [{ leader: "kade" }, { leader: "sylva" }] });
    const slot = [0, 1, 2, 3].find((s) => {
      const pi = sim.content.lPowers[sim.players.leader[0] * 4 + s];
      return pi >= 0 && sim.content.powers[pi].targeting === "pointWithVision";
    }) as number;
    sim.players.lp[0] = 100;
    sim.players.ce[0] = 200 * 65536;
    expect(sim.castPower(0, slot, 64, 64, 64, 64)).toBe(false);
    const edit: Command = {
      kind: CommandKind.Terraform,
      player: 0,
      unit: NO_UNIT,
      cx: 64,
      cy: 64,
      radius: 1,
      delta: 1,
    };
    sim.step([edit]);
    expect(sim.events).toContainEqual(expect.objectContaining({ type: "terraform", ok: false, reason: "not_visible" }));
    spawn(sim, 0, 62, 64);
    sim.vis.update(sim);
    sim.step([edit]);
    expect(sim.events).toContainEqual(expect.objectContaining({ type: "terraform", ok: true }));
    expect(sim.castPower(0, slot, 63, 66, 63, 66)).toBe(true);
  });

  it("the takeover AI ignores threats it cannot see", () => {
    const run = (hidden: boolean) => {
      const sim = arena();
      const e = sim.world.entities;
      const hub = 0;
      const hx = e.posX[hub] >> CELL_POS_SHIFT;
      const hy = e.posY[hub] >> CELL_POS_SHIFT;
      const guard = spawn(sim, 0, hx - 10, hy);
      // 20 m out: inside the threat radius and the hub's sight, unless forest hides it.
      const foe = spawn(sim, 1, hx + 10, hy);
      if (hidden) sim.world.terrain[cell(sim, hx + 10, hy)] = TerrainType.Forest;
      // A Move order without movement: the intruder stays put and never shoots back.
      e.order[foe] = Order.Move;
      sim.vis.update(sim);
      sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 0, mode: PlayerControlMode.Ai }]);
      sim.run(10);
      return { order: e.order[guard], tx: e.targetX[guard], foeX: centre(hx + 10) };
    };
    expect(run(false).tx).toBe(run(false).foeX);
    expect(run(true).order).toBe(Order.Idle);
  });

  it("applies blind (cuts sight) and reveal (adds cells)", () => {
    const base = DEFAULT_CONTENT.disasters[0];
    const content: GameContent = {
      ...DEFAULT_CONTENT,
      disasters: [
        {
          ...base,
          effects: [
            { kind: "status", shape: { kind: "global" }, status: "blind", magnitude: 50, ticks: 40, affects: "all" },
            {
              kind: "status",
              shape: { kind: "circle", radiusM: 6 },
              status: "reveal",
              magnitude: 0,
              ticks: 40,
              affects: "all",
            },
          ],
        },
      ],
    };
    const sim = arena({ content });
    spawn(sim, 0, 40, 60);
    sim.vis.update(sim);
    const far = cell(sim, 50, 60);
    const remote = cell(sim, 90, 90);
    expect(sim.vis.has(0, far)).toBe(true);
    expect(sim.vis.has(0, remote)).toBe(false);
    for (let k = 0; k < 2; k++) {
      const i = sim.peCount++;
      sim.peTick[i] = sim.tick;
      sim.pePlayer[i] = 0;
      sim.pePower[i] = -1;
      sim.peEffect[i] = k;
      sim.peCoords.set([90, 90, 90, 90], i * 4);
    }
    sim.run(5);
    expect(sim.vis.has(0, far)).toBe(false);
    expect(sim.vis.has(0, remote)).toBe(true);
    expect(sim.vis.has(1, remote)).toBe(false);
    expect(hashDump(dumpState(sim))).toBe(sim.stateHash());
    const restored = deserializeSimState(serializeSimState(sim), sim.content.source);
    expect(restored.vis.reveals).toEqual(sim.vis.reveals);
    sim.run(48);
    expect(sim.vis.has(0, far)).toBe(true);
    expect(sim.vis.has(0, remote)).toBe(false);
    expect(sim.vis.reveals).toHaveLength(0);
  });
});

describe("fog state round trip", () => {
  it("keeps equal hashes for 5,000 ticks after a snapshot restore", () => {
    const sim = new Sim({
      seed: 31,
      fog: true,
      startingSupply: 2000,
      players: [{ team: 2 }, { team: 0 }, { team: 2 }],
      disasters: "chaos",
    });
    const e = sim.world.entities;
    const mine = (p: number) => {
      const out: number[] = [];
      for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.isUnit(id) && e.owner[id] === p) out.push(id);
      return out;
    };
    sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai }]);
    const hubs: number[] = [];
    for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.type[id] === EntityType.Hub) hubs.push(id);
    sim.step(
      [0, 2].map(
        (p): Command => ({
          kind: CommandKind.Move,
          player: p,
          flags: FLAG_ATTACK_MOVE,
          units: mine(p),
          x: e.posX[hubs[1]],
          y: e.posY[hubs[1]],
        }),
      ),
    );
    sim.run(600);
    expect(hashDump(dumpState(sim))).toBe(sim.stateHash());
    const twin = deserializeSimState(serializeSimState(sim), sim.content.source);
    expect(twin.config.fog).toBe(true);
    for (let k = 0; k < 50; k++) {
      sim.run(100);
      twin.run(100);
      expect(twin.stateHash()).toBe(sim.stateHash());
    }
  }, 120_000);
});
