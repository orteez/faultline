/** Worker host duties for online play: tick-0 hash, exact-tick capture, verified restore, catch-up (ADR-0029). */
import { describe, expect, it } from "vitest";
import { Sim, type SimConfig } from "../src/sim.ts";
import { serializeSimState } from "../src/state-snapshot.ts";
import { type HostEnv, SimHost } from "../src/worker.ts";
import type { FromWorker } from "../src/worker-protocol.ts";

const CONFIG: SimConfig = { seed: 7 };

function lockstepHost() {
  const messages: FromWorker[] = [];
  let pending: (() => void)[] = [];
  const env: HostEnv = {
    now: () => 0,
    wake: (fn) => pending.push(fn),
    cancel: () => {},
    post: (msg) => messages.push(msg),
  };
  const host = new SimHost(env);
  const drain = () => {
    for (let guard = 0; guard < 10_000 && pending.length > 0; guard++) {
      const due = pending;
      pending = [];
      for (const fn of due) fn();
    }
  };
  host.handle({ type: "init", config: CONFIG, mode: "lockstep", localPlayer: 0, inputDelayTicks: 3 });
  drain();
  return {
    host,
    drain,
    turns(from: number, to: number) {
      for (let tick = from; tick < to; tick++) host.handle({ type: "turn", tick, commands: [] });
      drain();
    },
    of<T extends FromWorker["type"]>(type: T) {
      return messages.filter((m): m is Extract<FromWorker, { type: T }> => m.type === type);
    },
  };
}

function reference(ticks: number): Sim {
  const sim = new Sim(CONFIG);
  while (sim.tick < ticks) sim.step([]);
  return sim;
}

const bufferOf = (bytes: Uint8Array) => bytes.slice().buffer as ArrayBuffer;

describe("SimHost online duties", () => {
  it("publishes the tick-0 hash for the relay's setup check", () => {
    const w = lockstepHost();
    expect(w.of("hash")).toEqual([{ type: "hash", tick: 0, hash: reference(0).stateHash() }]);
  });

  it("captures exactly at the requested future tick, and ignores a tick it can no longer produce", () => {
    const w = lockstepHost();
    w.host.handle({ type: "captureCheckpoint", tick: 50 });
    expect(w.of("checkpointSnapshot")).toHaveLength(0);
    w.turns(0, 80);
    const [snap] = w.of("checkpointSnapshot");
    expect(snap?.tick).toBe(50);
    expect(snap?.hash).toBe(reference(50).stateHash());
    w.host.handle({ type: "captureCheckpoint", tick: 60 });
    expect(w.of("checkpointSnapshot")).toHaveLength(1);
  });

  it("refuses a snapshot that does not hash to the announced value and keeps running", () => {
    const w = lockstepHost();
    w.turns(0, 10);
    const at50 = reference(50);
    const bytes = serializeSimState(at50);
    w.host.handle({
      type: "restoreState",
      snapshot: bufferOf(bytes),
      expected: { tick: 50, hash: (at50.stateHash() ^ 1) >>> 0 },
    });
    w.host.handle({ type: "restoreState", snapshot: bufferOf(bytes.slice(0, 40)), expected: { tick: 50, hash: 1 } });
    expect(w.of("restoreRejected")).toHaveLength(2);
    expect(w.of("restored")).toHaveLength(0);
    expect(w.host.sim?.tick).toBe(10);
  });

  it("restores a verified snapshot, replays the turns and reports the last checkpoint once caught up", () => {
    const w = lockstepHost();
    const at50 = reference(50);
    w.host.handle({
      type: "restoreState",
      snapshot: bufferOf(serializeSimState(at50)),
      expected: { tick: 50, hash: at50.stateHash() },
      catchUpTick: 130,
    });
    expect(w.of("caughtUp")).toHaveLength(0);
    w.turns(50, 130);
    expect(w.of("caughtUp")).toEqual([{ type: "caughtUp", tick: 100, hash: reference(100).stateHash() }]);
    expect(w.host.sim?.stateHash()).toBe(reference(130).stateHash());
  });

  it("rebuilds tick 0 for a null snapshot, even when already ahead", () => {
    const w = lockstepHost();
    w.turns(0, 60);
    w.host.handle({ type: "restoreState", snapshot: null, catchUpTick: 70 });
    expect(w.host.sim?.tick).toBe(0);
    w.turns(0, 70);
    expect(w.of("caughtUp")).toEqual([{ type: "caughtUp", tick: 50, hash: reference(50).stateHash() }]);
  });

  it("collects desync diagnostics: section hashes, current state and nothing newer than the desync", () => {
    const w = lockstepHost();
    w.turns(0, 20);
    w.host.handle({ type: "desyncDump", tick: 0 });
    const [dump] = w.of("desyncDump");
    expect(dump).toMatchObject({ desyncTick: 0, tick: 20, hash: reference(20).stateHash(), lastSnapshot: null });
    expect(Object.keys(dump?.sectionHashes ?? {})).toContain("world.heights");
    expect(dump?.state.byteLength).toBeGreaterThan(1000);
  });
});
