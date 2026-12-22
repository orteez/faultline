import { type Command, CommandKind, NO_UNIT } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { TICK_MS } from "../src/constants.ts";
import { hubCell } from "../src/mapgen.ts";
import { Sim, type SimConfig } from "../src/sim.ts";
import { type HostEnv, SimHost } from "../src/worker.ts";
import type { FromWorker, RecordedTurn } from "../src/worker-protocol.ts";

const CONFIG: SimConfig = { seed: 202604 };

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

class FakeEnv implements HostEnv {
  t = 0;
  readonly messages: FromWorker[] = [];
  private timers: Timer[] = [];
  private seq = 0;
  private toRelease: ArrayBuffer[] = [];
  host!: SimHost;

  now(): number {
    return this.t;
  }
  wake(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  cancel(handle: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== handle);
  }
  post(msg: FromWorker): void {
    this.messages.push(msg);
    if (msg.type === "snapshot" && msg.buffer) this.toRelease.push(msg.buffer);
  }
  runUntil(until: number): void {
    for (let guard = 0; guard < 1_000_000; guard++) {
      let next: Timer | undefined;
      for (const x of this.timers)
        if (x.at <= until && (!next || x.at < next.at || (x.at === next.at && x.id < next.id))) next = x;
      if (!next) break;
      const due = next;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
      for (const buffer of this.toRelease.splice(0)) this.host.handle({ type: "release", buffer });
    }
    this.t = Math.max(this.t, until);
  }
  of<T extends FromWorker["type"]>(type: T): Extract<FromWorker, { type: T }>[] {
    return this.messages.filter((m): m is Extract<FromWorker, { type: T }> => m.type === type);
  }
}

function buildReplayTurns(config: SimConfig): RecordedTurn[] {
  const probe = new Sim(config);
  const [hx0, hy0] = hubCell(probe.world, 0);
  const [hx1, hy1] = hubCell(probe.world, 1);
  const turns: RecordedTurn[] = [];
  for (let i = 0; i < 30; i++) {
    const tick = 20 + i * 50;
    const player = i % 2;
    const hx = player === 0 ? hx0 : hx1;
    const hy = player === 0 ? hy0 : hy1;
    const commands: Command[] = [
      {
        kind: CommandKind.Terraform,
        player,
        unit: NO_UNIT,
        cx: hx + 10 + (i % 7),
        cy: hy - 6 + ((i / 7) | 0),
        radius: 1,
        delta: i % 2 === 0 ? 1 : -1,
      },
    ];
    turns.push({ tick, commands });
  }
  return turns;
}

function referenceHashes(config: SimConfig, turns: RecordedTurn[], targets: number[]): Map<number, number> {
  const ref = new Sim(config);
  const byTick = new Map<number, Command[]>();
  for (const t of turns) byTick.set(t.tick, t.commands);
  const max = Math.max(...targets);
  const out = new Map<number, number>();
  if (targets.includes(0)) out.set(0, ref.stateHash());
  while (ref.tick < max) {
    ref.step(byTick.get(ref.tick) ?? []);
    if (targets.includes(ref.tick)) out.set(ref.tick, ref.stateHash());
  }
  return out;
}

function makeReplayHost(config: SimConfig, replayTurns: RecordedTurn[]) {
  const env = new FakeEnv();
  const host = new SimHost(env);
  env.host = host;
  host.handle({
    type: "init",
    config,
    mode: "local",
    localPlayer: 0,
    inputDelayTicks: 3,
    replayTurns,
  });
  return { env, host, sim: () => host.sim as Sim };
}

describe("SimHost replay seeking & playback speed (Sim v6)", () => {
  it("seekReplay matches an uninterrupted fresh Sim hash at every target across snapshot boundaries", () => {
    const turns = buildReplayTurns(CONFIG);
    const targets = [1300, 450, 0, 1400];
    const expected = referenceHashes(CONFIG, turns, targets);

    const { env, host } = makeReplayHost(CONFIG, turns);
    // Advance replay to tick 200 before seeking.
    env.runUntil(199 * TICK_MS);
    expect(host.sim?.tick).toBe(200);

    const restoredMessages: Extract<FromWorker, { type: "restored" }>[] = [];
    for (const targetTick of targets) {
      const before = env.of("restored").length;
      host.handle({ type: "seekReplay", targetTick });
      const after = env.of("restored");
      expect(after.length).toBe(before + 1);
      const restored = after[after.length - 1];
      expect(restored.tick).toBe(targetTick);
      expect(restored.hash).toBe(expected.get(targetTick));
      expect(host.sim?.stateHash()).toBe(expected.get(targetTick));
      restoredMessages.push(restored);
    }

    // Confirm seeking to 1300 cached snapshots at 600 and 1200 so seeking to 1400 only fast-forwards 200 ticks.
    expect(restoredMessages[0].fastForwardTicks).toBe(1300);
    expect(restoredMessages[1].fastForwardTicks).toBe(450);
    expect(restoredMessages[2].fastForwardTicks).toBe(0);
    expect(restoredMessages[3].fastForwardTicks).toBe(200);
  });

  it("setSpeed(0.5) halves playback rate relative to 1x using a fake clock", () => {
    const turns = buildReplayTurns(CONFIG);

    const normal = makeReplayHost(CONFIG, turns);
    normal.env.runUntil(1000);

    const slow = makeReplayHost(CONFIG, turns);
    slow.host.handle({ type: "setSpeed", multiplier: 0.5 });
    slow.env.runUntil(1000);

    // At 20 Hz (50 ms/tick): 1x consumes turns 0..20 (tick 21), 0.5x consumes turns 0..10 (tick 11).
    expect(normal.sim().tick).toBe(21);
    expect(slow.sim().tick).toBe(11);

    // Running slow playback for 2000 ms total matches 1x at 1000 ms identically.
    slow.env.runUntil(2000);
    expect(slow.sim().tick).toBe(normal.sim().tick);
    expect(slow.sim().stateHash()).toBe(normal.sim().stateHash());

    // Switching speed mid-replay (1x for 500 ms + 0.5x for 1000 ms = 1000 ms sim time) matches too.
    const mixed = makeReplayHost(CONFIG, turns);
    mixed.env.runUntil(500);
    expect(mixed.sim().tick).toBe(11);
    mixed.host.handle({ type: "setSpeed", multiplier: 0.5 });
    mixed.env.runUntil(1500);
    expect(mixed.sim().tick).toBe(21);
    expect(mixed.sim().stateHash()).toBe(normal.sim().stateHash());
  });
});
