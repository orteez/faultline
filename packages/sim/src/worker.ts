/**
 * Web Worker host for the simulation.
 *
 * NOTE: this file is the *host*, not the deterministic core. It is allowed to read
 * wall-clock time (to pace turns and measure step cost) and is excluded from the
 * banned-API scan. It must never feed clock values into the Sim.
 *
 * Turn-driven (FL-023, ADR-0003): the Sim only ever advances by consuming a `Turn` for its
 * current tick. In lockstep mode turns come from the network relay; in local mode they come
 * from an in-worker `LoopbackRelay` that stamps them at 20 Hz. There is no other input path
 * (no `Sim.enqueue` shortcut), so single-player and multiplayer share one code path.
 *
 * Worker clock (FL-035, ADR-0006): pacing comes from worker timers, never
 * `requestAnimationFrame`. After a stall (hidden tab throttling the worker, a slow device)
 * the backlog of turns is simulated at up to `maxTicksPerWake` ticks per wake, yielding
 * between wakes so input and buffer releases still get through, and posting one snapshot per
 * wake. Since turns are numbered, a caught-up run has the same hash as an uninterrupted one.
 * While the page is hidden the worker emits an "away" heartbeat from its own clock.
 *
 * `SimHost` holds all of this behind an injected clock/timer/post environment so tests can
 * drive it deterministically; the bottom of the file binds it to the real worker globals.
 */
import { CONTENT_VERSION } from "@faultline/content";
import type { Command } from "@faultline/protocol";
import { CHUNK, CHUNK_CELLS, HASH_INTERVAL_TICKS, TICK_MS } from "./constants.ts";
import { LoopbackRelay } from "./loopback.ts";
import { Sim } from "./sim.ts";
import { initShared, publishShared, SNAPSHOT_BYTES, writeSnapshot } from "./snapshot.ts";
import type { FromWorker, TerrainPayload, ToWorker, WorkerMode } from "./worker-protocol.ts";

/** Everything the host needs from its environment. Tests pass a fake clock here. */
export interface HostEnv {
  /** Monotonic milliseconds. */
  now(): number;
  /** One-shot timer; returns a handle for `cancel`. */
  wake(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
  post(msg: FromWorker, transfer?: ArrayBuffer[]): void;
}

export const MAX_TRANSFER_BUFFERS = 4;

export const HOST_DEFAULTS = {
  /** ADR-0003: catch up at up to 8 ticks per slice. */
  maxTicksPerWake: 8,
  heartbeatMs: 1000,
  inputDelayTicks: 3,
} as const;

export class SimHost {
  private simRef: Sim | null = null;
  private mode: WorkerMode = "local";
  private localPlayer = 0;
  private delay: number = HOST_DEFAULTS.inputDelayTicks;
  private maxTicksPerWake: number = HOST_DEFAULTS.maxTicksPerWake;
  private heartbeatMs: number = HOST_DEFAULTS.heartbeatMs;
  private sab: SharedArrayBuffer | undefined;
  private running = true;
  private hidden = false;
  private nextHeartbeatAt = 0;
  private readonly pool: ArrayBuffer[] = [];
  private allocatedBuffers = 0;
  /** tick → commands, from the loopback or the network relay (lookup only, never iterated). */
  private readonly turns = new Map<number, Command[]>();
  private relayRef: LoopbackRelay | null = null;
  private timer: unknown;
  private timerAt = Number.POSITIVE_INFINITY;

  private readonly env: HostEnv;

  constructor(env: HostEnv) {
    this.env = env;
  }

  get sim(): Sim | null {
    return this.simRef;
  }

  /** The loopback relay (local mode only). */
  get relay(): LoopbackRelay | null {
    return this.relayRef;
  }

  get inputDelayTicks(): number {
    return this.delay;
  }

  /** Turns received but not yet simulated. */
  get behind(): number {
    const s = this.simRef;
    if (!s) return 0;
    let n = 0;
    while (this.turns.has(s.tick + n)) n++;
    return n;
  }

  handle(msg: ToWorker): void {
    try {
      this.dispatch(msg);
    } catch (err) {
      this.env.post({ type: "error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  private dispatch(msg: ToWorker): void {
    switch (msg.type) {
      case "init":
        this.init(msg);
        return;
      case "commands": {
        const s = this.simRef;
        const relay = this.relayRef;
        if (!s || !relay) return; // lockstep: the network layer sends SUBMIT
        const r = relay.submit(this.localPlayer, s.tick + this.delay, msg.commands, this.env.now());
        if (!r.ok) this.env.post({ type: "rejected", reason: r.reason, commands: msg.commands.length });
        return;
      }
      case "turn":
        if (this.mode !== "lockstep") return;
        this.turns.set(msg.tick, msg.commands);
        this.schedule(0);
        return;
      case "inputDelay":
        this.delay = Math.max(0, msg.ticks | 0);
        return;
      case "visibility":
        this.setHidden(msg.hidden);
        return;
      case "release":
        if (msg.buffer.byteLength === SNAPSHOT_BYTES && this.pool.length < MAX_TRANSFER_BUFFERS) {
          this.pool.push(msg.buffer);
        }
        return;
      case "setRunning":
        this.setRunning(msg.running);
        return;
    }
  }

  private init(msg: Extract<ToWorker, { type: "init" }>): void {
    const s = new Sim(msg.config);
    this.simRef = s;
    this.mode = msg.mode;
    this.localPlayer = msg.localPlayer;
    this.delay = Math.max(0, msg.inputDelayTicks | 0);
    this.maxTicksPerWake = Math.max(1, msg.host?.maxTicksPerWake ?? HOST_DEFAULTS.maxTicksPerWake);
    this.heartbeatMs = Math.max(1, msg.host?.heartbeatMs ?? HOST_DEFAULTS.heartbeatMs);
    this.sab = msg.sab;
    this.turns.clear();
    this.pool.length = 0;
    this.allocatedBuffers = 0;
    if (this.sab) initShared(this.sab);
    else {
      this.pool.push(new ArrayBuffer(SNAPSHOT_BYTES), new ArrayBuffer(SNAPSHOT_BYTES));
      this.allocatedBuffers = 2;
    }
    const w = s.world;
    this.env.post({
      type: "ready",
      simVersion: s.version,
      contentVersion: CONTENT_VERSION,
      width: w.width,
      height: w.height,
      chunksX: w.chunksX,
      chunksY: w.chunksY,
      heights: w.heights.slice(),
      baseHeights: w.baseHeights.slice(),
      terrain: w.terrain.slice(),
      flags: w.flags.slice(),
      anchor: w.anchor.slice(),
      dozerCost: s.content.dozerCost,
      shared: this.sab !== undefined,
    });
    w.takeDirtyChunks();
    this.relayRef =
      this.mode === "local" ? new LoopbackRelay({ tickMs: TICK_MS, maxBacklogTicks: msg.host?.maxBacklogTicks }) : null;
    this.relayRef?.start(this.env.now(), s.tick);
    if (!this.running) this.relayRef?.pause();
    this.schedule(0);
  }

  private setRunning(running: boolean): void {
    if (running === this.running) return;
    this.running = running;
    const relay = this.relayRef;
    if (relay) {
      if (running) relay.resume(this.env.now());
      else relay.pause();
    }
    if (running) this.schedule(0);
  }

  private setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    const now = this.env.now();
    this.heartbeat(now);
    if (hidden) {
      this.nextHeartbeatAt = now + this.heartbeatMs;
      this.schedule(this.heartbeatMs);
    }
  }

  private heartbeat(now: number): void {
    const s = this.simRef;
    this.relayRef?.touch(this.localPlayer, now, this.hidden);
    this.env.post({ type: "heartbeat", tick: s ? s.tick : 0, away: this.hidden, behind: this.behind });
  }

  /** Arms the wake timer for `ms` from now unless an earlier wake is already armed. */
  private schedule(ms: number): void {
    const at = this.env.now() + Math.max(0, ms);
    if (this.timer !== undefined && this.timerAt <= at) return;
    if (this.timer !== undefined) this.env.cancel(this.timer);
    this.timerAt = at;
    this.timer = this.env.wake(() => this.pump(), Math.max(0, ms));
  }

  /** One worker wake: pull due loopback turns, simulate up to the budget, publish, re-arm. */
  private pump(): void {
    this.timer = undefined;
    this.timerAt = Number.POSITIVE_INFINITY;
    const s = this.simRef;
    if (!s) return;
    const now = this.env.now();
    const relay = this.relayRef;
    if (relay && this.running) for (const t of relay.advance(now)) this.turns.set(t.tick, t.commands);

    let stepped = 0;
    let stepMs = 0;
    if (this.running) {
      while (stepped < this.maxTicksPerWake) {
        const cmds = this.turns.get(s.tick);
        if (!cmds) break; // lockstep stall: waiting for the relay
        this.turns.delete(s.tick);
        const t0 = this.env.now();
        s.step(cmds);
        stepMs = this.env.now() - t0;
        this.publishTick(s);
        stepped++;
      }
    }
    if (stepped > 0) this.publishFrame(s, stepMs);

    if (this.hidden && now >= this.nextHeartbeatAt) {
      this.heartbeat(now);
      this.nextHeartbeatAt = now + this.heartbeatMs;
    }

    // Re-arm: immediately while a backlog remains (yield first), else at the next due turn.
    let next = Number.POSITIVE_INFINITY;
    if (this.running && this.turns.has(s.tick)) next = 0;
    else if (relay && this.running) next = relay.nextTurnAt - this.env.now();
    if (this.hidden) next = Math.min(next, this.nextHeartbeatAt - this.env.now());
    if (next !== Number.POSITIVE_INFINITY) this.schedule(next);
  }

  /** Per-tick outputs: checkpoint hash and events (the network and UI need every one). */
  private publishTick(s: Sim): void {
    if (s.tick % HASH_INTERVAL_TICKS === 0) this.env.post({ type: "hash", tick: s.tick, hash: s.stateHash() });
    if (s.events.length > 0) this.env.post({ type: "events", tick: s.tick, events: s.events });
  }

  /** Per-wake outputs: dirty terrain since the last wake and the newest render snapshot. */
  private publishFrame(s: Sim, stepMs: number): void {
    const dirty = s.world.takeDirtyChunks().sort((a, b) => a - b);
    if (dirty.length > 0) {
      const p = terrainPayload(s, dirty);
      this.env.post({ type: "terrain", tick: s.tick, ...p }, [
        p.chunks.buffer,
        p.heights.buffer,
        p.terrain.buffer,
        p.flags.buffer,
      ]);
    }
    const hash = s.tick % HASH_INTERVAL_TICKS === 0 ? s.stateHash() : 0;
    const behind = this.behind;
    if (this.sab) {
      publishShared(s, this.sab, hash);
      this.env.post({ type: "snapshot", tick: s.tick, stepMs, behind });
      return;
    }
    let buffer = this.pool.pop();
    if (!buffer && this.allocatedBuffers < MAX_TRANSFER_BUFFERS) {
      buffer = new ArrayBuffer(SNAPSHOT_BYTES);
      this.allocatedBuffers++;
    }
    if (!buffer) return; // main thread still holds all MAX_TRANSFER_BUFFERS buffers; it keeps the latest one
    writeSnapshot(s, new Int32Array(buffer), hash);
    this.env.post({ type: "snapshot", tick: s.tick, buffer, stepMs, behind }, [buffer]);
  }
}

function terrainPayload(s: Sim, chunks: number[]): TerrainPayload {
  const w = s.world;
  const heights = new Uint8Array(chunks.length * CHUNK_CELLS);
  const terrain = new Uint8Array(chunks.length * CHUNK_CELLS);
  const flags = new Uint8Array(chunks.length * CHUNK_CELLS);
  chunks.forEach((ch, i) => {
    const x0 = (ch % w.chunksX) * CHUNK;
    const y0 = ((ch / w.chunksX) | 0) * CHUNK;
    for (let y = 0; y < CHUNK; y++) {
      const src = (y0 + y) * w.width + x0;
      heights.set(w.heights.subarray(src, src + CHUNK), i * CHUNK_CELLS + y * CHUNK);
      terrain.set(w.terrain.subarray(src, src + CHUNK), i * CHUNK_CELLS + y * CHUNK);
      flags.set(w.flags.subarray(src, src + CHUNK), i * CHUNK_CELLS + y * CHUNK);
    }
  });
  return { chunks: Int32Array.from(chunks), heights, terrain, flags };
}

// ------------------------------------------------------------------ worker bootstrap

// Minimal, module-scoped declarations of the worker globals we use. The sim project
// deliberately has no DOM/WebWorker lib so the deterministic core can't touch them.
interface WorkerScope {
  postMessage(msg: FromWorker, transfer?: ArrayBuffer[]): void;
  onmessage: ((ev: { data: ToWorker }) => void) | null;
}
declare const self: WorkerScope | undefined;
declare const performance: { now(): number };
declare function setTimeout(fn: () => void, ms: number): number;
declare function clearTimeout(id: number | undefined): void;

// Only bind when actually running as a worker (tests import `SimHost` in Node).
if (typeof self !== "undefined" && self && typeof self.postMessage === "function") {
  const scope = self;
  const host = new SimHost({
    now: () => performance.now(),
    wake: (fn, ms) => setTimeout(fn, ms),
    cancel: (h) => clearTimeout(h as number),
    post: (msg, transfer = []) => scope.postMessage(msg, transfer),
  });
  scope.onmessage = (ev) => host.handle(ev.data);
}
