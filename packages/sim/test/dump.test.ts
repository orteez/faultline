import { CommandKind, NO_UNIT } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { diffDumps, dumpState, hashDump } from "../src/dump.ts";
import { EntityType } from "../src/entities.ts";
import { Sim } from "../src/sim.ts";

const CHECK_TICKS = [0, 50, 150, 300] as const;

function owned(sim: Sim, player: number, type?: number): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (e.alive[id] && e.owner[id] === player && (type === undefined || e.type[id] === type)) {
      out.push(id);
    }
  }
  return out;
}

function unitsOf(sim: Sim, player: number): number[] {
  return [...owned(sim, player, EntityType.Unit), ...owned(sim, player, EntityType.Dozer)];
}

function assertDumpMatchesHash(sim: Sim): void {
  const dump = dumpState(sim);
  expect(dump.tick).toBe(sim.tick);
  expect(dump.simVersion).toBe(sim.version);
  expect(hashDump(dump)).toBe(sim.stateHash());
}

describe("dumpState / hashDump", () => {
  it("matches sim.stateHash() on a fresh procedural match", () => {
    const sim = new Sim({ seed: 7, players: 2 });
    for (const target of CHECK_TICKS) {
      while (sim.tick < target) sim.step();
      assertDumpMatchesHash(sim);
    }
  });

  it("matches sim.stateHash() across terraform edits", () => {
    const sim = new Sim({ seed: 101, players: 2, chargeTerraform: false });
    const hub0 = owned(sim, 0, EntityType.Hub)[0];
    const hx = sim.world.entities.posX[hub0] >> 17;
    const hy = sim.world.entities.posY[hub0] >> 17;
    for (let t = 1; t < 300; t += 15) {
      sim.enqueue(t, [
        {
          kind: CommandKind.Terraform,
          player: 0,
          unit: NO_UNIT,
          cx: hx + 12 + (t % 9),
          cy: hy + (t % 2 === 0 ? 10 : -10),
          radius: 1 + (t % 3),
          delta: t % 30 === 1 ? -1 : 1,
        },
        {
          kind: CommandKind.Terraform,
          player: 0,
          unit: NO_UNIT,
          cx: hx + 14 + (t % 7),
          cy: hy + 8,
          radius: 1,
          delta: 0,
        },
      ]);
    }
    for (const target of CHECK_TICKS) {
      while (sim.tick < target) sim.step();
      assertDumpMatchesHash(sim);
    }
  });

  it("matches sim.stateHash() during movement, pathing, and combat", () => {
    const sim = new Sim({ seed: 202, players: 2 });
    const hub0 = owned(sim, 0, EntityType.Hub)[0];
    const hub1 = owned(sim, 1, EntityType.Hub)[0];
    const u0 = unitsOf(sim, 0);
    const u1 = unitsOf(sim, 1);
    const e = sim.world.entities;
    const midX = (e.posX[hub0] + e.posX[hub1]) >> 1;
    const midY = (e.posY[hub0] + e.posY[hub1]) >> 1;
    sim.enqueue(1, [
      { kind: CommandKind.Move, player: 0, units: u0, x: midX, y: midY, flags: 2 },
      { kind: CommandKind.Move, player: 1, units: u1, x: midX, y: midY, flags: 2 },
    ]);
    sim.enqueue(40, [
      { kind: CommandKind.Move, player: 0, units: u0, x: e.posX[hub1], y: e.posY[hub1], flags: 2 },
      { kind: CommandKind.Move, player: 1, units: u1, x: e.posX[hub0], y: e.posY[hub0], flags: 2 },
    ]);
    for (const target of CHECK_TICKS) {
      while (sim.tick < target) sim.step();
      assertDumpMatchesHash(sim);
    }
  });

  it("matches sim.stateHash() with pending powers and terrain reverts", () => {
    const sim = new Sim({ seed: 303, players: 2 });
    // Queue a pending power effect and a timed terrain revert far enough out that every
    // checkpoint sees both non-empty pending arrays and non-empty reverts.
    sim.peTick[0] = 350;
    sim.pePlayer[0] = 0;
    sim.pePower[0] = 1;
    sim.peEffect[0] = 2;
    sim.peCoords[0] = 20;
    sim.peCoords[1] = 22;
    sim.peCoords[2] = 3;
    sim.peCoords[3] = 1;
    sim.peCount = 1;
    sim.reverts.push({ tick: 400, cells: Int32Array.from([10, 11, 12]), old: Uint8Array.from([1, 2, 3]) });

    // Also advance LP and cast a real power if affordable.
    sim.players.lp[0] = 1000;
    sim.players.ce[0] = 500 * 65536;
    sim.enqueue(10, [{ kind: CommandKind.CastPower, player: 0, slot: 0, cx: 40, cy: 40, cx2: 42, cy2: 42 }]);

    for (const target of CHECK_TICKS) {
      while (sim.tick < target) sim.step();
      expect(sim.peCount).toBeGreaterThanOrEqual(1);
      expect(sim.reverts.length).toBeGreaterThanOrEqual(1);
      assertDumpMatchesHash(sim);
    }
  });

  it("returns a detached snapshot unaffected by later steps", () => {
    const sim = new Sim({ seed: 42, players: 2 });
    const snap = dumpState(sim);
    const hashBefore = hashDump(snap);
    sim.run(20);
    expect(hashDump(snap)).toBe(hashBefore);
    expect(hashDump(snap)).not.toBe(sim.stateHash());
  });
});

describe("diffDumps", () => {
  it("reports zero diffs for identical dumps", () => {
    const sim = new Sim({ seed: 9, players: 2 });
    const a = dumpState(sim);
    const b = dumpState(sim);
    const diff = diffDumps(a, b);
    expect(diff.hashA).toBe(diff.hashB);
    expect(diff.sections).toEqual([]);
  });

  it("pinpoints a 1-field entity mutation (posX[id] += 1)", () => {
    const sim = new Sim({ seed: 10, players: 2 });
    const id = unitsOf(sim, 0)[0];
    const before = dumpState(sim);
    const oldX = sim.world.entities.posX[id];
    sim.world.entities.posX[id] = oldX + 1;
    const after = dumpState(sim);

    const diff = diffDumps(before, after);
    expect(diff.hashA).not.toBe(diff.hashB);
    expect(diff.sections).toEqual([
      { name: "entities.posX", totalDiffs: 1, diffs: [{ index: id, a: oldX, b: oldX + 1 }] },
    ]);
  });

  it("pinpoints a 1-cell terrain mutation (heights[cell] += 1)", () => {
    const sim = new Sim({ seed: 11, players: 2 });
    const cell = 137;
    const before = dumpState(sim);
    const oldH = sim.world.heights[cell];
    sim.world.heights[cell] = oldH + 1;
    const after = dumpState(sim);

    const diff = diffDumps(before, after);
    expect(diff.sections).toEqual([
      { name: "world.heights", totalDiffs: 1, diffs: [{ index: cell, a: oldH, b: oldH + 1 }] },
    ]);
  });

  it("pinpoints a 1-player supply mutation (supply[0] += 100)", () => {
    const sim = new Sim({ seed: 12, players: 2 });
    const before = dumpState(sim);
    const oldSupply = sim.world.supply[0];
    sim.world.supply[0] = oldSupply + 100;
    const after = dumpState(sim);

    const diff = diffDumps(before, after);
    expect(diff.sections).toEqual([
      { name: "world.supply", totalDiffs: 1, diffs: [{ index: 0, a: oldSupply, b: oldSupply + 100 }] },
    ]);
  });

  it("caps shown diffs per section at maxPerSection while keeping exact totalDiffs", () => {
    const sim = new Sim({ seed: 13, players: 2 });
    const before = dumpState(sim);
    for (let c = 0; c < 30; c++) sim.world.heights[c] ^= 1;
    const after = dumpState(sim);

    const diff = diffDumps(before, after, 5);
    expect(diff.sections).toHaveLength(1);
    expect(diff.sections[0].name).toBe("world.heights");
    expect(diff.sections[0].totalDiffs).toBe(30);
    expect(diff.sections[0].diffs).toHaveLength(5);
    expect(diff.sections[0].diffs.map((d) => d.index)).toEqual([0, 1, 2, 3, 4]);
  });
});
