import { fromInt } from "@faultline/fixed";
import { type Command, CommandKind, decodeMessage, encodeMessage, MsgType, NO_UNIT } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { EntityStore, EntityType, RECYCLE_DELAY } from "../src/entities.ts";
import { hubCell } from "../src/mapgen.ts";
import { type ReplayTurn, runReplay, Sim } from "../src/sim.ts";
import { allHubsConnected } from "../src/terraform.ts";

function unitsOf(sim: Sim, player: number): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++)
    if (e.alive[id] && e.owner[id] === player && e.type[id] !== EntityType.Hub) out.push(id);
  return out;
}

/** A small scripted match: moves and terraforms from both players. */
function script(sim: Sim): ReplayTurn[] {
  const [ax, ay] = hubCell(sim.world, 0);
  const [bx, by] = hubCell(sim.world, 1);
  const u0 = unitsOf(sim, 0);
  const u1 = unitsOf(sim, 1);
  const turns: ReplayTurn[] = [];
  turns.push({
    tick: 3,
    commands: [
      { kind: CommandKind.Move, player: 0, flags: 0, units: u0.slice(0, 4), x: fromInt(128), y: fromInt(100) },
      { kind: CommandKind.Move, player: 1, flags: 0, units: u1.slice(0, 4), x: fromInt(120), y: fromInt(140) },
    ],
  });
  for (let i = 0; i < 20; i++) {
    turns.push({
      tick: 10 + i * 7,
      commands: [
        { kind: CommandKind.Terraform, player: 0, unit: NO_UNIT, cx: ax + 12 + i, cy: ay - 10, radius: 1, delta: 1 },
        { kind: CommandKind.Terraform, player: 1, unit: NO_UNIT, cx: bx - 12 - i, cy: by + 10, radius: 1, delta: -1 },
      ],
    });
  }
  turns.push({ tick: 90, commands: [{ kind: CommandKind.Stop, player: 0, units: u0.slice(0, 2) }] });
  return turns;
}

describe("Sim", () => {
  it("starts with every hub connected to an enemy hub (2..8 players, many seeds)", () => {
    for (let players = 2; players <= 8; players++) {
      for (let seed = 1; seed <= 6; seed++) {
        const sim = new Sim({ seed: seed * 7919, players });
        expect(sim.world.hubIds().length).toBe(players);
        expect(allHubsConnected(sim.world)).toBe(true);
      }
    }
  });

  it("same seed + same commands → same hash at every tick", () => {
    const a = new Sim({ seed: 42 });
    const b = new Sim({ seed: 42 });
    for (const t of script(a)) {
      a.enqueue(t.tick, t.commands);
      b.enqueue(t.tick, t.commands);
    }
    for (let i = 0; i < 200; i++) {
      a.step();
      b.step();
      expect(a.stateHash()).toBe(b.stateHash());
    }
  });

  it("different seed or different commands → different hash", () => {
    const base = new Sim({ seed: 42 });
    const turns = script(base);
    const h = runReplay(42, turns, 200);
    expect(runReplay(43, turns, 200)).not.toBe(h);
    const altered = turns.map((t) => ({ ...t, commands: [...t.commands] }));
    altered[0].commands = altered[0].commands.slice(1);
    expect(runReplay(42, altered, 200)).not.toBe(h);
    expect(runReplay(42, [], 200)).not.toBe(h);
  });

  it("actually applies the scripted terraforms and moves units", () => {
    const sim = new Sim({ seed: 42 });
    const terraformResults: boolean[] = [];
    for (const t of script(sim)) sim.enqueue(t.tick, t.commands);
    const start = sim.world.entities.posX[unitsOf(sim, 0)[0]];
    for (let i = 0; i < 200; i++) {
      sim.step();
      for (const ev of sim.events) if (ev.type === "terraform") terraformResults.push(ev.ok);
    }
    expect(terraformResults.length).toBe(40);
    expect(terraformResults.filter(Boolean).length).toBeGreaterThan(10);
    expect(sim.world.entities.posX[unitsOf(sim, 0)[0]]).not.toBe(start);
  });

  it("replay through the wire format reproduces the live hash", () => {
    const live = new Sim({ seed: 1234 });
    const turns = script(live);
    for (const t of turns) live.enqueue(t.tick, t.commands);
    live.run(240);

    // Encode each turn as a relay TURN packet and decode it again, as a client would.
    const wireTurns: ReplayTurn[] = turns.map((t) => {
      const msg = decodeMessage(encodeMessage({ type: MsgType.Turn, tick: t.tick, commands: t.commands }));
      if (msg.type !== MsgType.Turn) throw new Error("expected turn");
      return { tick: msg.tick, commands: msg.commands };
    });
    expect(runReplay(1234, wireTurns, 240)).toBe(live.stateHash());
  });

  it("golden hash (update deliberately with a SIM_VERSION bump)", () => {
    const sim = new Sim({ seed: 1 });
    const h0 = sim.stateHash();
    // Stable across runs within this build:
    expect(new Sim({ seed: 1 }).stateHash()).toBe(h0);
    expect(runReplay(1, script(sim), 120)).toMatchInlineSnapshot(`1890352562`);
  });

  it("ignores commands from invalid players and for units they don't own", () => {
    const a = new Sim({ seed: 5 });
    const b = new Sim({ seed: 5 });
    const enemyUnit = unitsOf(a, 1)[0];
    const bad: Command[] = [
      { kind: CommandKind.Move, player: 0, flags: 0, units: [enemyUnit], x: 0, y: 0 },
      { kind: CommandKind.Terraform, player: 7, unit: NO_UNIT, cx: 5, cy: 5, radius: 1, delta: 1 },
    ];
    a.step(bad);
    b.step([]);
    expect(a.stateHash()).toBe(b.stateHash());
  });

  it("lockstep: step(commands) equals enqueue + step()", () => {
    const a = new Sim({ seed: 9 });
    const b = new Sim({ seed: 9 });
    const turns = script(a);
    const byTick = new Map(turns.map((t) => [t.tick, t.commands]));
    for (const t of turns) b.enqueue(t.tick, t.commands);
    for (let i = 0; i < 150; i++) {
      a.step(byTick.get(a.tick) ?? []);
      b.step();
    }
    expect(a.stateHash()).toBe(b.stateHash());
  });
});

describe("EntityStore id recycling", () => {
  it("hands out fresh ids until RECYCLE_DELAY ids are free, then FIFO", () => {
    const s = new EntityStore(1024);
    const ids = Array.from({ length: RECYCLE_DELAY + 10 }, () => s.create(EntityType.Unit, 0, 0, 0, 1));
    expect(ids[0]).toBe(0);
    s.destroy(5);
    expect(s.create(EntityType.Unit, 0, 0, 0, 1)).toBe(RECYCLE_DELAY + 10); // fresh, not 5
    for (let i = 10; i < 10 + RECYCLE_DELAY; i++) s.destroy(ids[i]);
    expect(s.create(EntityType.Unit, 0, 0, 0, 1)).toBe(5); // oldest freed first
    expect(s.gen[5]).toBe(1);
  });
  it("is deterministic", () => {
    const run = () => {
      const s = new EntityStore(256);
      const out: number[] = [];
      for (let i = 0; i < 1000; i++) {
        if (i % 3 === 2 && s.count > 0) {
          for (let id = 0; id < s.highWater; id++)
            if (s.alive[id] && (id * 7 + i) % 5 === 0) {
              s.destroy(id);
              break;
            }
        } else out.push(s.create(EntityType.Unit, 0, 0, 0, 1));
      }
      return out;
    };
    expect(run()).toEqual(run());
  });
});
