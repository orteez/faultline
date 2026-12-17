import { CONTENT } from "@faultline/content";
import { type Command, CommandKind } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { EntityType } from "../src/entities.ts";
import { Sim } from "../src/sim.ts";

function owned(sim: Sim, p: number, type: number): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.owner[id] === p && e.type[id] === type) out.push(id);
  return out;
}

const unitsOf = (sim: Sim, p: number) => [...owned(sim, p, EntityType.Unit), ...owned(sim, p, EntityType.Dozer)];

describe("match systems", () => {
  it("spawns a hub and the six-unit starting squad per player", () => {
    const sim = new Sim({ seed: 3, players: 2 });
    for (let p = 0; p < 2; p++) {
      expect(owned(sim, p, EntityType.Hub)).toHaveLength(1);
      expect(unitsOf(sim, p)).toHaveLength(6);
    }
  });

  it("procedural 2-player maps are point-symmetric (no slot advantage)", () => {
    const sim = new Sim({ seed: 11, players: 2 });
    const w = sim.world;
    const n = w.cellCount;
    for (let c = 0; c < n; c++) expect(w.heights[c]).toBe(w.heights[n - 1 - c]);
    const [a, b] = owned(sim, 0, EntityType.Hub).concat(owned(sim, 1, EntityType.Hub));
    const e = w.entities;
    expect(e.posX[a] + e.posX[b]).toBe(w.width * 2 * 65536);
    expect(e.posY[a] + e.posY[b]).toBe(w.height * 2 * 65536);
  });

  it("builds an extractor on a node, earns Supply, and trains a unit", () => {
    const sim = new Sim({ seed: 5, players: 2 });
    const c = sim.content;
    const hub = owned(sim, 0, EntityType.Hub)[0];
    const extractor = c.buildingIndex.get("extractor") as number;
    const barracks = c.buildingIndex.get("barracks") as number;
    const cmds: Command[] = [
      { kind: CommandKind.Build, player: 0, hub, socket: 0, buildingType: extractor },
      { kind: CommandKind.Build, player: 0, hub, socket: 1, buildingType: barracks },
    ];
    sim.enqueue(1, cmds);
    sim.run(20 * 40);
    expect(owned(sim, 0, EntityType.Building).length).toBeGreaterThanOrEqual(2);
    expect(sim.stats.supplyEarned[0]).toBeGreaterThan(sim.stats.supplyEarned[1]);
    const rax = sim.socketAt(hub, 1);
    const unit = c.units.findIndex(
      (u) =>
        u.producedAt === "barracks" &&
        u.tier === 1 &&
        c.uFaction[c.unitIndex.get(u.id) as number] === sim.players.faction[0],
    );
    const before = unitsOf(sim, 0).length;
    sim.enqueue(sim.tick + 1, [{ kind: CommandKind.Train, player: 0, building: rax, unitType: unit, count: 1 }]);
    sim.run(c.uBuildTicks[unit] + 5);
    expect(unitsOf(sim, 0).length).toBe(before + 1);
    expect(sim.stats.unitsBuilt[unit]).toBe(1);
  });

  it("ends in a draw at the tick cap", () => {
    const sim = new Sim({ seed: 1, players: 2, maxTicks: 300 });
    while (!sim.isOver) sim.step();
    expect(sim.tick).toBe(300);
    expect(sim.outcome).toMatchObject({ winnerTeam: -1, reason: "timeout" });
  });

  it("simulates injected content", () => {
    const units = CONTENT.units.map((u) => (u.id === "vg_rifle_squad" ? { ...u, hp: 999 } : u));
    const sim = new Sim({ seed: 1, players: 2, content: { ...CONTENT, units } });
    const id = sim.content.unitIndex.get("vg_rifle_squad") as number;
    expect(sim.content.uHp[id]).toBe(999);
    expect(new Sim({ seed: 1, players: 2 }).stateHash()).not.toBe(sim.stateHash());
  });
});
