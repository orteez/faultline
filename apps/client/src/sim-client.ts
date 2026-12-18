/**
 * Main-thread bridge to the sim worker. Never blocks: all input is posted, all
 * state arrives as snapshots (SAB when crossOriginIsolated, transferable buffers otherwise).
 *
 * Single-player runs through the worker's loopback relay (FL-023): `send` submits commands
 * for `tick + inputDelayTicks`, exactly like a SUBMIT to the network relay. The tab's
 * visibility is forwarded to the worker (FL-035): the sim keeps running while hidden,
 * catches up on return, and the worker emits an "away" heartbeat from its own clock.
 */
import type { Command } from "@faultline/protocol";
import {
  CHUNK,
  CHUNK_CELLS,
  type FromWorker,
  type HostOptions,
  initShared,
  readShared,
  SHARED_SNAPSHOT_BYTES,
  type SimConfig,
  type SimEvent,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  type ToWorker,
  type WorkerMode,
} from "@faultline/sim";

const DEFAULT_INPUT_DELAY_TICKS = 3;

export interface WorldInfo {
  width: number;
  height: number;
  chunksX: number;
  chunksY: number;
  simVersion: number;
  contentVersion: number;
  dozerCost: number;
  shared: boolean;
}

export interface SimClientOptions {
  /** Input delay in ticks (default 3 = 150 ms, ADR-0003). */
  inputDelayTicks?: number;
  /** "local" (loopback relay, default) or "lockstep" (turns from the network relay). */
  mode?: WorkerMode;
  /** Worker clock tuning (catch-up slice, heartbeat interval). */
  host?: HostOptions;
}

export class SimClient {
  readonly worker: Worker;
  info: WorldInfo | null = null;
  heights: Uint8Array = new Uint8Array(0);
  /** Heights at match start; cells that differ are "freshly dug" in the renderer. */
  baseHeights: Uint8Array = new Uint8Array(0);
  terrain: Uint8Array = new Uint8Array(0);
  flags: Uint8Array = new Uint8Array(0);
  anchor: Uint8Array = new Uint8Array(0);

  /** Previous and current snapshot (for interpolation) and when `cur` arrived (ms). */
  prev = new Int32Array(SNAPSHOT_INTS);
  cur = new Int32Array(SNAPSHOT_INTS);
  curTime = 0;
  lastStepMs = 0;
  hasSnapshot = false;
  /** Turns received but not yet simulated; > 0 while catching up (e.g. after a hidden tab). */
  behindTicks = 0;
  inputDelayTicks: number;

  onTerrain: (chunks: number[]) => void = () => {};
  onEvents: (events: SimEvent[]) => void = () => {};
  onReady: (info: WorldInfo) => void = () => {};
  /** Worker heartbeat: every `heartbeatMs` while hidden (`away`), once more on return. */
  onHeartbeat: (beat: { tick: number; away: boolean; behind: number }) => void = () => {};

  private readonly sab: SharedArrayBuffer | undefined;
  private lastSeq = -1;
  private readonly scratch = new Int32Array(SNAPSHOT_INTS);

  constructor(config: SimConfig, localPlayer: number, opts: SimClientOptions = {}) {
    this.worker = new Worker(new URL("./sim.worker.ts", import.meta.url), { type: "module", name: "faultline-sim" });
    this.sab = globalThis.crossOriginIsolated ? new SharedArrayBuffer(SHARED_SNAPSHOT_BYTES) : undefined;
    if (this.sab) initShared(this.sab);
    this.inputDelayTicks = opts.inputDelayTicks ?? DEFAULT_INPUT_DELAY_TICKS;
    this.worker.onmessage = (ev: MessageEvent<FromWorker>) => this.handle(ev.data);
    this.post({
      type: "init",
      config,
      mode: opts.mode ?? "local",
      localPlayer,
      inputDelayTicks: this.inputDelayTicks,
      sab: this.sab,
      host: opts.host,
    });
    if (typeof document !== "undefined") {
      const sync = () => this.post({ type: "visibility", hidden: document.visibilityState === "hidden" });
      document.addEventListener("visibilitychange", sync);
      if (document.visibilityState === "hidden") sync();
    }
  }

  get transport(): "SharedArrayBuffer" | "transfer" {
    return this.sab ? "SharedArrayBuffer" : "transfer";
  }

  send(commands: Command[]): void {
    this.post({ type: "commands", commands });
  }

  /** Input delay for later submits (settings, or the relay's adaptive hint). */
  setInputDelay(ticks: number): void {
    this.inputDelayTicks = ticks;
    this.post({ type: "inputDelay", ticks });
  }

  /** Lockstep mode: hand a relay TURN to the worker. */
  turn(tick: number, commands: Command[]): void {
    this.post({ type: "turn", tick, commands });
  }

  /** Explicit pause (menu). Hiding the tab does NOT pause: the sim keeps running (FL-035). */
  setRunning(running: boolean): void {
    this.post({ type: "setRunning", running });
  }

  private post(msg: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }

  private pushSnapshot(fill: (into: Int32Array) => void): void {
    const old = this.prev;
    this.prev = this.cur;
    this.cur = old;
    fill(this.cur);
    if (!this.hasSnapshot) this.prev.set(this.cur);
    this.hasSnapshot = true;
    this.curTime = performance.now();
  }

  private handle(msg: FromWorker): void {
    switch (msg.type) {
      case "ready":
        this.info = {
          width: msg.width,
          height: msg.height,
          chunksX: msg.chunksX,
          chunksY: msg.chunksY,
          simVersion: msg.simVersion,
          contentVersion: msg.contentVersion,
          dozerCost: msg.dozerCost,
          shared: msg.shared,
        };
        this.heights = msg.heights;
        this.baseHeights = msg.baseHeights;
        this.terrain = msg.terrain;
        this.flags = msg.flags;
        this.anchor = msg.anchor;
        this.onReady(this.info);
        return;
      case "snapshot": {
        this.lastStepMs = msg.stepMs;
        this.behindTicks = msg.behind;
        const buffer = msg.buffer;
        if (buffer) {
          const src = new Int32Array(buffer);
          this.pushSnapshot((into) => into.set(src.subarray(0, SNAPSHOT_HEADER + src[1] * SNAPSHOT_STRIDE)));
          this.post({ type: "release", buffer }, [buffer]);
        } else if (this.sab) {
          const seq = readShared(this.sab, this.scratch);
          if (seq >= 0 && seq !== this.lastSeq) {
            this.lastSeq = seq;
            const scratch = this.scratch;
            this.pushSnapshot((into) => into.set(scratch.subarray(0, SNAPSHOT_HEADER + scratch[1] * SNAPSHOT_STRIDE)));
          }
        }
        return;
      }
      case "terrain": {
        if (!this.info) return;
        const { width, chunksX } = this.info;
        const chunks = Array.from(msg.chunks);
        chunks.forEach((ch, i) => {
          const x0 = (ch % chunksX) * CHUNK;
          const y0 = Math.floor(ch / chunksX) * CHUNK;
          for (let y = 0; y < CHUNK; y++) {
            const dst = (y0 + y) * width + x0;
            const src = i * CHUNK_CELLS + y * CHUNK;
            this.heights.set(msg.heights.subarray(src, src + CHUNK), dst);
            this.terrain.set(msg.terrain.subarray(src, src + CHUNK), dst);
            this.flags.set(msg.flags.subarray(src, src + CHUNK), dst);
          }
        });
        this.onTerrain(chunks);
        return;
      }
      case "events":
        this.onEvents(msg.events);
        return;
      case "hash":
        return;
      case "heartbeat":
        this.onHeartbeat({ tick: msg.tick, away: msg.away, behind: msg.behind });
        return;
      case "rejected":
        console.warn("[sim] input rejected by relay:", msg.reason, `(${msg.commands} commands)`);
        return;
      case "error":
        console.error("[sim worker]", msg.message);
        return;
    }
  }
}
