import {
  CommandKind,
  decodeMessage,
  encodeMessage,
  MsgType,
  PlayerControlMode,
  SYSTEM_PLAYER,
} from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { dumpState, hashDump } from "../src/dump.ts";
import { EntityType, Order } from "../src/entities.ts";
import { UnitFlag } from "../src/game-content.ts";
import { Sim } from "../src/sim.ts";

function ownedOf(sim: Sim, player: number, type?: number): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (e.alive[id] && e.owner[id] === player && (type === undefined || e.type[id] === type)) out.push(id);
  }
  return out;
}

function unitCountOf(sim: Sim, player: number): number {
  return ownedOf(sim, player, EntityType.Unit).length + ownedOf(sim, player, EntityType.Dozer).length;
}

describe("playerControl and takeover AI", () => {
  it("toggles players.aiControlled[slot], emits playerControl events, and ignores out-of-range slots", () => {
    const sim = new Sim({ seed: 5, players: 2 });
    expect(sim.players.aiControlled[1]).toBe(0);

    sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai }]);
    expect(sim.players.aiControlled[1]).toBe(1);
    expect(sim.events).toContainEqual({ type: "playerControl", slot: 1, mode: "ai" });

    // Out-of-range slot is ignored cleanly.
    sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 5, mode: PlayerControlMode.Ai }]);
    expect(sim.events.filter((ev) => ev.type === "playerControl")).toEqual([]);

    sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Human }]);
    expect(sim.players.aiControlled[1]).toBe(0);
    expect(sim.events).toContainEqual({ type: "playerControl", slot: 1, mode: "human" });
  });

  it("deterministically builds, trains, and defends across two independent Sims while aiControlled[1] === 1", () => {
    const a = new Sim({ seed: 77, players: 2, startingSupply: 1500 });
    const b = new Sim({ seed: 77, players: 2, startingSupply: 1500 });

    const initialStructures = a.players.structures[1];
    const initialPop = a.players.popUsed[1];
    const initialUnits = unitCountOf(a, 1);

    const toggleAi = [{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai }];
    a.step(toggleAi);
    b.step(toggleAi);

    for (let t = 1; t < 600; t++) {
      // At tick 350, spawn an enemy unit near player 1's hub to exercise defense orders.
      if (t === 350) {
        for (const sim of [a, b]) {
          const hub1 = ownedOf(sim, 1, EntityType.Hub)[0];
          const hx = sim.world.entities.posX[hub1];
          const hy = sim.world.entities.posY[hub1];
          const u = sim.content.unitForRole(sim.players.faction[0], "starterInfantry");
          sim.spawnUnit(u, 0, hx + 16 * 65536, hy);
        }
      }
      a.step();
      b.step();
      if (a.tick % 100 === 0) {
        expect(a.stateHash()).toBe(b.stateHash());
        expect(hashDump(dumpState(a))).toBe(a.stateHash());
      }
    }

    expect(a.stateHash()).toBe(b.stateHash());
    expect(a.players.structures[1]).toBeGreaterThan(initialStructures);
    expect(a.players.popUsed[1] > initialPop || unitCountOf(a, 1) > initialUnits).toBe(true);
    expect(hashDump(dumpState(a))).toBe(a.stateHash());
  });

  it("issues defense attack-move orders when a threat enters 48 m of the hub", () => {
    const sim = new Sim({ seed: 88, players: 2, startingSupply: 1500 });
    const hub1 = ownedOf(sim, 1, EntityType.Hub)[0];
    const hx = sim.world.entities.posX[hub1];
    const hy = sim.world.entities.posY[hub1];
    const u = sim.content.unitForRole(sim.players.faction[0], "starterInfantry");
    sim.spawnUnit(u, 0, hx + 20 * 65536, hy);

    sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai }]);
    // Step to tick 11 so takeover AI executes for slot 1 (tick % 10 === 1).
    sim.run(12);

    const e = sim.world.entities;
    const defenders = ownedOf(sim, 1, EntityType.Unit).filter(
      (id) => sim.content.uDamage[e.def[id]] > 0 && (sim.content.uFlags[e.def[id]] & UnitFlag.CanTerraform) === 0,
    );
    expect(defenders.length).toBeGreaterThan(0);
    expect(
      defenders.some((id) => e.order[id] === Order.AttackMove || e.order[id] === Order.Attack || e.engaged[id] === 1),
    ).toBe(true);
  });

  it("stops takeover AI actions after switching back to PlayerControlMode.Human", () => {
    const sim = new Sim({ seed: 33, players: 2, startingSupply: 1500 });
    const initialStructures = sim.players.structures[1];
    const initialPop = sim.players.popUsed[1];

    // Toggle to AI at tick 0 (slot 1 runs on ticks where tick % 10 === 1), then revert at tick 0/1 before AI fires.
    sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai }]);
    expect(sim.players.aiControlled[1]).toBe(1);
    sim.step([{ kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Human }]);
    expect(sim.players.aiControlled[1]).toBe(0);

    sim.run(200);
    expect(sim.players.structures[1]).toBe(initialStructures);
    expect(sim.players.popUsed[1]).toBe(initialPop);
    expect(hashDump(dumpState(sim))).toBe(sim.stateHash());
  });

  it("round-trips PlayerControl commands through encodeMessage/decodeMessage (MsgType.Turn)", () => {
    const msg = {
      type: MsgType.Turn,
      tick: 123,
      commands: [
        { kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai },
        { kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Human },
      ],
    } as const;

    const bytes = encodeMessage({
      type: msg.type,
      tick: msg.tick,
      commands: [...msg.commands],
    });
    const decoded = decodeMessage(bytes);
    expect(decoded).toEqual({
      type: MsgType.Turn,
      tick: 123,
      commands: [
        { kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Ai },
        { kind: CommandKind.PlayerControl, player: SYSTEM_PLAYER, slot: 1, mode: PlayerControlMode.Human },
      ],
    });
  });
});
