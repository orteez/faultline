/**
 * Catch-up mode (ADR-0034 §6): a lockstep client far behind runs long time slices with a timer-less yield between
 * them, and says nothing about the past except hashes, `caughtUp` and the result.
 */
import { type Command, CommandKind, NO_UNIT } from "@faultline/protocol";
import { describe, expect, it } from "vitest";
import { CHUNK, CHUNK_CELLS } from "../src/constants.ts";
import { hubCell } from "../src/mapgen.ts";
import { Sim, type SimConfig } from "../src/sim.ts";
import { serializeSimState } from "../src/state-snapshot.ts";
import { type HostEnv, MAX_TRANSFER_BUFFERS, SimHost } from "../src/worker.ts";
import type { FromWorker, ToWorker, WorkerMode } from "../src/worker-protocol.ts";

const CONFIG: SimConfig = { seed: 7, fog: true };
const SLICE_MS = 50;

/**
 * Every `now()` call costs a millisecond, so ticks take time and slices really end. Deferred callbacks and timers
 * only run inside `step`, so a test can act between two of them, which is where a worker handles messages.
 */
class FakeEnv implements HostEnv {
  t = 0;
  readonly messages: FromWorker[] = [];
  deferred: (() => void)[] = [];
  timers: { id: number; at: number; fn: () => void }[] = [];
  holdBuffers = false;
  readonly held: ArrayBuffer[] = [];
  host!: SimHost;
  private seq = 0;

  now(): number {
    return this.t++;
  }
  wake(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  cancel(handle: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== handle);
  }
  defer(fn: () => void): void {
    this.deferred.push(fn);
  }
  post(msg: FromWorker): void {
    // The real transfer detaches the buffer; copy what was sent before it is reused.
    if (msg.type === "snapshot" && msg.buffer) {
      this.messages.push({ ...msg, buffer: msg.buffer.slice(0) });
      this.held.push(msg.buffer);
    } else this.messages.push(msg);
  }

  /** Runs the next deferred callback, else the earliest timer. */
  step(): boolean {
    const next = this.deferred.shift();
    if (next) next();
    else {
      const timer = [...this.timers].sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!timer) return false;
      this.cancel(timer.id);
      this.t = Math.max(this.t, timer.at);
      timer.fn();
    }
    if (!this.holdBuffers) this.release();
    return true;
  }
  release(): void {
    for (const buffer of this.held.splice(0)) this.host.handle({ type: "release", buffer });
  }
  drain(): void {
    for (let guard = 0; this.step(); guard++) if (guard > 100_000) throw new Error("host never went idle");
  }
  of<T extends FromWorker["type"]>(type: T): Extract<FromWorker, { type: T }>[] {
    return this.messages.filter((m): m is Extract<FromWorker, { type: T }> => m.type === type);
  }
}

function start(
  config: SimConfig = CONFIG,
  mode: WorkerMode = "lockstep",
  extra: Partial<Extract<ToWorker, { type: "init" }>> = {},
) {
  const env = new FakeEnv();
  let thinks = 0;
  const host = new SimHost(env, () => () => {
    thinks++;
    return [{ kind: CommandKind.Stop, player: 1, units: [1] }];
  });
  env.host = host;
  const init = () => host.handle({ type: "init", config, mode, localPlayer: 0, inputDelayTicks: 3, ...extra });
  init();
  // A loopback clock never goes idle.
  if (mode === "lockstep" || extra.replayTurns) env.drain();
  env.messages.length = 0;
  const turn = (tick: number) => host.handle({ type: "turn", tick, commands: commandsAt(config, tick) });
  return {
    env,
    host,
    init,
    turn,
    thinks: () => thinks,
    /** Delivers turns without running anything: the backlog a resume or resync leaves. */
    flood(from: number, to: number) {
      for (let tick = from; tick < to; tick++) turn(tick);
    },
    /** Normal live play: each turn is simulated before the next arrives. */
    live(from: number, to: number) {
      for (let tick = from; tick < to; tick++) {
        turn(tick);
        env.drain();
      }
    },
  };
}

/** A terraform edit every few ticks, so there are events, terrain changes and state to disagree about. */
function commandsAt(config: SimConfig, tick: number): Command[] {
  if (tick % 7 !== 0) return [];
  const [hx, hy] = hubCell(new Sim(config).world, 0);
  const i = tick / 7;
  return [
    {
      kind: CommandKind.Terraform,
      player: 0,
      unit: NO_UNIT,
      cx: hx + 6 + (i % 9),
      cy: hy - 4 + (i % 5),
      radius: 1,
      delta: i % 2 === 0 ? 1 : -1,
    },
  ];
}

/** What the main thread ends up holding, built from the worker's messages the way `SimClient` builds it. */
function mainThreadView(env: FakeEnv, config: SimConfig = CONFIG) {
  const sim = new Sim(config);
  const { width, chunksX } = sim.world;
  const layers = {
    heights: sim.world.heights.slice(),
    terrain: sim.world.terrain.slice(),
    flags: sim.world.flags.slice(),
  };
  for (const msg of env.of("terrain")) {
    msg.chunks.forEach((ch, i) => {
      const x0 = (ch % chunksX) * CHUNK;
      const y0 = Math.floor(ch / chunksX) * CHUNK;
      for (const key of ["heights", "terrain", "flags"] as const) {
        for (let y = 0; y < CHUNK; y++) {
          const src = i * CHUNK_CELLS + y * CHUNK;
          layers[key].set(msg[key].subarray(src, src + CHUNK), (y0 + y) * width + x0);
        }
      }
    });
  }
  const { catchingUp: _, ...matchState } = env.of("matchState").at(-1) ?? ({} as never);
  const fog = env.of("fog").at(-1);
  const frame = env.of("snapshot").at(-1);
  return {
    ...layers,
    matchState,
    fog: { visible: fog?.visible, explored: fog?.explored },
    tick: frame?.tick,
    frame: new Int32Array(frame?.buffer ?? new ArrayBuffer(0)),
  };
}

const stateBytes = (host: SimHost) => serializeSimState(host.sim as Sim);

describe("SimHost catch-up mode (ADR-0034 §6)", () => {
  it("runs slices of about 50 ms and yields between them without a timer", () => {
    const w = start();
    w.flood(0, 400);
    w.env.step(); // the wake the first turn armed
    let slices = 1;
    while ((w.host.sim as Sim).tick < 400) {
      expect([w.env.deferred.length, w.env.timers.length]).toEqual([1, 0]);
      const from = { t: w.env.t, tick: (w.host.sim as Sim).tick };
      w.env.step();
      slices++;
      expect(w.env.t - from.t).toBeLessThan(SLICE_MS + 40);
      if ((w.host.sim as Sim).tick < 400) {
        expect(w.env.t - from.t).toBeGreaterThanOrEqual(SLICE_MS);
        expect((w.host.sim as Sim).tick - from.tick).toBeGreaterThan(8);
      }
    }
    expect(slices).toBeGreaterThan(3);
    expect(w.env.deferred.length + w.env.timers.length).toBe(0);
  });

  it("handles messages that arrive between slices without starting a second loop", () => {
    const w = start();
    w.flood(0, 400);
    w.env.step();
    const at = (w.host.sim as Sim).tick;
    expect(at).toBeLessThan(400);
    w.turn(400);
    w.host.handle({ type: "visibility", hidden: false });
    w.host.handle({ type: "captureState" });
    expect(w.env.of("stateSnapshot").map((m) => m.tick)).toEqual([at]);
    expect([w.env.deferred.length, w.env.timers.length]).toEqual([1, 0]);
    w.env.drain();
    expect(w.host.sim?.tick).toBe(401);
  });

  it("publishes at most one frame per slice", () => {
    const w = start();
    w.flood(0, 400);
    for (;;) {
      const from = w.env.messages.length;
      if (!w.env.step()) break;
      const posted = w.env.messages.slice(from).map((m) => m.type);
      for (const type of ["snapshot", "terrain", "fog", "matchState"]) {
        expect(posted.filter((t) => t === type).length).toBeLessThanOrEqual(1);
      }
    }
    expect(w.env.of("snapshot").at(-1)?.tick).toBe(400);
  });

  it("posts no events, automatic snapshots or bot commands, then resumes all three", () => {
    const w = start();
    w.host.handle({ type: "botHost", slot: 1, bot: "hard" });
    // Slot 1 thinks on tick 701, inside the last few ticks, where the backlog rule alone would let it.
    w.flood(0, 702);
    w.env.drain();
    expect(w.host.sim?.tick).toBe(702);
    expect(w.env.of("events")).toEqual([]);
    expect(w.env.of("stateSnapshot")).toEqual([]);
    expect(w.host.recentSnapshots).toEqual([]);
    expect(w.env.of("botCommands")).toEqual([]);
    expect(w.thinks()).toBe(0);
    w.live(702, 1201);
    expect(w.env.of("events").length).toBeGreaterThan(0);
    expect(w.env.of("stateSnapshot").map((m) => m.tick)).toEqual([1200]);
    expect(w.thinks()).toBeGreaterThan(0);
    expect(w.env.of("botCommands").length).toBeGreaterThan(0);
  });

  it("starts only past 100 waiting turns and ends only when none are left", () => {
    const at = start();
    at.flood(0, 100);
    at.env.drain();
    expect(at.env.of("events").length).toBeGreaterThan(0);

    const over = start();
    over.flood(0, 101);
    over.env.drain();
    expect(over.host.sim?.tick).toBe(101);
    expect(over.env.of("events")).toEqual([]);
    // Level again, so the next turn is live.
    over.live(101, 106);
    expect(over.env.of("events").map((m) => m.tick)).toEqual([106]);
  });

  it("does not count turns behind a gap", () => {
    const w = start();
    w.flood(0, 60);
    w.flood(61, 400);
    w.env.drain();
    expect(w.host.sim?.tick).toBe(60);
    expect(w.env.of("events").length).toBeGreaterThan(0);
    w.env.messages.length = 0;
    w.turn(60);
    w.env.drain();
    expect(w.host.sim?.tick).toBe(400);
    expect(w.env.of("events")).toEqual([]);
  });

  it("covers a resume from the first turn on, however slowly the turns arrive", () => {
    const w = start();
    w.host.handle({ type: "restoreState", snapshot: null, catchUpTick: 300 });
    w.env.drain();
    w.env.messages.length = 0;
    w.live(0, 200);
    expect(w.env.of("events")).toEqual([]);
    expect(w.env.of("matchState").every((m) => m.catchingUp)).toBe(true);
    // Within 100 ticks of the announced turn it is ordinary play again.
    w.live(200, 260);
    expect(w.env.of("events").length).toBeGreaterThan(0);
    expect(w.env.of("matchState").at(-1)?.catchingUp).toBeUndefined();
  });

  it("reaches the hashes of live play at every checkpoint and the same final state", () => {
    const live = start();
    live.live(0, 650);
    const late = start();
    late.flood(0, 650);
    late.env.drain();
    expect(late.env.of("hash")).toEqual(live.env.of("hash"));
    expect(late.env.of("hash").map((m) => m.tick)).toContain(600);
    expect(stateBytes(late.host)).toEqual(stateBytes(live.host));
  });

  it("leaves the main thread with the same terrain, match state, fog and frame", () => {
    const live = start();
    live.live(0, 650);
    const late = start();
    late.flood(0, 650);
    late.env.drain();
    // A frame on a tick the 4-tick match state cadence skips, which is the harder case.
    expect(650 % 4).not.toBe(0);
    const expected = mainThreadView(live.env);
    live.turn(650);
    live.turn(651);
    live.env.drain();
    late.turn(650);
    late.turn(651);
    late.env.drain();
    expect(expected.heights).not.toEqual(new Sim(CONFIG).world.heights);
    expect(mainThreadView(late.env)).toEqual(mainThreadView(live.env));
  });

  it("is already current on leaving, even when no further tick comes", () => {
    const late = start();
    late.flood(0, 650);
    late.env.drain();
    const view = mainThreadView(late.env);
    const sim = late.host.sim as Sim;
    expect(view.tick).toBe(650);
    expect(view.matchState.tick).toBe(650);
    expect(view.heights).toEqual(sim.world.heights);
    expect(view.flags).toEqual(sim.world.flags);
    expect(view.fog.explored).toEqual(sim.vis.explored.slice(0, sim.vis.words));
  });

  it("sends the last frame again when it had no buffer to go in", () => {
    const w = start();
    w.env.holdBuffers = true;
    w.flood(0, 400);
    w.env.drain();
    expect(w.env.held.length).toBeLessThanOrEqual(MAX_TRANSFER_BUFFERS);
    expect(w.env.of("snapshot").at(-1)?.tick).toBeLessThan(400);
    w.env.release();
    expect(w.env.of("snapshot").at(-1)?.tick).toBe(400);
  });

  it("still reports the match result, and caughtUp after a current match state", () => {
    const config: SimConfig = { ...CONFIG, maxTicks: 300 };
    const w = start(config);
    w.host.handle({ type: "restoreState", snapshot: null, catchUpTick: 260 });
    w.env.messages.length = 0;
    w.flood(0, 310);
    w.env.drain();
    const reference = new Sim(config);
    while (reference.tick < 250) reference.step(commandsAt(config, reference.tick));
    expect(w.env.of("caughtUp")).toEqual([{ type: "caughtUp", tick: 250, hash: reference.stateHash() }]);
    const before = w.env.messages.slice(
      0,
      w.env.messages.findIndex((m) => m.type === "caughtUp"),
    );
    expect(before.filter((m) => m.type === "matchState").at(-1)).toMatchObject({ tick: 260, catchingUp: true });
    expect(w.env.of("matchResult")).toMatchObject([{ tick: 300 }]);
    expect(w.env.of("matchState").at(-1)).toMatchObject({ outcome: { reason: "timeout" }, catchingUp: true });
  });

  it("still answers a capture request for an exact tick, also on an automatic snapshot tick", () => {
    const w = start();
    w.host.handle({ type: "captureCheckpoint", tick: 150 });
    w.host.handle({ type: "captureCheckpoint", tick: 600 });
    w.flood(0, 650);
    w.env.drain();
    const reference = new Sim(CONFIG);
    const hashes: number[] = [];
    while (reference.tick < 600) {
      reference.step(commandsAt(CONFIG, reference.tick));
      if (reference.tick === 150 || reference.tick === 600) hashes.push(reference.stateHash());
    }
    expect(w.env.of("checkpointSnapshot").map((m) => [m.tick, m.hash])).toEqual([
      [150, hashes[0]],
      [600, hashes[1]],
    ]);
  });

  it("starts over when a resume is resent in the middle of a catch-up", () => {
    const w = start();
    w.flood(0, 400);
    w.env.step();
    w.host.handle({ type: "restoreState", snapshot: null, catchUpTick: 450 });
    expect(w.host.sim?.tick).toBe(0);
    w.flood(0, 450);
    expect(w.env.deferred.length).toBe(1);
    while (w.env.step()) expect(w.env.deferred.length).toBeLessThanOrEqual(1);
    expect(w.host.sim?.tick).toBe(450);
    expect(w.env.of("caughtUp").map((m) => m.tick)).toEqual([450]);
    const live = start();
    live.live(0, 450);
    expect(stateBytes(w.host)).toEqual(stateBytes(live.host));
  });

  it("drops a queued slice when the host is initialised again", () => {
    const w = start();
    w.flood(0, 400);
    w.env.step();
    w.init();
    w.env.messages.length = 0;
    const stale = w.env.deferred.shift() as () => void;
    w.flood(0, 40);
    stale();
    expect(w.env.messages).toEqual([]);
    expect(w.host.sim?.tick).toBe(0);
    w.env.drain();
    expect(w.host.sim?.tick).toBe(40);
    // The new match starts in normal mode: 40 turns are no backlog.
    expect(w.env.of("events").length).toBeGreaterThan(0);
  });

  it("stops while paused and carries on afterwards", () => {
    const w = start();
    w.flood(0, 400);
    w.env.step();
    const at = (w.host.sim as Sim).tick;
    w.host.handle({ type: "setRunning", running: false });
    w.env.drain();
    expect(w.host.sim?.tick).toBe(at);
    w.host.handle({ type: "setRunning", running: true });
    w.env.drain();
    expect(w.host.sim?.tick).toBe(400);
  });

  it("keeps the away heartbeat going through a long catch-up in a hidden tab", () => {
    const w = start(CONFIG, "lockstep", { host: { heartbeatMs: 100 } });
    w.host.handle({ type: "visibility", hidden: true });
    w.env.messages.length = 0;
    w.flood(0, 400);
    while ((w.host.sim as Sim).tick < 400) w.env.step();
    expect(w.env.of("heartbeat").length).toBeGreaterThan(3);
    expect(w.env.timers.length).toBe(1);
  });

  it("leaves local play as it was", () => {
    const w = start(CONFIG, "local");
    w.env.t += 40_000; // a long stall: the loopback emits its backlog at once
    let ticks = 0;
    for (let i = 0; i < 80; i++) {
      w.env.step();
      expect((w.host.sim as Sim).tick - ticks).toBeLessThanOrEqual(8);
      ticks = (w.host.sim as Sim).tick;
      expect(w.env.deferred).toEqual([]);
    }
    expect(ticks).toBeGreaterThan(600);
    expect(w.env.of("stateSnapshot").map((m) => m.tick)).toContain(600);
  });

  it("leaves replay playback as it was", () => {
    const replayTurns = Array.from({ length: 700 }, (_, tick) => ({ tick, commands: commandsAt(CONFIG, tick) }));
    const w = start(CONFIG, "local", { replayTurns, replayEndTick: 700 });
    // `start` drained the whole playback, discarding its messages; seek back and play it again.
    w.host.handle({ type: "seekReplay", targetTick: 0 });
    w.env.messages.length = 0;
    let ticks = 0;
    for (let i = 0; i < 400 && ticks < 700; i++) {
      w.env.t += 1000;
      w.env.step();
      expect((w.host.sim as Sim).tick - ticks).toBeLessThanOrEqual(8);
      ticks = (w.host.sim as Sim).tick;
      expect(w.env.deferred).toEqual([]);
    }
    expect(ticks).toBe(700);
    expect(w.env.of("events").length).toBeGreaterThan(0);
    expect(w.env.of("stateSnapshot").map((m) => m.tick)).toEqual([600]);
  });
});
