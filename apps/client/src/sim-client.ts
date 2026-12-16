/**
 * Main-thread bridge to the sim worker. Never blocks: all input is posted, all
 * state arrives as snapshots (SAB when crossOriginIsolated, transferable buffers otherwise).
 */
import type { Command } from "@faultline/protocol";
import {
  CHUNK,
  CHUNK_CELLS,
  type FromWorker,
  initShared,
  readShared,
  SHARED_SNAPSHOT_BYTES,
  type SimConfig,
  type SimEvent,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  type ToWorker,
} from "@faultline/sim";

export interface WorldInfo {
  width: number;
  height: number;
  chunksX: number;
  chunksY: number;
  simVersion: number;
  shared: boolean;
}

export class SimClient {
  readonly worker: Worker;
  info: WorldInfo | null = null;
  heights: Uint8Array = new Uint8Array(0);
  /** Heights at match start; cells that differ are "freshly dug" in the renderer. */
  baseHeights: Uint8Array = new Uint8Array(0);
  terrain: Uint8Array = new Uint8Array(0);
  flags: Uint8Array = new Uint8Array(0);

  /** Previous and current snapshot (for interpolation) and when `cur` arrived (ms). */
  prev = new Int32Array(SNAPSHOT_INTS);
  cur = new Int32Array(SNAPSHOT_INTS);
  curTime = 0;
  lastStepMs = 0;
  hasSnapshot = false;

  onTerrain: (chunks: number[]) => void = () => {};
  onEvents: (events: SimEvent[]) => void = () => {};
  onReady: (info: WorldInfo) => void = () => {};

  private readonly sab: SharedArrayBuffer | undefined;
  private lastSeq = -1;
  private readonly scratch = new Int32Array(SNAPSHOT_INTS);

  constructor(config: SimConfig, localPlayer: number) {
    this.worker = new Worker(new URL("./sim.worker.ts", import.meta.url), { type: "module", name: "faultline-sim" });
    this.sab = globalThis.crossOriginIsolated ? new SharedArrayBuffer(SHARED_SNAPSHOT_BYTES) : undefined;
    if (this.sab) initShared(this.sab);
    this.worker.onmessage = (ev: MessageEvent<FromWorker>) => this.handle(ev.data);
    this.post({ type: "init", config, mode: "local", localPlayer, inputDelayTicks: 3, sab: this.sab });
  }

  get transport(): "SharedArrayBuffer" | "transfer" {
    return this.sab ? "SharedArrayBuffer" : "transfer";
  }

  send(commands: Command[]): void {
    this.post({ type: "commands", commands });
  }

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
          shared: msg.shared,
        };
        this.heights = msg.heights;
        this.baseHeights = msg.heights.slice();
        this.terrain = msg.terrain;
        this.flags = msg.flags;
        this.onReady(this.info);
        return;
      case "snapshot": {
        this.lastStepMs = msg.stepMs;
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
      case "error":
        console.error("[sim worker]", msg.message);
        return;
    }
  }
}
