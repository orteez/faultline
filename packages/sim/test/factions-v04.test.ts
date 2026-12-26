import { CommandKind } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { CELL_POS_SHIFT, DisasterMode, STATUS_SLOTS } from "../src/constants.ts";
import { DisasterPhase } from "../src/disasters.ts";
import { dumpState, hashDump } from "../src/dump.ts";
import { EntityType, NO_ENTITY, Order, StatusSlot } from "../src/entities.ts";
import { UnitFlag } from "../src/game-content.ts";
import { cellIndex } from "../src/heightfield.ts";
import type { SimMap } from "../src/mapload.ts";
import { Sim } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { removeEntity } from "../src/systems.ts";
import { TerrainType } from "../src/terrain.ts";

const cellCenter = (c: number) => (c * 2 * 65536 + 65536) | 0;

function flatMap(width: number, height: number, starts: { x: number; y: number }[], h = 3): SimMap {
  const n = width * height;
  return {
    width,
    height,
    heights: new Uint8Array(n).fill(h),
    terrain: new Uint8Array(n).fill(TerrainType.Grass),
    flags: new Uint8Array(n),
    starts,
  };
}

function makeSim(
  leader0: string,
  leader1: string,
  opts: { seed?: number; width?: number; height?: number; h?: number; starts?: { x: number; y: number }[] } = {},
): Sim {
  const width = opts.width ?? 64;
  const height = opts.height ?? 64;
  const starts = opts.starts ?? [
    { x: 10, y: 32 },
    { x: 54, y: 32 },
  ];
  const sim = new Sim({
    seed: opts.seed ?? 101,
    map: flatMap(width, height, starts, opts.h ?? 3),
    players: [{ leader: leader0 }, { leader: leader1 }],
  });
  const e = sim.world.entities;
  for (let id = 0; id < e.highWater; id++) {
    if (e.alive[id] && e.isUnit(id)) removeEntity(sim, id, -1);
  }
  return sim;
}

function unitIdx(sim: Sim, id: string): number {
  const idx = sim.content.unitIndex.get(id);
  if (idx === undefined) throw new Error(`missing unit ${id}`);
  return idx;
}

function buildingIdx(sim: Sim, id: string): number {
  const idx = sim.content.buildingIndex.get(id);
  if (idx === undefined) throw new Error(`missing building ${id}`);
  return idx;
}

function spawnAtCell(sim: Sim, unitId: string, owner: number, cx: number, cy: number): number {
  const u = unitIdx(sim, unitId);
  const id = sim.spawnUnit(u, owner, cellCenter(cx), cellCenter(cy));
  expect(id).not.toBe(NO_ENTITY);
  return id;
}

function stunForever(sim: Sim, id: number): void {
  sim.world.entities.statusUntil[id * STATUS_SLOTS + StatusSlot.Stun] = 1_000_000;
}

describe("Sim v6 faction mechanics (v0.4)", () => {
  it("Kade units earn 25% more XP, rank up 1..3 with +10% maxHp/damage per rank, and preserve state in dump/snapshot", () => {
    const simKade = makeSim("kade", "rook");
    const simTerra = makeSim("terra", "rook");

    const tankDef = unitIdx(simKade, "vg_hammer_tank");
    const baseHp = simKade.content.uHp[tankDef];
    const hpBoost = Math.trunc(baseHp / 10);
    expect(hpBoost).toBe(90);

    const kTank = spawnAtCell(simKade, "vg_hammer_tank", 0, 22, 32);
    const kTarget = spawnAtCell(simKade, "vg_dozer", 1, 28, 32);
    simKade.world.entities.maxHp[kTarget] = 10_000;
    simKade.world.entities.hp[kTarget] = 10_000;
    simKade.applyCommand({ kind: CommandKind.Attack, player: 0, units: [kTank], target: kTarget, flags: 0 });

    const tTank = spawnAtCell(simTerra, "vg_hammer_tank", 0, 22, 32);
    const tTarget = spawnAtCell(simTerra, "vg_dozer", 1, 28, 32);
    simTerra.world.entities.maxHp[tTarget] = 10_000;
    simTerra.world.entities.hp[tTarget] = 10_000;
    simTerra.applyCommand({ kind: CommandKind.Attack, player: 0, units: [tTank], target: tTarget, flags: 0 });

    const kadeShots: { tick: number; dmg: number; xp: number; rank: number; maxHp: number }[] = [];
    const terraShots: { tick: number; dmg: number; xp: number; rank: number; maxHp: number }[] = [];
    const checkedRanks = new Set<number>();

    for (let i = 0; i < 320; i++) {
      const kHpBefore = simKade.world.entities.hp[kTarget];
      const tHpBefore = simTerra.world.entities.hp[tTarget];
      simKade.step();
      simTerra.step();
      const kDmg = kHpBefore - simKade.world.entities.hp[kTarget];
      const tDmg = tHpBefore - simTerra.world.entities.hp[tTarget];
      if (kDmg > 0) {
        const ke = simKade.world.entities;
        const rank = ke.vetRank[kTank];
        kadeShots.push({ tick: simKade.tick, dmg: kDmg, xp: ke.xp[kTank], rank, maxHp: ke.maxHp[kTank] });
        if (rank >= 1 && !checkedRanks.has(rank)) {
          checkedRanks.add(rank);
          expect(hashDump(dumpState(simKade))).toBe(simKade.stateHash());
        }
      }
      if (tDmg > 0) {
        const te = simTerra.world.entities;
        terraShots.push({
          tick: simTerra.tick,
          dmg: tDmg,
          xp: te.xp[tTank],
          rank: te.vetRank[tTank],
          maxHp: te.maxHp[tTank],
        });
      }
    }

    // Shot 1: identical 90 damage (explosive 60 * 150% vs vehicle); Kade gets 125% XP, truncated.
    expect(kadeShots[0]).toMatchObject({ dmg: 90, xp: 112, rank: 0, maxHp: baseHp });
    expect(terraShots[0]).toMatchObject({ dmg: 90, xp: 90, rank: 0, maxHp: baseHp });

    // Shot 2: Kade hits rank 1 (224 XP), +10% maxHp (990); Terra still rank 0 (180 XP).
    expect(kadeShots[1]).toMatchObject({ dmg: 90, xp: 224, rank: 1, maxHp: baseHp + hpBoost });
    expect(terraShots[1]).toMatchObject({ dmg: 90, xp: 180, rank: 0, maxHp: baseHp });

    // Shots 3..5: Kade deals +10% damage (99, +123 XP) and hits rank 2 on shot 5, +20% maxHp (1080).
    expect(kadeShots[2]).toMatchObject({ dmg: 99, xp: 347, rank: 1, maxHp: baseHp + hpBoost });
    expect(terraShots[2]).toMatchObject({ dmg: 90, xp: 270, rank: 1, maxHp: baseHp + hpBoost });
    expect(kadeShots[3]).toMatchObject({ dmg: 99, xp: 470, rank: 1, maxHp: baseHp + hpBoost });
    expect(kadeShots[4]).toMatchObject({ dmg: 99, xp: 593, rank: 2, maxHp: baseHp + 2 * hpBoost });

    // Shots 6..9: Kade deals +20% damage (108, +135 XP) and hits rank 3 on shot 9, +30% maxHp (1170).
    expect(kadeShots[5]).toMatchObject({ dmg: 108, xp: 728, rank: 2, maxHp: baseHp + 2 * hpBoost });
    expect(kadeShots[7]).toMatchObject({ dmg: 108, xp: 998, rank: 2, maxHp: baseHp + 2 * hpBoost });
    expect(kadeShots[8]).toMatchObject({ dmg: 108, xp: 1133, rank: 3, maxHp: baseHp + 3 * hpBoost });

    // Shot 10: Kade deals +30% damage (117) and stays capped at rank 3.
    expect(kadeShots[9]).toMatchObject({ dmg: 117, xp: 1279, rank: 3, maxHp: baseHp + 3 * hpBoost });
    expect(checkedRanks).toEqual(new Set([1, 2, 3]));

    // State dump hash and FLS1 snapshot round-trip preserve xp, vetRank, and maxHp identically.
    expect(hashDump(dumpState(simKade))).toBe(simKade.stateHash());
    const snap = serializeSimState(simKade);
    const restored = deserializeSimState(snap);
    expect(restored.stateHash()).toBe(simKade.stateHash());
    expect(restored.world.entities.xp[kTank]).toBe(simKade.world.entities.xp[kTank]);
    expect(restored.world.entities.vetRank[kTank]).toBe(3);
    expect(restored.world.entities.maxHp[kTank]).toBe(baseHp + 3 * hpBoost);

    for (let i = 0; i < 60; i++) {
      simKade.step();
      restored.step();
    }
    expect(restored.stateHash()).toBe(simKade.stateHash());
  });

  it("Vex infantry auto-burrow when idle, take 20% less damage, regen +3 HP/s, and unburrow on move or hit", () => {
    const simVex = makeSim("vex", "terra");
    const simMara = makeSim("mara", "terra");

    const vSwarm = spawnAtCell(simVex, "vd_thorn_swarm", 0, 26, 32);
    const mSwarm = spawnAtCell(simMara, "vd_thorn_swarm", 0, 26, 32);
    const vShooter = spawnAtCell(simVex, "vg_rifle_squad", 1, 31, 32);
    const mShooter = spawnAtCell(simMara, "vg_rifle_squad", 1, 31, 32);

    // Delay first shot so both defenders run movementSystem first and Vex burrows.
    simVex.world.entities.cooldown[vShooter] = 5;
    simMara.world.entities.cooldown[mShooter] = 5;
    // Keep defenders from attacking back so they stay unengaged.
    stunForever(simVex, vSwarm);
    stunForever(simMara, mSwarm);

    simVex.step();
    simMara.step();
    expect(simVex.world.entities.burrowed[vSwarm]).toBe(1);
    expect(simMara.world.entities.burrowed[mSwarm]).toBe(0);

    // Moving unburrows Vex infantry immediately.
    simVex.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [vSwarm],
      x: cellCenter(25),
      y: cellCenter(32),
      flags: 0,
    });
    simVex.step();
    expect(simVex.world.entities.burrowed[vSwarm]).toBe(0);

    // Stopping re-burrows Vex infantry immediately (no recent hit yet).
    simVex.applyCommand({ kind: CommandKind.Stop, player: 0, units: [vSwarm] });
    simVex.step();
    expect(simVex.world.entities.burrowed[vSwarm]).toBe(1);

    // Advance both sims until the shots fired on tick 5 land, two ticks later (ballistic 10 * 100% vs infantry = 10).
    const vHpBefore = simVex.world.entities.hp[vSwarm];
    const mHpBefore = simMara.world.entities.hp[mSwarm];
    while (simVex.tick <= 7) simVex.step();
    while (simMara.tick <= 7) simMara.step();
    expect(vHpBefore - simVex.world.entities.hp[vSwarm]).toBe(8);
    expect(mHpBefore - simMara.world.entities.hp[mSwarm]).toBe(10);
    // Taking damage at tick 7 unburrows Vex infantry for 60 ticks.
    expect(simVex.world.entities.lastHit[vSwarm]).toBe(7);
    expect(simVex.world.entities.burrowed[vSwarm]).toBe(0);

    // Remove the attacker and verify re-burrow happens at lastHit + 60 (tick 67).
    removeEntity(simVex, vShooter, -1);
    while (simVex.tick < 67) {
      simVex.step();
      expect(simVex.world.entities.burrowed[vSwarm]).toBe(0);
    }
    // Step tick 67 (movementSystem sees tick === lastHit + 60).
    simVex.step();
    expect(simVex.world.entities.burrowed[vSwarm]).toBe(1);
    expect(hashDump(dumpState(simVex))).toBe(simVex.stateHash());

    // Regen +3 HP/s while burrowed (triggers on tick % 20 === 0: ticks 80, 100, 120).
    const hpDamaged = simVex.world.entities.hp[vSwarm];
    const maxHp = simVex.world.entities.maxHp[vSwarm];
    while (simVex.tick <= 80) simVex.step();
    expect(simVex.world.entities.hp[vSwarm]).toBe(hpDamaged + 3);
    while (simVex.tick <= 100) simVex.step();
    expect(simVex.world.entities.hp[vSwarm]).toBe(hpDamaged + 6);
    while (simVex.tick <= 120) simVex.step();
    expect(simVex.world.entities.hp[vSwarm]).toBe(Math.min(maxHp, hpDamaged + 9));
  });

  it("vex_tunnel spawns two linked mouths, teleports heading-toward ground units only, and unlinks on destroy", () => {
    const sim = makeSim("vex", "terra");
    const tunnelDef = buildingIdx(sim, "tunnel");
    sim.players.lp[0] = 1;
    sim.players.ce[0] = 100 * 65536;

    const cast = sim.castPower(0, 0, 18, 32, 46, 32);
    expect(cast).toBe(true);
    sim.run(21); // vex_tunnel telegraphTicks = 20

    const mouths: number[] = [];
    const e = sim.world.entities;
    for (let id = 0; id < e.highWater; id++) {
      if (e.alive[id] && e.type[id] === EntityType.Building && e.def[id] === tunnelDef) mouths.push(id);
    }
    expect(mouths.length).toBe(2);
    const [a, b] = mouths;
    expect(e.linkEntity[a]).toBe(b);
    expect(e.linkEntity[b]).toBe(a);
    expect(hashDump(dumpState(sim))).toBe(sim.stateHash());

    const snap = serializeSimState(sim);
    const restored = deserializeSimState(snap);
    expect(restored.world.entities.linkEntity[a]).toBe(b);
    expect(restored.world.entities.linkEntity[b]).toBe(a);
    expect(restored.stateHash()).toBe(sim.stateHash());

    // Ground unit within 4 m of A heading toward B teleports to B.
    const traveler = spawnAtCell(sim, "vd_thorn_swarm", 0, 18, 31);
    // Ground unit within 4 m of A heading away from B does NOT teleport.
    const retreat = spawnAtCell(sim, "vd_thorn_swarm", 0, 18, 33);
    // Flying unit within 4 m of A heading toward B does NOT teleport.
    const flyer = spawnAtCell(sim, "vd_glider", 0, 18, 32);

    sim.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [traveler, flyer],
      x: cellCenter(46),
      y: cellCenter(32),
      flags: 0,
    });
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [retreat],
      x: cellCenter(10),
      y: cellCenter(32),
      flags: 0,
    });

    // Advance until structuresSystem hits a tick % 10 === 0 boundary.
    const targetTick = Math.ceil(sim.tick / 10) * 10 + 1;
    while (sim.tick < targetTick) sim.step();

    expect(e.posX[traveler] >> CELL_POS_SHIFT).toBeGreaterThanOrEqual(45);
    expect(e.posX[flyer] >> CELL_POS_SHIFT).toBeLessThan(25);
    expect(e.posX[retreat] >> CELL_POS_SHIFT).toBeLessThan(20);

    // Destroying one mouth unlinks its partner.
    removeEntity(sim, a, 1);
    expect(e.isAlive(a)).toBe(false);
    expect(e.isAlive(b)).toBe(true);
    expect(e.linkEntity[b]).toBe(NO_ENTITY);
  });

  it("Sylva Wildwood VehicleBlock stops enemy vehicles while letting infantry move", () => {
    const sim = makeSim("sylva", "terra");
    sim.players.lp[0] = 6;
    sim.players.ce[0] = 100 * 65536;

    // Place beyond player 0 hub sight (10,32 + 26 m = x=23) so units stay put during the telegraph.
    const tank = spawnAtCell(sim, "vg_hammer_tank", 1, 28, 32);
    const rifle = spawnAtCell(sim, "vg_rifle_squad", 1, 28, 36);

    expect(sim.castPower(0, 3, 28, 34, 0, 0)).toBe(true);
    sim.run(61); // sylva_wildwood telegraphTicks = 60

    const e = sim.world.entities;
    const tankStartX = e.posX[tank];
    const rifleStartX = e.posX[rifle];
    expect(sim.world.terrain[cellIndex(sim.world, 28, 34)]).toBe(TerrainType.Forest);
    expect(e.statusUntil[tank * STATUS_SLOTS + StatusSlot.VehicleBlock]).toBeGreaterThan(sim.tick);
    expect(e.statusUntil[rifle * STATUS_SLOTS + StatusSlot.VehicleBlock]).toBeGreaterThan(sim.tick);

    sim.applyCommand({
      kind: CommandKind.Move,
      player: 1,
      units: [tank],
      x: cellCenter(44),
      y: cellCenter(32),
      flags: 0,
    });
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 1,
      units: [rifle],
      x: cellCenter(44),
      y: cellCenter(36),
      flags: 0,
    });
    sim.run(20);

    expect(e.posX[tank]).toBe(tankStartX);
    expect(e.posX[rifle]).toBeGreaterThan(rifleStartX + 2 * 65536);
  });

  it("Sylva seed_pod damage grows +5 per 400 ageTicks up to +20 cap", () => {
    const sim = makeSim("sylva", "terra");
    const seedPodDef = buildingIdx(sim, "seed_pod");
    sim.players.lp[0] = 3;
    sim.players.ce[0] = 100 * 65536;

    expect(sim.castPower(0, 2, 20, 32, 0, 0)).toBe(true);
    sim.step(); // telegraphTicks = 0

    const e = sim.world.entities;
    let pod = NO_ENTITY;
    for (let id = 0; id < e.highWater; id++) {
      if (e.alive[id] && e.type[id] === EntityType.Building && e.def[id] === seedPodDef) {
        pod = id;
        break;
      }
    }
    expect(pod).not.toBe(NO_ENTITY);

    const target = spawnAtCell(sim, "vg_rifle_squad", 1, 24, 32);
    e.maxHp[target] = 100_000;
    e.hp[target] = 100_000;
    stunForever(sim, target);

    const seenBrackets = new Map<number, number>();
    for (let i = 0; i < 2100; i++) {
      const hpBefore = e.hp[target];
      const ageBefore = e.ageTicks[pod];
      sim.step();
      const dmg = hpBefore - e.hp[target];
      if (dmg > 0) {
        // structuresSystem increments ageTicks before combatSystem fires.
        const bracket = Math.min(5, Math.trunc((ageBefore + 1) / 400));
        if (!seenBrackets.has(bracket)) seenBrackets.set(bracket, dmg);
      }
    }

    // The pod deals acid damage to an infantry target, so the damage table scales every value (type 3, armour 0).
    const acidVsInfantry = sim.content.matrix[3 * 4 + 0];
    const seen = [0, 1, 2, 3, 4, 5].map((bracket) => seenBrackets.get(bracket));
    expect(seen).toEqual([20, 25, 30, 35, 40, 40].map((base) => Math.trunc((base * acidVsInfantry) / 100)));
  });

  it("unit trait: vg_titan flattens Forest to Grass while normal vehicles leave Forest intact", () => {
    const sim = makeSim("terra", "rook");
    expect(sim.content.uFlags[unitIdx(sim, "vg_titan")] & UnitFlag.FlattensForest).not.toBe(0);

    for (let x = 20; x <= 26; x++) {
      sim.world.terrain[cellIndex(sim.world, x, 32)] = TerrainType.Forest;
      sim.world.terrain[cellIndex(sim.world, x, 36)] = TerrainType.Forest;
    }
    sim.world.takeDirtyChunks();

    const titan = spawnAtCell(sim, "vg_titan", 0, 18, 32);
    const tank = spawnAtCell(sim, "vg_hammer_tank", 0, 18, 36);
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [titan],
      x: cellCenter(28),
      y: cellCenter(32),
      flags: 0,
    });
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [tank],
      x: cellCenter(28),
      y: cellCenter(36),
      flags: 0,
    });

    sim.run(160);
    expect(sim.world.entities.posX[titan] >> CELL_POS_SHIFT).toBeGreaterThanOrEqual(27);
    expect(sim.world.entities.posX[tank] >> CELL_POS_SHIFT).toBeGreaterThanOrEqual(27);
    expect(sim.world.takeDirtyChunks().length).toBeGreaterThan(0);

    for (let x = 20; x <= 26; x++) {
      expect(sim.world.terrain[cellIndex(sim.world, x, 32)]).toBe(TerrainType.Grass);
      expect(sim.world.terrain[cellIndex(sim.world, x, 36)]).toBe(TerrainType.Forest);
    }
  });

  it("unit trait: vd_leviathan moves at full speed in Water without Mara passive", () => {
    const simGrass = makeSim("sylva", "terra");
    const simWater = makeSim("sylva", "terra");
    expect(simWater.content.lWaterImmune[simWater.players.leader[0]]).toBe(0);
    expect(simWater.content.uFlags[unitIdx(simWater, "vd_leviathan")] & UnitFlag.SwimsFloods).not.toBe(0);

    // Fill the entire map with water so flow-field routing follows the exact same straight path as grass.
    simWater.world.terrain.fill(TerrainType.Water);
    simWater.world.regions.rebuildAll();

    const levGrass = spawnAtCell(simGrass, "vd_leviathan", 0, 18, 32);
    const carGrass = spawnAtCell(simGrass, "vd_carapace", 0, 18, 22);
    const levWater = spawnAtCell(simWater, "vd_leviathan", 0, 18, 32);
    const carWater = spawnAtCell(simWater, "vd_carapace", 0, 18, 22);

    const startX = cellCenter(18);
    for (const [s, lev, car] of [
      [simGrass, levGrass, carGrass],
      [simWater, levWater, carWater],
    ] as const) {
      s.applyCommand({
        kind: CommandKind.Move,
        player: 0,
        units: [lev],
        x: cellCenter(48),
        y: cellCenter(32),
        flags: 0,
      });
      s.applyCommand({
        kind: CommandKind.Move,
        player: 0,
        units: [car],
        x: cellCenter(48),
        y: cellCenter(22),
        flags: 0,
      });
      s.run(40);
    }

    expect(simWater.world.entities.posX[levWater]).toBeGreaterThan(startX + 4 * 65536);
    expect(simWater.world.entities.posX[levWater]).toBe(simGrass.world.entities.posX[levGrass]);
    expect(simWater.world.entities.posX[carWater]).toBeLessThan(simGrass.world.entities.posX[carGrass]);
  });

  it("unit trait: vg_mortar_crawler deterministically craters ground targets and spares flying targets", () => {
    const runMortar = (targetDef: string) => {
      const sim = makeSim("terra", "rook", { seed: 77, h: 4 });
      expect(sim.content.uFlags[unitIdx(sim, "vg_mortar_crawler")] & UnitFlag.MakesCraters).not.toBe(0);
      const mortar = spawnAtCell(sim, "vg_mortar_crawler", 0, 20, 32);
      const target = spawnAtCell(sim, targetDef, 1, 34, 32);
      sim.world.entities.maxHp[target] = 50_000;
      sim.world.entities.hp[target] = 50_000;
      stunForever(sim, target);
      sim.world.entities.order[mortar] = Order.Attack;
      sim.world.entities.target[mortar] = target;
      sim.world.entities.targetGen[mortar] = sim.world.entities.gen[target];
      sim.run(2400); // 40 shots at 60 attackTicks
      return { height: sim.world.heights[cellIndex(sim.world, 34, 32)], hash: sim.stateHash() };
    };

    const groundA = runMortar("vg_titan");
    const groundB = runMortar("vg_titan");
    expect(groundA.height).toBeLessThan(4);
    expect(groundA).toEqual(groundB);

    const air = runMortar("vg_gunship");
    expect(air.height).toBe(4);
  });

  it("sandstorm aircraftSlow slows flying units without slowing ground units", () => {
    const setup = (triggerSandstorm: boolean) => {
      const sim = makeSim("terra", "rook");
      const flyer = spawnAtCell(sim, "vg_gunship", 0, 18, 32);
      const ground = spawnAtCell(sim, "vg_jeep", 0, 18, 24);
      if (triggerSandstorm) {
        const idx = sim.content.disasters.findIndex((d) => d.def.id === "sandstorm");
        expect(idx).toBeGreaterThanOrEqual(0);
        sim.disasters.mode = DisasterMode.Light;
        sim.disasters.activeIndex = idx;
        sim.disasters.phase = DisasterPhase.Warning;
        sim.disasters.phaseUntil = sim.tick;
      }
      // Step 2 ticks so Warning -> Active queues effects and powersSystem applies them.
      sim.run(2);
      return { sim, flyer, ground };
    };

    const control = setup(false);
    const storm = setup(true);

    expect(storm.sim.world.entities.statusUntil[storm.flyer * STATUS_SLOTS + StatusSlot.Slow]).toBeGreaterThan(
      storm.sim.tick,
    );
    expect(storm.sim.world.entities.statusMag[storm.flyer * STATUS_SLOTS + StatusSlot.Slow]).toBe(30);
    expect(storm.sim.world.entities.statusUntil[storm.ground * STATUS_SLOTS + StatusSlot.Slow]).toBe(0);

    const startX = cellCenter(18);
    for (const s of [control, storm]) {
      s.sim.applyCommand({
        kind: CommandKind.Move,
        player: 0,
        units: [s.flyer],
        x: cellCenter(46),
        y: cellCenter(32),
        flags: 0,
      });
      s.sim.applyCommand({
        kind: CommandKind.Move,
        player: 0,
        units: [s.ground],
        x: cellCenter(46),
        y: cellCenter(24),
        flags: 0,
      });
      s.sim.run(20);
    }

    const ctrlFlyerDist = control.sim.world.entities.posX[control.flyer] - startX;
    const stormFlyerDist = storm.sim.world.entities.posX[storm.flyer] - startX;
    const ctrlGroundDist = control.sim.world.entities.posX[control.ground] - startX;
    const stormGroundDist = storm.sim.world.entities.posX[storm.ground] - startX;

    expect(stormFlyerDist).toBeGreaterThan(0);
    expect(stormFlyerDist).toBeLessThan(ctrlFlyerDist);
    expect(stormGroundDist).toBeGreaterThan(0);
    expect(stormGroundDist).toBe(ctrlGroundDist);
  });
});
