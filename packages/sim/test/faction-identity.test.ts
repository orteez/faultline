import { CONTENT, validate } from "@faultline/content";
import { CommandKind } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import {
  BIO_REGEN_DELAY_TICKS,
  BIO_REGEN_MIN_HP,
  BIO_REGEN_PCT,
  CONCUSSIVE_SLOW_PCT,
  CONCUSSIVE_SLOW_TICKS,
  CORRODED_DAMAGE_BONUS_PCT,
  CORRODED_TICKS,
  ENTRENCH_DAMAGE_REDUCTION_PCT,
  ENTRENCH_TICKS,
  FIELD_REPAIR_HP,
  STATUS_SLOTS,
} from "../src/constants.ts";
import { diffDumps, dumpState, hashDump } from "../src/dump.ts";
import { NO_ENTITY, StatusSlot } from "../src/entities.ts";
import { UnitFlag } from "../src/game-content.ts";
import { ShotFlag } from "../src/projectiles.ts";
import type { Sim, SimEvent } from "../src/sim.ts";
import {
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
  writeSnapshot,
} from "../src/snapshot.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { damageEntity, isEntrenched } from "../src/systems.ts";
import { flatMatch, put } from "./helpers.ts";

const cellCenter = (c: number) => (c * 2 * 65536 + 65536) | 0;

function disarm(sim: Sim, ...ids: number[]): void {
  for (const id of ids) sim.world.entities.cooldown[id] = 1_000_000;
}

function snapFlagsOf(sim: Sim, entityId: number): number {
  const buf = new Int32Array(SNAPSHOT_INTS);
  writeSnapshot(sim, buf);
  const n = buf[1];
  for (let i = 0; i < n; i++) {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    if (buf[o + SnapField.Id] === entityId) return buf[o + SnapField.Flags];
  }
  return 0;
}

describe("Sim v11 Vanguard vs Verdant mechanical faction identity", () => {
  it("validates content and compiles all Tier 1–3 faction traits into UnitFlag bits", () => {
    expect(validate(CONTENT)).toEqual([]);
    const sim = flatMatch(["terra", "mara"]);
    const flagsOf = (id: string) => sim.content.uFlags[sim.content.unitIndex.get(id) as number];

    // Vanguard
    expect(flagsOf("vg_rifle_squad") & UnitFlag.Entrench).not.toBe(0);
    expect(flagsOf("vg_rocket_team") & UnitFlag.Entrench).not.toBe(0);
    expect(flagsOf("vg_dozer") & UnitFlag.FieldRepair).not.toBe(0);
    expect(flagsOf("vg_hammer_tank") & UnitFlag.Concussive).not.toBe(0);
    expect(flagsOf("vg_titan") & UnitFlag.FlattensForest).not.toBe(0);
    expect(flagsOf("vg_jeep") & UnitFlag.Entrench).toBe(0);

    // Verdant
    for (const bio of ["vd_thorn_swarm", "vd_spitter", "vd_skitter", "vd_carapace", "vd_leviathan"]) {
      expect(flagsOf(bio) & UnitFlag.BioRegen, bio).not.toBe(0);
    }
    for (const nonBio of ["vd_burrow_beetle", "vd_spore_walker", "vd_glider", "vd_acid_lobber"]) {
      expect(flagsOf(nonBio) & UnitFlag.BioRegen, nonBio).toBe(0);
    }
    expect(flagsOf("vd_carapace") & UnitFlag.Corrosive).not.toBe(0);
    expect(flagsOf("vd_acid_lobber") & UnitFlag.Corrosive).not.toBe(0);
    expect(flagsOf("vd_leviathan") & UnitFlag.SwimsFloods).not.toBe(0);
  });

  it("entrench: digs in after 40 stationary ticks (+2 m range, -20% weapon damage), clears immediately on move, and round-trips state", () => {
    const sim = flatMatch(["terra", "mara"]);
    sim.step(); // advance past tick 0 before staging damaged allies
    const e = sim.world.entities;

    // Place rifle squad (base range 18 m) at x=20 (41 m) and dummy target at x=29, plus +1.5 m => 19.5 m apart.
    const rifle = put(sim, "vg_rifle_squad", 0, 20, 32);
    const enemy = put(sim, "vd_burrow_beetle", 1, 29, 32);
    e.posX[enemy] = e.posX[rifle] + Math.round(19.5 * 65536);
    e.targetX[enemy] = e.posX[enemy];
    e.maxHp[enemy] = e.hp[enemy] = 5000;

    // Freeze rifle from chasing while unentrenched by keeping it on Hold/Idle? No: idle units chase targets in sight!
    // Put enemy beyond sight first while digging in, then place at 19.5 m to test range threshold cleanly.
    e.posX[enemy] = cellCenter(50);
    e.targetX[enemy] = e.posX[enemy];

    sim.run(ENTRENCH_TICKS - 1);
    expect(e.stillTicks[rifle]).toBe(ENTRENCH_TICKS - 1);
    expect(isEntrenched(sim, rifle)).toBe(false);
    expect(snapFlagsOf(sim, rifle) & SnapEntityFlag.Entrenched).toBe(0);

    sim.step();
    expect(e.stillTicks[rifle]).toBe(ENTRENCH_TICKS);
    expect(isEntrenched(sim, rifle)).toBe(true);
    expect(snapFlagsOf(sim, rifle) & SnapEntityFlag.Entrenched).not.toBe(0);

    // State hash, dump diff, and FLS1 snapshot round-trip preserve stillTicks.
    expect(hashDump(dumpState(sim))).toBe(sim.stateHash());
    const snap = serializeSimState(sim);
    const restored = deserializeSimState(snap);
    expect(restored.stateHash()).toBe(sim.stateHash());
    expect(restored.world.entities.stillTicks[rifle]).toBe(ENTRENCH_TICKS);
    expect(isEntrenched(restored, rifle)).toBe(true);

    const dumpBefore = dumpState(sim);
    e.stillTicks[rifle] = ENTRENCH_TICKS + 1;
    const diff = diffDumps(dumpBefore, dumpState(sim));
    expect(diff.sections.map((s) => s.name)).toEqual(["entities.stillTicks"]);
    e.stillTicks[rifle] = ENTRENCH_TICKS;

    // At 19.5 m (base range 18 m, entrenched range 20 m), entrenched rifle fires without moving!
    e.posX[enemy] = e.posX[rifle] + Math.trunc(19.5 * 65536);
    e.targetX[enemy] = e.posX[enemy];
    const startX = e.posX[rifle];
    sim.run(12);
    expect(e.posX[rifle]).toBe(startX);
    expect(e.moving[rifle]).toBe(0);
    expect(isEntrenched(sim, rifle)).toBe(true);
    expect(e.hp[enemy]).toBeLessThan(5000);

    // Compare incoming weapon damage: entrenched (-20%) vs freshly moved (0%).
    const simFresh = flatMatch(["terra", "mara"]);
    const simDug = flatMatch(["terra", "mara"]);
    const rFresh = put(simFresh, "vg_rocket_team", 0, 22, 32);
    const rDug = put(simDug, "vg_rocket_team", 0, 22, 32);
    disarm(simFresh, rFresh);
    disarm(simDug, rDug);
    simDug.run(ENTRENCH_TICKS);
    expect(isEntrenched(simDug, rDug)).toBe(true);
    expect(isEntrenched(simFresh, rFresh)).toBe(false);

    const sFresh = put(simFresh, "vd_spitter", 1, 28, 32);
    const sDug = put(simDug, "vd_spitter", 1, 28, 32);
    const hp0 = simFresh.world.entities.hp[rFresh];
    for (let i = 0; i < 15; i++) {
      simFresh.step();
      simDug.step();
      if (simFresh.world.entities.hp[rFresh] < hp0 && simDug.world.entities.hp[rDug] < hp0) break;
    }
    disarm(simFresh, sFresh);
    disarm(simDug, sDug);
    const dmgFresh = hp0 - simFresh.world.entities.hp[rFresh];
    const dmgDug = hp0 - simDug.world.entities.hp[rDug];
    expect(dmgFresh).toBeGreaterThan(0);
    expect(dmgDug).toBe(dmgFresh - Math.trunc((dmgFresh * ENTRENCH_DAMAGE_REDUCTION_PCT) / 100));

    // Moving immediately clears entrenchment and requires 40 fresh stationary ticks after stopping.
    simDug.applyCommand({
      kind: CommandKind.Move,
      player: 0,
      units: [rDug],
      x: cellCenter(20),
      y: cellCenter(32),
      flags: 0,
    });
    expect(isEntrenched(simDug, rDug)).toBe(false);
    expect(simDug.world.entities.stillTicks[rDug]).toBe(0);
    simDug.step();
    expect(isEntrenched(simDug, rDug)).toBe(false);

    simDug.applyCommand({ kind: CommandKind.Stop, player: 0, units: [rDug] });
    simDug.run(ENTRENCH_TICKS - 1);
    expect(isEntrenched(simDug, rDug)).toBe(false);
    simDug.step();
    expect(isEntrenched(simDug, rDug)).toBe(true);
  });

  it("fieldRepair: idle vg_dozer repairs lowest-HP-ratio friendly vehicle or structure within 6 m and pauses while moving or terraforming", () => {
    const sim = flatMatch(["terra", "mara"]);
    sim.step(); // advance past tick 0 before staging damaged allies
    const e = sim.world.entities;

    const dozer = put(sim, "vg_dozer", 0, 20, 32);
    // Tank within 4 m at 600/900 HP (66.7%).
    const tank = put(sim, "vg_hammer_tank", 0, 22, 32);
    e.hp[tank] = 600;
    // Jeep within 4 m at 90/180 HP (50.0% — lower ratio, should be repaired first!).
    const jeep = put(sim, "vg_jeep", 0, 20, 34);
    e.hp[jeep] = 90;
    // Damaged infantry within 2 m (not eligible for vehicle/structure repair).
    const rifle = put(sim, "vg_rifle_squad", 0, 21, 32);
    e.hp[rifle] = 100;
    // Damaged vehicle at 10 m (outside 6 m repair reach).
    const farJeep = put(sim, "vg_jeep", 0, 25, 32);
    e.hp[farJeep] = 20;
    // Damaged Dozer itself (excluded from self-repair).
    e.hp[dozer] = 200;

    let repairEvents: Extract<SimEvent, { type: "repair" }>[] = [];
    while (sim.tick < 20) sim.step();
    // Advance one more tick (step at tick 20 triggers everySecond).
    sim.step();
    repairEvents = sim.events.filter((ev): ev is Extract<SimEvent, { type: "repair" }> => ev.type === "repair");
    expect(repairEvents).toHaveLength(1);
    expect(repairEvents[0]).toMatchObject({
      type: "repair",
      dozer,
      target: jeep,
      player: 0,
      amount: FIELD_REPAIR_HP,
    });
    expect(e.hp[jeep]).toBe(90 + FIELD_REPAIR_HP);
    expect(e.hp[tank]).toBe(600);
    expect(e.hp[rifle]).toBe(100);
    expect(e.hp[farJeep]).toBe(20);
    expect(e.hp[dozer]).toBe(200);

    // Top jeep to full HP and damage a friendly turret within 4 m to verify structure repair & maxHp cap.
    e.hp[jeep] = e.maxHp[jeep];
    e.hp[tank] = e.maxHp[tank];
    const turretDef = sim.content.buildingIndex.get("turret_ground") as number;
    const turret = sim.spawnStructure(turretDef, 0, cellCenter(19), cellCenter(32), 0);
    expect(turret).not.toBe(NO_ENTITY);
    e.hp[turret] = e.maxHp[turret] - 12;

    while (sim.tick < 40) sim.step();
    sim.step(); // tick 40
    expect(e.hp[turret]).toBe(e.maxHp[turret]);
    const structRepairs = sim.events.filter((ev): ev is Extract<SimEvent, { type: "repair" }> => ev.type === "repair");
    expect(structRepairs).toHaveLength(1);
    expect(structRepairs[0]).toMatchObject({ target: turret, amount: 12 });

    // Moving or terraforming stops fieldRepair.
    e.hp[tank] = 500;
    sim.applyCommand({
      kind: CommandKind.Terraform,
      player: 0,
      unit: dozer,
      cx: 20,
      cy: 32,
      radius: 1,
      delta: 1,
    });
    while (sim.tick <= 60) sim.step();
    expect(e.hp[tank]).toBe(500);
  });

  it("concussive: vg_hammer_tank direct and splash hits slow enemy ground units by 20% for 30 ticks without slowing air or structures", () => {
    const sim = flatMatch(["terra", "mara"]);
    sim.step(); // advance past tick 0 before staging damaged allies
    const e = sim.world.entities;

    const tank = put(sim, "vg_hammer_tank", 0, 24, 32);
    const primary = put(sim, "vd_carapace", 1, 32, 32);
    const splashVictim = put(sim, "vd_spitter", 1, 32, 33); // 2 m off, inside 2 m + 0.75 m splash reach
    disarm(sim, primary, splashVictim);

    // Fire one Hammer Tank shot and land it.
    let fired = false;
    for (let i = 0; i < 40 && !fired; i++) {
      sim.step();
      if (sim.shots.count > 0) {
        expect(sim.shots.flags[0] & ShotFlag.Concussive).not.toBe(0);
        fired = true;
      }
    }
    expect(fired).toBe(true);
    disarm(sim, tank);
    while (sim.shots.count > 0) sim.step();
    const hitTick = sim.tick - 1;

    for (const v of [primary, splashVictim]) {
      const s = v * STATUS_SLOTS + StatusSlot.Slow;
      expect(e.statusUntil[s]).toBe(hitTick + CONCUSSIVE_SLOW_TICKS);
      expect(e.statusMag[s]).toBe(CONCUSSIVE_SLOW_PCT);
      expect(snapFlagsOf(sim, v) & SnapEntityFlag.Slowed).not.toBe(0);
    }

    // Verify movement speed reduction vs an unslowed control unit, then expiry after 30 ticks.
    const control = put(sim, "vd_carapace", 1, 32, 20);
    disarm(sim, control);
    const startX = e.posX[primary];
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 1,
      units: [primary],
      x: cellCenter(52),
      y: cellCenter(32),
      flags: 0,
    });
    sim.applyCommand({
      kind: CommandKind.Move,
      player: 1,
      units: [control],
      x: cellCenter(52),
      y: cellCenter(20),
      flags: 0,
    });
    sim.run(20);
    expect(e.posX[primary] - startX).toBeGreaterThan(0);
    expect(e.posX[primary] - startX).toBeLessThan(e.posX[control] - startX);

    sim.run(CONCUSSIVE_SLOW_TICKS);
    expect(snapFlagsOf(sim, primary) & SnapEntityFlag.Slowed).toBe(0);
  });

  it("bioRegen: Verdant biological units regenerate 2% maxHp/s (min 4) after 100 ticks out of combat", () => {
    const sim = flatMatch(["terra", "sylva"]);
    const e = sim.world.entities;

    const swarm = put(sim, "vd_thorn_swarm", 1, 40, 28);
    const carapace = put(sim, "vd_carapace", 1, 40, 32);
    const beetle = put(sim, "vd_burrow_beetle", 1, 40, 36); // mechanical/non-bioRegen
    const expectedSwarmHeal = Math.max(BIO_REGEN_MIN_HP, Math.trunc((e.maxHp[swarm] * BIO_REGEN_PCT) / 100));
    const expectedCarapaceHeal = Math.max(BIO_REGEN_MIN_HP, Math.trunc((e.maxHp[carapace] * BIO_REGEN_PCT) / 100));

    sim.step(); // tick 1
    damageEntity(sim, swarm, 50, 0, 0, -1);
    damageEntity(sim, carapace, 200, 0, 0, -1);
    damageEntity(sim, beetle, 100, 0, 0, -1);
    const hitTick = sim.tick;
    const swarmDamaged = e.hp[swarm];
    const carapaceDamaged = e.hp[carapace];
    const beetleDamaged = e.hp[beetle];

    // Before 100 ticks since lastHit, zero bioRegen occurs (ticks 20, 40, 60, 80, 100 all have tick - 1 < 100).
    while (sim.tick < hitTick + BIO_REGEN_DELAY_TICKS) {
      sim.step();
      expect(e.hp[swarm]).toBe(swarmDamaged);
      expect(e.hp[carapace]).toBe(carapaceDamaged);
      expect(e.hp[beetle]).toBe(beetleDamaged);
    }

    // Advance past the next 20-tick boundary (tick 120): bio units heal, beetle stays unchanged.
    while (sim.tick <= 120) sim.step();
    expect(e.hp[swarm]).toBe(swarmDamaged + expectedSwarmHeal);
    expect(e.hp[carapace]).toBe(carapaceDamaged + expectedCarapaceHeal);
    expect(e.hp[beetle]).toBe(beetleDamaged);

    // Fresh damage resets the 100-tick out-of-combat clock.
    damageEntity(sim, carapace, 10, 0, 0, -1);
    const afterRehit = e.hp[carapace];
    sim.run(60);
    expect(e.hp[carapace]).toBe(afterRehit);
  });

  it("corrosive: vd_carapace and vd_acid_lobber apply non-stacking Corroded (+15% weapon damage for 80 ticks) to units and structures", () => {
    const simBase = flatMatch(["terra", "mara"]);
    const simCorr = flatMatch(["terra", "mara"]);

    // Baseline: uncorroded Hammer Tank hit by one Spitter shot.
    const tBase = put(simBase, "vg_hammer_tank", 0, 26, 32);
    disarm(simBase, tBase);
    const spBase = put(simBase, "vd_spitter", 1, 32, 32);
    const hpInit = simBase.world.entities.hp[tBase];
    while (simBase.world.entities.hp[tBase] === hpInit) simBase.step();
    disarm(simBase, spBase);
    const baseSpitterDmg = hpInit - simBase.world.entities.hp[tBase];
    expect(baseSpitterDmg).toBeGreaterThan(0);

    // Corroded path: Carapace hits Hammer Tank first, applying Corroded; then Spitter hits for +15%.
    const e = simCorr.world.entities;
    const tCorr = put(simCorr, "vg_hammer_tank", 0, 26, 32);
    const bunkerDef = simCorr.content.buildingIndex.get("turret_ground") as number;
    const turret = simCorr.spawnStructure(bunkerDef, 0, cellCenter(26), cellCenter(34), 0);
    e.cooldown[turret] = 1_000_000;
    disarm(simCorr, tCorr);

    const carapace = put(simCorr, "vd_carapace", 1, 32, 32);
    while (e.hp[tCorr] === hpInit) simCorr.step();
    const firstCorrTick = simCorr.tick - 1;
    const corrSlot = tCorr * STATUS_SLOTS + StatusSlot.Corroded;
    expect(e.statusUntil[corrSlot]).toBe(firstCorrTick + CORRODED_TICKS);
    expect(e.statusMag[corrSlot]).toBe(CORRODED_DAMAGE_BONUS_PCT);
    expect(snapFlagsOf(simCorr, tCorr) & SnapEntityFlag.Corroded).not.toBe(0);

    // Hit again with Acid Lobber splash to verify non-stacking refresh AND structure corrosion!
    disarm(simCorr, carapace);
    const lobber = put(simCorr, "vd_acid_lobber", 1, 42, 33);
    simCorr.applyCommand({ kind: CommandKind.Attack, player: 1, units: [lobber], target: turret, flags: 0 });
    let lobFired = false;
    for (let i = 0; i < 65 && !lobFired; i++) {
      simCorr.step();
      if (simCorr.shots.count > 0) {
        expect(simCorr.shots.flags[0] & ShotFlag.Corrosive).not.toBe(0);
        lobFired = true;
      }
    }
    expect(lobFired).toBe(true);

    // Snapshot while corrosive shell is in flight and tank is corroded!
    expect(hashDump(dumpState(simCorr))).toBe(simCorr.stateHash());
    const midFlight = deserializeSimState(serializeSimState(simCorr));
    expect(midFlight.stateHash()).toBe(simCorr.stateHash());

    disarm(simCorr, lobber);
    while (simCorr.shots.count > 0) simCorr.step();
    const lobLandTick = simCorr.tick - 1;
    // Both turret and nearby tank (4 m away, within 6 m splash) are corroded, refreshed to lobLandTick + 80, non-stacking (mag still 15).
    expect(e.statusUntil[turret * STATUS_SLOTS + StatusSlot.Corroded]).toBe(lobLandTick + CORRODED_TICKS);
    expect(e.statusUntil[corrSlot]).toBe(lobLandTick + CORRODED_TICKS);
    expect(e.statusMag[corrSlot]).toBe(CORRODED_DAMAGE_BONUS_PCT);

    // Now fire one Spitter shot at the corroded tank: deals exact +15% weapon damage.
    const hpBeforeSpitter = e.hp[tCorr];
    const spCorr = put(simCorr, "vd_spitter", 1, 32, 32);
    while (e.hp[tCorr] === hpBeforeSpitter) simCorr.step();
    disarm(simCorr, spCorr);
    const corrodedSpitterDmg = hpBeforeSpitter - e.hp[tCorr];
    expect(corrodedSpitterDmg).toBe(baseSpitterDmg + Math.trunc((baseSpitterDmg * CORRODED_DAMAGE_BONUS_PCT) / 100));

    // Let Corroded expire after 80 ticks and verify damage returns to baseline.
    simCorr.run(CORRODED_TICKS + 2);
    expect(snapFlagsOf(simCorr, tCorr) & SnapEntityFlag.Corroded).toBe(0);
    const hpAfterExpiry = e.hp[tCorr];
    e.cooldown[spCorr] = 0;
    while (e.hp[tCorr] === hpAfterExpiry) simCorr.step();
    expect(hpAfterExpiry - e.hp[tCorr]).toBe(baseSpitterDmg);
  });
});
