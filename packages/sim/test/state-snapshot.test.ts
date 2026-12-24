import { performance } from "node:perf_hooks";
import { gzipSync } from "node:zlib";
import { type Command, CommandKind, NO_UNIT } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { FLAG_ATTACK_MOVE, SIM_VERSION, SNAPSHOT_STATE_INTERVAL_TICKS } from "../src/constants.ts";
import { EntityType } from "../src/entities.ts";
import { hubCell } from "../src/mapgen.ts";
import { Sim, type SimConfig } from "../src/sim.ts";
import { deserializeSimState, serializeSimState } from "../src/state-snapshot.ts";
import { type HostEnv, SimHost } from "../src/worker.ts";
import type { FromWorker, RecordedTurn, ToWorker } from "../src/worker-protocol.ts";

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
      for (const x of this.timers) {
        if (x.at <= until && (!next || x.at < next.at || (x.at === next.at && x.id < next.id))) next = x;
      }
      if (!next) break;
      const due = next;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
      for (const buffer of this.toRelease.splice(0)) this.host.handle({ type: "release", buffer });
    }
    this.t = Math.max(this.t, until);
  }

  drain(): void {
    for (let guard = 0; guard < 1_000_000 && this.timers.length > 0; guard++) {
      let next = this.timers[0];
      for (const x of this.timers) {
        if (x.at < next.at || (x.at === next.at && x.id < next.id)) next = x;
      }
      this.timers = this.timers.filter((x) => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
      for (const buffer of this.toRelease.splice(0)) this.host.handle({ type: "release", buffer });
    }
  }

  of<T extends FromWorker["type"]>(type: T): Extract<FromWorker, { type: T }>[] {
    return this.messages.filter((m): m is Extract<FromWorker, { type: T }> => m.type === type);
  }
}

function ownedOf(sim: Sim, player: number, type?: number): number[] {
  const e = sim.world.entities;
  const out: number[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (e.alive[id] && e.owner[id] === player && (type === undefined || e.type[id] === type)) out.push(id);
  }
  return out;
}

function unitsOf(sim: Sim, player: number): number[] {
  return [...ownedOf(sim, player, EntityType.Unit), ...ownedOf(sim, player, EntityType.Dozer)];
}

function makeLockstepHost(config: SimConfig, extra: Partial<Extract<ToWorker, { type: "init" }>> = {}) {
  const env = new FakeEnv();
  const host = new SimHost(env);
  env.host = host;
  host.handle({ type: "init", config, mode: "lockstep", localPlayer: 0, inputDelayTicks: 3, ...extra });
  return { env, host, sim: host.sim as Sim };
}

function feedTurns(host: SimHost, env: FakeEnv, turns: readonly RecordedTurn[]): void {
  // Never more than 100 waiting: a larger backlog is catch-up mode, which takes no automatic snapshots.
  for (let i = 0; i < turns.length; i += 100) {
    for (const t of turns.slice(i, i + 100)) host.handle({ type: "turn", tick: t.tick, commands: t.commands });
    env.drain();
  }
}

describe("state-snapshot (FLS1)", () => {
  it("round-trips a busy 2-player match and preserves continuation hashes at every checkpoint", () => {
    const sim = new Sim({ seed: 2026, players: 2, startingSupply: 1500, chargeTerraform: false });
    const c = sim.content;
    const e = sim.world.entities;
    const hub0 = ownedOf(sim, 0, EntityType.Hub)[0];
    const hub1 = ownedOf(sim, 1, EntityType.Hub)[0];
    const [h0x, h0y] = hubCell(sim.world, 0);
    const [h1x, h1y] = hubCell(sim.world, 1);
    const barracksIdx = c.buildingIndex.get("barracks") ?? 0;
    const p0Inf = c.unitForRole(sim.players.faction[0], "starterInfantry");
    const p1Inf = c.unitForRole(sim.players.faction[1], "starterInfantry");
    const midX = (e.posX[hub0] + e.posX[hub1]) >> 1;
    const midY = (e.posY[hub0] + e.posY[hub1]) >> 1;

    // Movement + attack-move toward center for combat, building barracks, terraforming.
    sim.enqueue(1, [
      { kind: CommandKind.Move, player: 0, flags: FLAG_ATTACK_MOVE, units: unitsOf(sim, 0), x: midX, y: midY },
      { kind: CommandKind.Move, player: 1, flags: FLAG_ATTACK_MOVE, units: unitsOf(sim, 1), x: midX, y: midY },
      { kind: CommandKind.Build, player: 0, hub: hub0, socket: 0, buildingType: barracksIdx },
      { kind: CommandKind.Build, player: 1, hub: hub1, socket: 0, buildingType: barracksIdx },
      {
        kind: CommandKind.Terraform,
        player: 0,
        unit: NO_UNIT,
        cx: h0x + 12,
        cy: h0y + 6,
        radius: 2,
        delta: 1,
      },
      {
        kind: CommandKind.Terraform,
        player: 1,
        unit: NO_UNIT,
        cx: h1x - 12,
        cy: h1y - 6,
        radius: 1,
        delta: -1,
      },
    ]);

    // Give both players LP & CE to cast real powers (including Sylva's Wildwood with timed terrain revert).
    sim.players.lp[0] = 10;
    sim.players.lp[1] = 10;
    sim.players.ce[0] = 500 * 65536;
    sim.players.ce[1] = 500 * 65536;

    // Run until barracks complete (300 ticks), then start training and cast powers.
    sim.run(310);

    const p0Barracks = sim.socketAt(hub0, 0);
    const p1Barracks = sim.socketAt(hub1, 0);
    expect(p0Barracks).not.toBe(0xffff);
    expect(p1Barracks).not.toBe(0xffff);

    sim.enqueue(315, [
      { kind: CommandKind.Train, player: 0, building: p0Barracks, unitType: p0Inf, count: 2 },
      { kind: CommandKind.Train, player: 1, building: p1Barracks, unitType: p1Inf, count: 2 },
      // Sylva's Wildwood (slot 3): telegraph 60 ticks, sets forest with 600-tick revert.
      { kind: CommandKind.CastPower, player: 1, slot: 3, cx: h1x - 14, cy: h1y, cx2: h1x - 14, cy2: h1y },
    ]);
    sim.run(85); // now tick 395: Wildwood active with a timed revert pending

    // Cast a telegraphed Terra power right before tick 400 so peCount > 0 at snapshot time.
    sim.enqueue(396, [
      { kind: CommandKind.CastPower, player: 0, slot: 0, cx: h0x + 14, cy: h0y, cx2: h0x + 14, cy2: h0y },
      {
        kind: CommandKind.Terraform,
        player: 0,
        unit: NO_UNIT,
        cx: h0x + 10,
        cy: h0y - 8,
        radius: 1,
        delta: 1,
      },
    ]);
    // Ensure a pending effect is guaranteed even if slot 0 has telegraph 0.
    sim.peTick[sim.peCount] = 430;
    sim.pePlayer[sim.peCount] = 0;
    sim.pePower[sim.peCount] = 0;
    sim.peEffect[sim.peCount] = 0;
    sim.peCoords[sim.peCount * 4] = h0x + 16;
    sim.peCoords[sim.peCount * 4 + 1] = h0y + 4;
    sim.peCoords[sim.peCount * 4 + 2] = h0x + 16;
    sim.peCoords[sim.peCount * 4 + 3] = h0y + 4;
    sim.peCount++;

    sim.run(5);
    expect(sim.tick).toBe(400);
    expect(sim.peCount).toBeGreaterThan(0);
    expect(sim.reverts.length).toBeGreaterThan(0);

    const bytes = serializeSimState(sim);
    const restored = deserializeSimState(bytes);
    expect(restored.tick).toBe(400);
    expect(restored.stateHash()).toBe(sim.stateHash());

    // Step both 400 more ticks with identical commands and check every 50-tick checkpoint.
    const followUp = new Map<number, Command[]>([
      [
        420,
        [
          {
            kind: CommandKind.Terraform,
            player: 0,
            unit: NO_UNIT,
            cx: h0x + 15,
            cy: h0y + 8,
            radius: 1,
            delta: -1,
          },
        ],
      ],
      [500, [{ kind: CommandKind.Move, player: 0, flags: FLAG_ATTACK_MOVE, units: unitsOf(sim, 0), x: midX, y: midY }]],
      [620, [{ kind: CommandKind.Train, player: 0, building: p0Barracks, unitType: p0Inf, count: 1 }]],
    ]);

    for (let t = 400; t < 800; t++) {
      const cmds = followUp.get(t) ?? [];
      sim.step(cmds);
      restored.step(cmds);
      if (sim.tick % 50 === 0) {
        expect(restored.stateHash(), `hash mismatch at tick ${sim.tick}`).toBe(sim.stateHash());
      }
    }
    expect(sim.tick).toBe(800);
    expect(restored.stateHash()).toBe(sim.stateHash());
  });

  it("meets ADR-0014 §2 size and serialization budgets on a 400-entity match", () => {
    const sim = new Sim({ seed: 99, players: 2 });
    const c = sim.content;
    const e = sim.world.entities;
    const midX = sim.world.width * 65536;
    const midY = sim.world.height * 65536;
    let i = 0;
    while (e.count < 400) {
      const p = i % 2;
      const u = Math.max(0, c.unitForRole(sim.players.faction[p], i % 4 === 0 ? "mainTank" : "starterInfantry"));
      const col = i % 20;
      const row = (i / 20) | 0;
      const x = midX + (col - 10) * 3 * 65536;
      const y = midY + (p === 0 ? -40 : 40) * 65536 + (row - 10) * 2 * 65536;
      const id = sim.spawnUnit(u, p, x, y);
      if (id === 0xffff) break;
      sim.players.popUsed[p] += c.uPop[u];
      e.moving[id] = 1;
      e.targetX[id] = midX + (p === 0 ? 20 : -20) * 65536;
      e.targetY[id] = y;
      i++;
    }
    expect(e.count).toBe(400);
    sim.run(10);

    const t0 = performance.now();
    const snap = serializeSimState(sim);
    const elapsedMs = performance.now() - t0;
    const gz = gzipSync(snap);

    console.log(
      `[state-snapshot 400-entity] raw=${snap.byteLength} bytes, gzip=${gz.byteLength} bytes, serialize=${elapsedMs.toFixed(2)} ms`,
    );

    expect(snap.byteLength).toBeLessThan(1_500_000);
    expect(gz.byteLength).toBeLessThan(300_000);
    expect(elapsedMs).toBeLessThan(50);

    const restored = deserializeSimState(snap);
    expect(restored.stateHash()).toBe(sim.stateHash());
  });

  it("integrates with SimHost: automatic 600-tick snapshots (retain max 2) and captureState/restoreState fast-forward", () => {
    const cfg: SimConfig = { seed: 314, players: 2 };
    const { env: envA, host: hostA } = makeLockstepHost(cfg);
    const { env: envB, host: hostB } = makeLockstepHost(cfg);
    const [h0x, h0y] = hubCell((hostA.sim as Sim).world, 0);

    const makeTurns = (from: number, to: number): RecordedTurn[] => {
      const out: RecordedTurn[] = [];
      for (let tick = from; tick < to; tick++) {
        const commands: Command[] =
          tick === 20 || tick === 360 || tick === 480 || tick === 660
            ? [
                {
                  kind: CommandKind.Terraform,
                  player: 0,
                  unit: NO_UNIT,
                  cx: h0x + 12 + (tick % 5),
                  cy: h0y + 6,
                  radius: 1,
                  delta: tick % 2 === 0 ? 1 : -1,
                },
              ]
            : [];
        out.push({ tick, commands });
      }
      return out;
    };

    // Advance both hosts past 350 ticks, capture state from host A.
    const prefix = makeTurns(0, 350);
    feedTurns(hostA, envA, prefix);
    feedTurns(hostB, envB, prefix);
    expect(hostA.sim?.tick).toBe(350);
    expect(hostB.sim?.tick).toBe(350);

    hostA.handle({ type: "captureState" });
    const manual = envA.of("stateSnapshot").find((m) => !m.automatic);
    expect(manual).toBeDefined();
    expect(manual?.tick).toBe(350);
    expect(manual?.hash).toBe(hostA.sim?.stateHash());

    // Keep host A advancing through ticks 350..1800 so automatic snapshots fire at 600, 1200, 1800.
    const middle = makeTurns(350, 650);
    const tail = makeTurns(650, 1800);
    feedTurns(hostA, envA, middle);

    // Restore host B from the tick-350 snapshot and fast-forward turns 350..649.
    if (!manual) throw new Error("expected manual stateSnapshot");
    const snapCopy = manual.snapshot.slice(0);
    hostB.handle({ type: "restoreState", snapshot: snapCopy, fastForwardTurns: middle });
    const restoredMsg = envB.of("restored").at(-1);
    expect(restoredMsg).toBeDefined();
    expect(restoredMsg?.tick).toBe(650);
    expect(restoredMsg?.fastForwardTicks).toBe(300);
    expect(restoredMsg?.hash).toBe(hostA.sim?.stateHash());

    // Continue both lockstep through tick 1800.
    feedTurns(hostA, envA, tail);
    feedTurns(hostB, envB, tail);
    expect(hostA.sim?.tick).toBe(1800);
    expect(hostB.sim?.tick).toBe(1800);
    expect(hostB.sim?.stateHash()).toBe(hostA.sim?.stateHash());

    // Verify automatic 600-tick snapshots emitted and recentSnapshots retains at most 2.
    const autoA = envA.of("stateSnapshot").filter((m) => m.automatic);
    expect(autoA.map((m) => m.tick)).toEqual([
      SNAPSHOT_STATE_INTERVAL_TICKS,
      SNAPSHOT_STATE_INTERVAL_TICKS * 2,
      SNAPSHOT_STATE_INTERVAL_TICKS * 3,
    ]);
    expect(hostA.recentSnapshots).toHaveLength(2);
    expect(hostA.recentSnapshots.map((s) => s.tick)).toEqual([
      SNAPSHOT_STATE_INTERVAL_TICKS * 2,
      SNAPSHOT_STATE_INTERVAL_TICKS * 3,
    ]);
    for (const s of hostA.recentSnapshots) {
      expect(deserializeSimState(s.bytes).stateHash()).toBe(s.hash);
    }
  });

  it("rejects bad magic, truncated buffers, wrong SIM_VERSION, and flipped checksum/body bytes", () => {
    const sim = new Sim({ seed: 12, players: 2 });
    sim.run(10);
    const valid = serializeSimState(sim);

    // Bad magic
    const badMagic = valid.slice();
    badMagic[0] ^= 0xff;
    expect(() => deserializeSimState(badMagic)).toThrow(/magic/i);

    // Truncated buffers
    expect(() => deserializeSimState(new Uint8Array(0))).toThrow(/truncated/i);
    expect(() => deserializeSimState(valid.subarray(0, 10))).toThrow(/truncated/i);
    expect(() => deserializeSimState(valid.subarray(0, valid.length - 5))).toThrow(/truncated/i);

    // Wrong SIM_VERSION (header offset 6, u16 LE)
    const badVer = valid.slice();
    new DataView(badVer.buffer, badVer.byteOffset, badVer.byteLength).setUint16(6, SIM_VERSION + 1, true);
    expect(() => deserializeSimState(badVer)).toThrow(/SIM_VERSION/i);

    // Flipped checksum byte (header offset 8, u32 LE)
    const badChecksum = valid.slice();
    badChecksum[8] ^= 0x01;
    expect(() => deserializeSimState(badChecksum)).toThrow(/hash mismatch/i);

    // Flipped body byte (last byte lies inside the PRNG state section)
    const badBody = valid.slice();
    badBody[badBody.length - 1] ^= 0x01;
    expect(() => deserializeSimState(badBody)).toThrow(/hash mismatch/i);
  });
});
