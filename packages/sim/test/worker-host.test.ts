/**
 * FL-023 / FL-035: the worker host is turn-driven (local loopback relay or network turns)
 * and its clock survives hidden-tab stalls. Driven by an injected fake clock, so every test
 * is deterministic and runs in milliseconds of real time.
 */

import { CONTENT_VERSION } from "@faultline/content";
import { type Command, CommandKind, MsgType, NO_UNIT, PROTOCOL_VERSION } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { HASH_INTERVAL_TICKS, TICK_MS } from "../src/constants.ts";
import { LoopbackRelay } from "../src/loopback.ts";
import { hubCell } from "../src/mapgen.ts";
import { Sim, type SimConfig } from "../src/sim.ts";
import {
  claimShared,
  initShared,
  publishShared,
  readShared,
  SHARED_SNAPSHOT_BYTES,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  sharedViews,
  writeSnapshot,
} from "../src/snapshot.ts";
import { type HostEnv, MAX_TRANSFER_BUFFERS, SimHost } from "../src/worker.ts";
import type { FromWorker, ToWorker, WorkerMode } from "../src/worker-protocol.ts";

const CONFIG: SimConfig = { seed: 42 };

interface Timer {
  id: number;
  at: number;
  fn: () => void;
}

/** Fake worker environment: manual clock, timers that only fire inside `runUntil`. */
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
    if (msg.type === "snapshot" && msg.buffer) this.toRelease.push(msg.buffer); // main thread hands it back
  }

  /** Fires due timers in order (as a live worker would) until the clock reaches `until`. */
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

  /** A throttled/frozen worker: wall time passes but no timer fires. */
  freeze(ms: number): void {
    this.t += ms;
  }

  of<T extends FromWorker["type"]>(type: T): Extract<FromWorker, { type: T }>[] {
    return this.messages.filter((m): m is Extract<FromWorker, { type: T }> => m.type === type);
  }
}

function makeHost(
  mode: WorkerMode = "local",
  inputDelayTicks = 3,
  extra: Partial<Extract<ToWorker, { type: "init" }>> = {},
) {
  const env = new FakeEnv();
  const host = new SimHost(env);
  env.host = host;
  host.handle({ type: "init", config: CONFIG, mode, localPlayer: 0, inputDelayTicks, ...extra });
  return { env, host, sim: host.sim as Sim };
}

/** Terraform near player 0's hub; `i` varies the cell so every command changes state. */
function dig(sim: Sim, i: number): Command[] {
  const [hx, hy] = hubCell(sim.world, 0);
  return [
    {
      kind: CommandKind.Terraform,
      player: 0,
      unit: NO_UNIT,
      cx: hx + 10 + (i % 9),
      cy: hy - 8 + ((i / 9) | 0),
      radius: 1,
      delta: i % 2 ? 1 : -1,
    },
  ];
}

const msAt = (tick: number) => tick * TICK_MS;

describe("LoopbackRelay (mirror of server/internal/relay Room)", () => {
  it("emits one turn per tick interval, in order, empty turns included", () => {
    const r = new LoopbackRelay();
    r.start(1000);
    expect(r.advance(999)).toEqual([]);
    const a = r.advance(1000);
    expect(a).toEqual([{ type: MsgType.Turn, tick: 0, commands: [] }]);
    const b = r.advance(1000 + 3 * TICK_MS);
    expect(b.map((t) => t.tick)).toEqual([1, 2, 3]);
    expect(r.nextTurn).toBe(4);
  });

  it("schedules into max(targetTick, nextTurn), in arrival order, and stamps the player", () => {
    const r = new LoopbackRelay();
    r.start(0);
    r.advance(4 * TICK_MS); // turns 0..4 sent; nextTurn = 5
    const c = (cx: number): Command => ({
      kind: CommandKind.Terraform,
      player: 7,
      unit: NO_UNIT,
      cx,
      cy: 0,
      radius: 1,
      delta: 1,
    });
    expect(r.submit(1, 8, [c(1)])).toEqual({ ok: true, turn: 8 });
    expect(r.submit(0, 2, [c(2)])).toEqual({ ok: true, turn: 5 }); // late → next turn
    expect(r.submit(0, 8, [c(3)])).toEqual({ ok: true, turn: 8 });
    const turns = r.advance(8 * TICK_MS);
    expect(turns.map((t) => t.tick)).toEqual([5, 6, 7, 8]);
    expect(turns[0].commands).toEqual([{ ...c(2), player: 0 }]);
    expect(turns[3].commands).toEqual([
      { ...c(1), player: 1 },
      { ...c(3), player: 0 },
    ]);
  });

  it("rejects too-far-ahead submits and over-full turns like the relay", () => {
    const r = new LoopbackRelay({ maxFutureTicks: 40, maxCommandsPerTurn: 2 });
    const c: Command = { kind: CommandKind.Stop, player: 0, units: [1] };
    expect(r.submit(0, 3, [c])).toEqual({ ok: false, reason: "not_started" });
    r.start(0);
    expect(r.submit(0, 41, [c])).toEqual({ ok: false, reason: "too_far_ahead" });
    expect(r.submit(0, 3, [c, c])).toEqual({ ok: true, turn: 3 });
    expect(r.submit(0, 3, [c])).toEqual({ ok: false, reason: "turn_full" });
    expect(r.submit(1, 3, [c])).toEqual({ ok: true, turn: 3 });
  });

  it("caps the backlog after a very long stall and drops the excess wall time", () => {
    const r = new LoopbackRelay({ maxBacklogTicks: 100 });
    r.start(0);
    const turns = r.advance(10_000 * TICK_MS);
    expect(turns.length).toBe(100);
    expect(turns[99].tick).toBe(99);
    expect(r.droppedTurns).toBe(10_001 - 100);
    expect(r.advance(10_000 * TICK_MS)).toEqual([]);
    expect(r.advance(10_001 * TICK_MS).map((t) => t.tick)).toEqual([100]);
  });

  it("pause/resume does not turn paused time into turns", () => {
    const r = new LoopbackRelay();
    r.start(0);
    r.advance(0);
    r.pause();
    expect(r.advance(60_000)).toEqual([]);
    r.resume(60_000);
    expect(r.advance(60_000).map((t) => t.tick)).toEqual([1]);
  });
});

describe("SimHost local mode (FL-023: single-player through the Turn stream)", () => {
  it("loopback turns produce the same hashes as direct stepping", () => {
    const { env, host, sim } = makeHost();
    const direct = new Sim(CONFIG);
    for (let i = 0; i < 24; i++) {
      env.runUntil(msAt(5 + i * 9) + 7); // mid-tick, like real input
      const cmds = dig(sim, i);
      direct.enqueue(sim.tick + 3, cmds);
      host.handle({ type: "commands", commands: cmds });
    }
    env.runUntil(msAt(260));
    expect(sim.tick).toBe(261);
    const hashes = env.of("hash");
    expect(hashes.map((h) => h.tick)).toEqual([50, 100, 150, 200, 250]);
    let next = 0;
    while (direct.tick < sim.tick) {
      direct.step();
      if (direct.tick === hashes[next]?.tick) expect(hashes[next++].hash).toBe(direct.stateHash());
    }
    expect(next).toBe(hashes.length);
    expect(sim.stateHash()).toBe(direct.stateHash());
    const okEdits = env.of("events").flatMap((m) => m.events.filter((e) => e.type === "terraform" && e.ok));
    expect(okEdits.length).toBeGreaterThan(5);
  });

  it("never steps without a turn: no Sim.enqueue shortcut is used", () => {
    const { env, host, sim } = makeHost();
    env.runUntil(msAt(10));
    host.handle({ type: "commands", commands: dig(sim, 0) });
    // The Sim's own queue stays empty: the commands live in the loopback relay until their turn.
    expect((sim as unknown as { queue: Map<number, unknown> }).queue.size).toBe(0);
    expect(host.relay?.nextTurn).toBe(11);
  });

  it.each([3, 6])("respects the configured input delay (%i ticks)", (delay) => {
    const { env, host, sim } = makeHost("local", delay);
    env.runUntil(msAt(20) + 10);
    const submittedAt = sim.tick;
    host.handle({ type: "commands", commands: dig(sim, 1) });
    env.runUntil(msAt(40));
    const ev = env.of("events").filter((m) => m.events.some((e) => e.type === "terraform"));
    expect(ev.length).toBe(1);
    // `events.tick` is the tick after the step, so the command ran in tick submittedAt + delay.
    expect(ev[0].tick - 1).toBe(submittedAt + delay);
  });

  it("an inputDelay message changes the delay for later submits", () => {
    const { env, host, sim } = makeHost();
    host.handle({ type: "inputDelay", ticks: 5 });
    expect(host.inputDelayTicks).toBe(5);
    env.runUntil(msAt(10));
    const at = sim.tick;
    host.handle({ type: "commands", commands: dig(sim, 2) });
    env.runUntil(msAt(30));
    const ev = env.of("events").find((m) => m.events.some((e) => e.type === "terraform"));
    expect(ev?.tick).toBe(at + 5 + 1);
  });

  it("reports loopback rejections instead of silently dropping input", () => {
    const { env, host, sim } = makeHost();
    env.runUntil(msAt(2));
    const many = Array.from({ length: 17 }, (_, i) => dig(sim, i)[0]);
    host.handle({ type: "commands", commands: many });
    expect(env.of("rejected")).toEqual([{ type: "rejected", reason: "turn_full", commands: 17 }]);
  });

  it("pausing stops the loopback clock: no catch-up burst on resume", () => {
    const { env, host, sim } = makeHost();
    env.runUntil(msAt(10));
    host.handle({ type: "setRunning", running: false });
    env.runUntil(msAt(10) + 10_000);
    expect(sim.tick).toBe(11);
    host.handle({ type: "setRunning", running: true });
    env.runUntil(msAt(10) + 10_000 + msAt(5));
    expect(sim.tick).toBe(17);
  });
});

describe("SimHost worker clock (FL-035: background tab)", () => {
  /** The same inputs in two hosts; B's worker is frozen for 30 s while hidden. */
  function scenario(hiddenGap: boolean) {
    const h = makeHost();
    const { env, host, sim } = h;
    for (let i = 0; i < 8; i++) {
      env.runUntil(msAt(3 + i * 11) + 5);
      host.handle({ type: "commands", commands: dig(sim, i) });
    }
    const hideAt = msAt(100) + 20;
    env.runUntil(hideAt);
    if (hiddenGap) {
      host.handle({ type: "visibility", hidden: true });
      env.freeze(30_000); // tab hidden, worker timers throttled to nothing
      env.messages.length = 0;
      env.runUntil(env.t); // the first wake after the stall: catch-up runs back to back
      host.handle({ type: "visibility", hidden: false });
    } else {
      env.runUntil(hideAt + 30_000);
    }
    const resumedAt = env.t;
    // More input after the tab comes back.
    for (let i = 8; i < 12; i++) {
      env.runUntil(resumedAt + msAt((i - 8) * 7) + 3);
      host.handle({ type: "commands", commands: dig(sim, i) });
    }
    env.runUntil(resumedAt + msAt(60));
    return h;
  }

  it("hidden 30 s → resumes, catches up, and matches an uninterrupted run hash-for-hash", () => {
    const a = scenario(false);
    const b = scenario(true);
    expect(b.sim.tick).toBe(a.sim.tick);
    expect(b.sim.tick).toBeGreaterThan(100 + 600 + 50);
    expect(b.sim.stateHash()).toBe(a.sim.stateHash());
    // Every checkpoint during the gap was still produced, with the same hashes.
    const ha = new Map(a.env.of("hash").map((m) => [m.tick, m.hash]));
    const hb = b.env.of("hash");
    expect(hb.length).toBeGreaterThanOrEqual(600 / HASH_INTERVAL_TICKS);
    for (const m of hb) expect(m.hash).toBe(ha.get(m.tick));
  });

  it("catches up in bounded slices: ≤ 8 ticks and one snapshot per wake, reporting the backlog", () => {
    const { env, host, sim } = makeHost();
    env.runUntil(msAt(10));
    const before = sim.tick;
    host.handle({ type: "visibility", hidden: true });
    env.freeze(30_000);
    env.messages.length = 0;
    env.runUntil(env.t);
    const snaps = env.of("snapshot");
    const ticks = snaps.map((s) => s.tick);
    for (let i = 1; i < ticks.length; i++) expect(ticks[i] - ticks[i - 1]).toBeLessThanOrEqual(8);
    expect(snaps[0].behind).toBeGreaterThan(500);
    expect(snaps[snaps.length - 1].behind).toBe(0);
    expect(sim.tick - before).toBe(600);
    expect(snaps.length).toBe(Math.ceil(600 / 8));
  });

  it("emits an away heartbeat from the worker clock while hidden, and a 'back' beat on return", () => {
    const { env, host } = makeHost();
    env.runUntil(500);
    host.handle({ type: "visibility", hidden: true });
    expect(host.relay?.presenceOf(0)).toEqual({ lastSeen: 500, away: true });
    env.runUntil(3_600);
    const beats = env.of("heartbeat");
    expect(beats.map((b) => b.away)).toEqual([true, true, true, true]); // at 0.5, 1.5, 2.5, 3.5 s
    expect(beats.every((b) => b.behind === 0)).toBe(true);
    expect(beats[3].tick).toBeGreaterThan(beats[0].tick);
    host.handle({ type: "visibility", hidden: false });
    env.runUntil(6_000);
    const after = env.of("heartbeat");
    expect(after.length).toBe(5);
    expect(after[4].away).toBe(false);
    expect(host.relay?.presenceOf(0).away).toBe(false);
  });

  it("keeps beating while hidden even when paused", () => {
    const { env, host } = makeHost();
    env.runUntil(100);
    host.handle({ type: "setRunning", running: false });
    host.handle({ type: "visibility", hidden: true });
    env.runUntil(2_200);
    expect(env.of("heartbeat").length).toBe(3);
  });
});

describe("SimHost lockstep mode", () => {
  it("advances only on relay turns, ignores local commands, and matches direct stepping", () => {
    const { env, host, sim } = makeHost("lockstep");
    const direct = new Sim(CONFIG);
    host.handle({ type: "commands", commands: dig(sim, 0) }); // ignored: network layer sends SUBMIT
    env.runUntil(1_000);
    expect(sim.tick).toBe(0); // no turn yet: stall
    const relay = new LoopbackRelay();
    relay.start(0);
    relay.submit(1, 5, dig(sim, 3));
    relay.submit(0, 9, dig(sim, 4));
    const turns = relay.advance(msAt(119));
    for (const t of turns) {
      host.handle({ type: "turn", tick: t.tick, commands: t.commands });
      direct.step(t.commands);
    }
    host.handle({ type: "turn", tick: 125, commands: [] }); // gap at 120..124: must not skip ahead
    env.runUntil(1_000);
    expect(sim.tick).toBe(120);
    expect(sim.stateHash()).toBe(direct.stateHash());
    expect(env.of("hash").map((h) => h.tick)).toEqual([0, 50, 100]); // 0 is the setup check (ADR-0026)
  });
});

describe("FL-024 render bridge (triple-buffered SAB & transfer pool)", () => {
  it("triple-buffered SAB keeps disjoint writer/middle/reader slots and survives slow readers", () => {
    const sab = new SharedArrayBuffer(SHARED_SNAPSHOT_BYTES);
    initShared(sab);
    const { ctrl } = sharedViews(sab);
    const into = new Int32Array(SNAPSHOT_INTS);

    // Nothing published yet.
    expect(claimShared(sab)).toBeNull();
    expect(readShared(sab, into)).toBe(-1);
    expect(new Set([ctrl[0] & 3, ctrl[2], ctrl[3]]).size).toBe(3);

    const sim = new Sim(CONFIG);
    // Publish 5 ticks while reader is paused (slow reader overwrites only MIDDLE).
    for (let i = 0; i < 5; i++) {
      sim.step();
      publishShared(sim, sab, sim.stateHash());
      expect(new Set([ctrl[0] & 3, ctrl[2], ctrl[3]]).size).toBe(3);
    }

    const expected = new Int32Array(SNAPSHOT_INTS);
    const expectedWords = writeSnapshot(sim, expected, sim.stateHash());

    const claimed = claimShared(sab);
    expect(claimed).not.toBeNull();
    expect(claimed?.seq).toBe(5);
    expect(Array.from(claimed?.view.subarray(0, expectedWords) ?? [])).toEqual(
      Array.from(expected.subarray(0, expectedWords)),
    );
    expect(new Set([ctrl[0] & 3, ctrl[2], ctrl[3]]).size).toBe(3);

    // No new publish: claimShared returns null, readShared returns the last claimed snapshot.
    expect(claimShared(sab)).toBeNull();
    expect(readShared(sab, into)).toBe(5);
    expect(Array.from(into.subarray(0, expectedWords))).toEqual(Array.from(expected.subarray(0, expectedWords)));
  });

  it("transfer pool grows up to MAX_TRANSFER_BUFFERS=4 when buffers are held and resumes cleanly on release", () => {
    const held: ArrayBuffer[] = [];
    const env = new FakeEnv();
    const origPost = env.post.bind(env);
    env.post = (msg: FromWorker) => {
      if (msg.type === "snapshot" && msg.buffer) held.push(msg.buffer);
      else origPost(msg);
    };
    const host = new SimHost(env);
    env.host = host;
    host.handle({ type: "init", config: CONFIG, mode: "local", localPlayer: 0, inputDelayTicks: 3 });

    // Pump 6 ticks without releasing any buffer: pool caps at MAX_TRANSFER_BUFFERS.
    for (let t = 0; t < 6; t++) env.runUntil(msAt(t));
    expect(MAX_TRANSFER_BUFFERS).toBe(4);
    expect(held.length).toBe(MAX_TRANSFER_BUFFERS);

    // Releasing buffers restores delivery with zero drops.
    const toReturn = held.splice(0, 2);
    for (const buffer of toReturn) host.handle({ type: "release", buffer });
    env.runUntil(msAt(6));
    env.runUntil(msAt(7));
    expect(held.length).toBe(4);
  });

  it("bridge conformance: SAB and transfer modes emit byte-identical snapshot sequences and hashes", () => {
    const run = (useSab: boolean) => {
      const sab = useSab ? new SharedArrayBuffer(SHARED_SNAPSHOT_BYTES) : undefined;
      const snaps: { tick: number; words: number[] }[] = [];
      const env = new FakeEnv();
      const origPost = env.post.bind(env);
      env.post = (msg: FromWorker) => {
        if (msg.type === "snapshot") {
          if (msg.buffer) {
            const view = new Int32Array(msg.buffer);
            const len = SNAPSHOT_HEADER + view[1] * SNAPSHOT_STRIDE;
            snaps.push({ tick: msg.tick, words: Array.from(view.subarray(0, len)) });
            env.host.handle({ type: "release", buffer: msg.buffer });
          } else if (sab) {
            const into = new Int32Array(SNAPSHOT_INTS);
            expect(readShared(sab, into)).toBeGreaterThan(0);
            const len = SNAPSHOT_HEADER + into[1] * SNAPSHOT_STRIDE;
            snaps.push({ tick: msg.tick, words: Array.from(into.subarray(0, len)) });
          }
          return;
        }
        origPost(msg);
      };
      const host = new SimHost(env);
      env.host = host;
      host.handle({ type: "init", config: CONFIG, mode: "local", localPlayer: 0, inputDelayTicks: 3, sab });
      const sim = host.sim as Sim;
      for (let i = 0; i < 6; i++) {
        env.runUntil(msAt(5 + i * 15));
        host.handle({ type: "commands", commands: dig(sim, i) });
      }
      env.runUntil(msAt(110));
      return { snaps, hashes: env.of("hash") };
    };

    const sabRun = run(true);
    const xferRun = run(false);
    expect(sabRun.hashes.map((h) => h.tick)).toEqual([50, 100]);
    expect(sabRun.hashes).toEqual(xferRun.hashes);
    expect(sabRun.snaps.length).toBeGreaterThan(50);
    expect(sabRun.snaps).toEqual(xferRun.snaps);
  });

  it("emits matchState snapshots and invokes injected botFactory through the loopback relay", () => {
    const botCalls: number[] = [];
    const env = new FakeEnv();
    const host = new SimHost(env, (slot, botName, _seed) => {
      expect(botName).toBe("test-bot");
      return (sim) => {
        botCalls.push(sim.tick);
        return sim.tick === 11 ? [{ kind: CommandKind.Stop, player: slot, units: [] }] : [];
      };
    });
    env.host = host;
    host.handle({
      type: "init",
      config: CONFIG,
      mode: "local",
      localPlayer: 0,
      inputDelayTicks: 3,
      aiPlayers: [{ slot: 1, bot: "test-bot", intervalTicks: 10 }],
    });

    const initialState = env.of("matchState");
    expect(initialState.length).toBe(1);
    expect(initialState[0].players.length).toBe(2);
    expect(initialState[0].hubs.length).toBe(2);

    env.runUntil(msAt(25));
    expect(botCalls).toEqual([1, 11, 21]);
    expect(env.of("matchState").length).toBeGreaterThanOrEqual(4);
  });
});

describe("SimHost hosted bots in lockstep (ADR-0032)", () => {
  function hostedRun() {
    let drivers = 0;
    const env = new FakeEnv();
    const host = new SimHost(env, (slot) => {
      drivers++;
      return () => Array.from({ length: 17 }, () => ({ kind: CommandKind.Stop, player: 9 - slot, units: [1] }));
    });
    env.host = host;
    host.handle({ type: "init", config: CONFIG, mode: "lockstep", localPlayer: 0, inputDelayTicks: 3 });
    let next = 0;
    const turns = (n: number) => {
      for (const end = next + n; next < end; next++) host.handle({ type: "turn", tick: next, commands: [] });
      env.runUntil(env.t + msAt(n + 2));
    };
    return { env, host, turns, drivers: () => drivers };
  }

  it("posts a hosted bot's commands as its slot, split to the per-turn cap, until told to stop", () => {
    const { env, host, turns } = hostedRun();
    turns(5);
    expect(env.of("botCommands")).toEqual([]);
    host.handle({ type: "botHost", slot: 1, bot: "hard" });
    for (let i = 0; i < 6; i++) turns(1);
    const posted = env.of("botCommands");
    expect(posted.map((m) => [m.slot, m.targetTick, m.commands.length])).toEqual([
      [1, 14, 16],
      [1, 15, 1],
    ]);
    expect(posted.flatMap((m) => m.commands).every((c) => c.player === 1)).toBe(true);
    host.handle({ type: "botHostEnd", slot: null });
    for (let i = 0; i < 20; i++) turns(1);
    expect(env.of("botCommands").length).toBe(2);
  });

  it("sits out a backlog and starts a fresh bot after a restore", () => {
    const { env, host, turns, drivers } = hostedRun();
    host.handle({ type: "botHost", slot: 1, bot: "hard" });
    turns(32);
    // Only the thinks within a few turns of the newest one are sent.
    expect(env.of("botCommands").map((m) => m.targetTick)).toEqual([34, 35]);
    expect(drivers()).toBe(1);
    host.handle({ type: "restoreState", snapshot: null });
    expect(drivers()).toBe(2);
  });
});

describe("SimHost local replay recording & playback (ADR-0014)", () => {
  it("exportReplay captures exact stepped turns and checkpoints (tick 0, multiples of 50, final tick)", () => {
    const { env, host, sim } = makeHost("local", 3);
    const expectedTurns: { tick: number; commands: Command[] }[] = [];

    for (let i = 0; i < 5; i++) {
      const targetMs = msAt(4 + i * 18);
      env.runUntil(targetMs);
      const cmds = dig(sim, i);
      const expectedTick = sim.tick + 3;
      expectedTurns.push({ tick: expectedTick, commands: cmds.map((c) => ({ ...c, player: 0 })) });
      host.handle({ type: "commands", commands: cmds });
    }

    // Stop at tick 123 (not a multiple of HASH_INTERVAL_TICKS=50) to verify final checkpoint append.
    env.runUntil(msAt(122));
    expect(sim.tick).toBe(123);
    const expectedFinalHash = sim.stateHash();

    host.handle({ type: "exportReplay" });
    const exports = env.of("replayData");
    expect(exports.length).toBe(1);
    const exported = exports[0];

    expect(exported.seed).toBe(CONFIG.seed);
    expect(exported.ticks).toBe(123);
    expect(exported.simVersion).toBe(sim.version);
    expect(exported.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(exported.contentVersion).toBe(CONTENT_VERSION);
    expect(exported.config).toEqual({
      width: sim.config.width,
      height: sim.config.height,
      players: sim.config.players,
      startingSupply: sim.config.startingSupply,
      chargeTerraform: sim.config.chargeTerraform,
      disasters: "off",
    });
    expect(exported.commands).toEqual(expectedTurns);
    expect(exported.checkpoints.map((c) => c.tick)).toEqual([0, 50, 100, 123]);
    expect(exported.checkpoints[exported.checkpoints.length - 1].hash).toBe(expectedFinalHash);

    const emittedHashes = new Map(env.of("hash").map((h) => [h.tick, h.hash]));
    expect(exported.checkpoints[1].hash).toBe(emittedHashes.get(50));
    expect(exported.checkpoints[2].hash).toBe(emittedHashes.get(100));
  });

  it("exportReplay does not duplicate the final checkpoint when stopped on a hash interval boundary", () => {
    const { env, host, sim } = makeHost("local", 3);
    env.runUntil(msAt(99));
    expect(sim.tick).toBe(100);
    host.handle({ type: "exportReplay" });
    const [exported] = env.of("replayData");
    expect(exported.checkpoints.map((c) => c.tick)).toEqual([0, 50, 100]);
  });

  it("replays exported turns at 4x speed without AI interference and matches all checkpoint hashes", () => {
    const { env, host, sim } = makeHost("local", 3);
    for (let i = 0; i < 6; i++) {
      env.runUntil(msAt(3 + i * 15));
      host.handle({ type: "commands", commands: dig(sim, i) });
    }
    env.runUntil(msAt(122));
    expect(sim.tick).toBe(123);
    host.handle({ type: "exportReplay" });
    const [exported] = env.of("replayData");
    const recordedFinalHash = sim.stateHash();

    let botInvocations = 0;
    const replayEnv = new FakeEnv();
    const replayHost = new SimHost(replayEnv, () => {
      botInvocations++;
      return () => {
        botInvocations++;
        return [];
      };
    });
    replayEnv.host = replayHost;
    replayHost.handle({
      type: "init",
      config: CONFIG,
      mode: "local",
      localPlayer: 0,
      inputDelayTicks: 3,
      aiPlayers: [{ slot: 1, bot: "rush", intervalTicks: 1 }],
      replayTurns: exported.commands,
    });
    replayHost.handle({ type: "setSpeed", multiplier: 4 });
    const replaySim = replayHost.sim as Sim;

    // Stray local input during replay must be ignored.
    replayEnv.runUntil(msAt(10) / 4);
    replayHost.handle({ type: "commands", commands: dig(replaySim, 99) });

    // Running for 1/4 of wall-clock time completes the same 123 ticks.
    replayEnv.runUntil(msAt(122) / 4);
    expect(replaySim.tick).toBe(123);
    expect(botInvocations).toBe(0);
    expect(replaySim.stateHash()).toBe(recordedFinalHash);

    replayHost.handle({ type: "exportReplay" });
    const [replayedExport] = replayEnv.of("replayData");
    expect(replayedExport.commands).toEqual(exported.commands);
    expect(replayedExport.checkpoints).toEqual(exported.checkpoints);
  });
});

describe("SimHost fog messages (ADR-0033)", () => {
  const fogConfig: SimConfig = { seed: 42, fog: true };

  it("posts the local team's bits when they change, and only then", () => {
    const { env, sim } = makeHost("local", 3, { config: fogConfig });
    const [first] = env.of("fog");
    expect(first?.allies).toBe(0b01);
    expect(first?.visible).toEqual(sim.vis.visible.slice(0, sim.vis.words));
    env.runUntil(msAt(200));
    // Nothing moved, so nothing new to see.
    expect(env.of("fog")).toHaveLength(1);
  });

  it("posts nothing with fog off, or to spectators and replays", () => {
    expect(makeHost().env.of("fog")).toHaveLength(0);
    expect(makeHost("local", 3, { config: fogConfig, viewAll: true }).env.of("fog")).toHaveLength(0);
  });
});
