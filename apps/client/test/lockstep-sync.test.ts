/**
 * End-to-end lockstep synchronization test (ADR-0003, ADR-0010, ADR-0014):
 * Drives two independent SimHost instances in "lockstep" mode across a shared turn log with
 * player commands, chaos disasters, in-TURN AI takeover, simulated disconnect on client B,
 * FLS1 snapshot restore + fast-forward catch-up, and hand-back to human control.
 */
import { type Command, CommandKind, NO_UNIT, PlayerControlMode, SYSTEM_PLAYER } from "@faultline/protocol";
import type { FromWorker, RecordedTurn } from "@faultline/sim";
import { type HostEnv, SimHost } from "@faultline/sim/worker";
import { describe, expect, it } from "vitest";

function createManualHost() {
  const now = 0;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const messages: FromWorker[] = [];
  const env: HostEnv = {
    now: () => now,
    wake: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    cancel: (h) => {
      timers.delete(h as number);
    },
    post: (msg) => {
      messages.push(msg);
    },
  };
  const host = new SimHost(env);
  const drain = () => {
    for (let guard = 0; guard < 10_000; guard++) {
      let bestId = -1;
      let bestAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of timers) {
        if (entry.at < bestAt) {
          bestAt = entry.at;
          bestId = id;
        }
      }
      if (bestId === -1 || bestAt > now) break;
      const entry = timers.get(bestId);
      timers.delete(bestId);
      entry?.fn();
    }
  };
  return {
    host,
    messages,
    stepTurn(tick: number, commands: Command[]) {
      host.handle({ type: "turn", tick, commands });
      drain();
    },
    drain,
  };
}

function takeCapturedSnapshot(messages: FromWorker[], automatic: boolean): { tick: number; snapshot: ArrayBuffer } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === "stateSnapshot" && m.automatic === automatic) {
      return { tick: m.tick, snapshot: m.snapshot };
    }
  }
  throw new Error(`expected stateSnapshot (automatic=${automatic})`);
}

function takeRestored(messages: FromWorker[]): { tick: number; hash: number; fastForwardTicks: number } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === "restored") {
      return { tick: m.tick, hash: m.hash, fastForwardTicks: m.fastForwardTicks };
    }
  }
  throw new Error("expected restored message");
}

describe("lockstep client sync, AI takeover, chaos disasters & reconnect catch-up", () => {
  it("keeps two lockstep SimHosts bit-identical through takeover, disconnect, restore & hand-back", () => {
    const a = createManualHost();
    const b = createManualHost();
    const initConfig = {
      seed: 424242,
      width: 128,
      height: 128,
      players: [
        { leader: "terra", team: 0 },
        { leader: "mara", team: 1 },
      ],
      startingSupply: 600,
      allowUnitlessTerraform: true,
      fog: false,
      disasters: "chaos" as const,
      biome: "canyon",
    };

    a.host.handle({ type: "init", config: initConfig, mode: "lockstep", localPlayer: 0, inputDelayTicks: 3 });
    b.host.handle({ type: "init", config: initConfig, mode: "lockstep", localPlayer: 1, inputDelayTicks: 3 });
    a.drain();
    b.drain();

    const simA = a.host.sim;
    const simB = b.host.sim;
    expect(simA).not.toBeNull();
    expect(simB).not.toBeNull();
    if (!simA || !simB) return;

    const hub0 = simA.world.hubIds()[0];
    const barracksIdx = simA.content.buildingIndex.get("barracks") ?? 0;

    const turnLog: RecordedTurn[] = [];
    const commandsForTick = (tick: number): Command[] => {
      const cmds: Command[] = [];
      if (tick === 10) {
        cmds.push({ kind: CommandKind.Build, player: 0, hub: hub0, socket: 0, buildingType: barracksIdx });
      }
      if (tick === 40) {
        cmds.push({
          kind: CommandKind.Terraform,
          player: 0,
          unit: NO_UNIT,
          cx: 60,
          cy: 60,
          radius: 1,
          delta: 1,
        });
      }
      if (tick === 250) {
        cmds.push({
          kind: CommandKind.PlayerControl,
          player: SYSTEM_PLAYER,
          slot: 1,
          mode: PlayerControlMode.Ai,
        });
      }
      if (tick === 450) {
        cmds.push({
          kind: CommandKind.PlayerControl,
          player: SYSTEM_PLAYER,
          slot: 1,
          mode: PlayerControlMode.Human,
        });
      }
      if (tick === 500) {
        cmds.push({
          kind: CommandKind.Terraform,
          player: 1,
          unit: NO_UNIT,
          cx: 64,
          cy: 64,
          radius: 1,
          delta: -1,
        });
      }
      return cmds;
    };

    // Ticks 0..299: both lockstep hosts advance together.
    for (let tick = 0; tick < 300; tick++) {
      const cmds = commandsForTick(tick);
      turnLog.push({ tick, commands: cmds });
      a.stepTurn(tick, cmds);
      b.stepTurn(tick, cmds);
    }
    expect(simA.tick).toBe(300);
    expect(simB.tick).toBe(300);
    expect(simA.stateHash()).toBe(simB.stateHash());
    expect(simA.players.aiControlled[1]).toBe(1);

    // Host A captures a manual FLS1 snapshot at tick 300; Host B simulates disconnect through tick 449.
    a.host.handle({ type: "captureState" });
    const snap300 = takeCapturedSnapshot(a.messages, false);
    expect(snap300.tick).toBe(300);

    for (let tick = 300; tick < 450; tick++) {
      const cmds = commandsForTick(tick);
      turnLog.push({ tick, commands: cmds });
      a.stepTurn(tick, cmds);
    }
    expect(simA.tick).toBe(450);
    expect(simB.tick).toBe(300);

    // Host B reconnects via restoreState(snap300) + fast-forward of turns 300..449.
    const missedTurns = turnLog.filter((t) => t.tick >= 300 && t.tick < 450);
    b.host.handle({
      type: "restoreState",
      snapshot: snap300.snapshot.slice(0),
      fastForwardTurns: missedTurns,
    });
    const restored = takeRestored(b.messages);
    expect(restored.tick).toBe(450);
    expect(restored.fastForwardTicks).toBe(150);
    expect(restored.hash).toBe(simA.stateHash());

    // Ticks 450..699: hand-back to human control at 450, then both run identically to 700.
    for (let tick = 450; tick < 700; tick++) {
      const cmds = commandsForTick(tick);
      a.stepTurn(tick, cmds);
      b.stepTurn(tick, cmds);
    }
    expect(a.host.sim?.tick).toBe(700);
    expect(b.host.sim?.tick).toBe(700);
    expect(a.host.sim?.players.aiControlled[1]).toBe(0);
    expect(b.host.sim?.players.aiControlled[1]).toBe(0);
    expect(a.host.sim?.stateHash()).toBe(b.host.sim?.stateHash());
  });
});
