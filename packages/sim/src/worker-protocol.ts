/**
 * Messages between the main thread and the sim worker (structured clone).
 * The sim never blocks the main thread: all calls are fire-and-forget messages.
 */
import type { Command } from "@faultline/protocol";
import type { SimConfig, SimEvent } from "./sim.ts";

export type WorkerMode =
  /**
   * Single-player / vs AI: the worker hosts a local loopback relay (`LoopbackRelay`) that
   * stamps turns at 20 Hz. The sim consumes exactly the same `Turn` stream as in lockstep.
   */
  | "local"
  /** Networked lockstep: the worker only advances when it has the relay TURN for the next tick. */
  | "lockstep";

/** Worker clock tuning (all optional; defaults in `HOST_DEFAULTS`). */
export interface HostOptions {
  /** Most ticks simulated per worker wake while catching up; the worker then yields. Default 8. */
  maxTicksPerWake?: number;
  /** Interval of the "away" heartbeat while the tab is hidden, in ms. Default 1000. */
  heartbeatMs?: number;
  /** Local mode: cap on turns emitted after one stall (see `LoopbackOptions.maxBacklogTicks`). */
  maxBacklogTicks?: number;
}

export type ToWorker =
  | {
      type: "init";
      config: SimConfig;
      mode: WorkerMode;
      localPlayer: number;
      /** Commands are submitted for currentTick + inputDelayTicks (default 3). */
      inputDelayTicks: number;
      /** Present when the page is crossOriginIsolated: SAB snapshot path. */
      sab?: SharedArrayBuffer;
      host?: HostOptions;
    }
  /**
   * Local player input. Local mode: submitted to the loopback relay for
   * `sim.tick + inputDelayTicks`, exactly like a SUBMIT to the network relay.
   * Lockstep mode: ignored here (the network layer sends SUBMIT).
   */
  | { type: "commands"; commands: Command[] }
  /** Lockstep mode: a server-ordered turn (may be empty). */
  | { type: "turn"; tick: number; commands: Command[] }
  /** Input delay changed (relay hint, or a setting in single-player). */
  | { type: "inputDelay"; ticks: number }
  /** Page visibility: while hidden the worker keeps ticking and emits an "away" heartbeat. */
  | { type: "visibility"; hidden: boolean }
  /** Transfer path: return a snapshot buffer to the worker's pool. */
  | { type: "release"; buffer: ArrayBuffer }
  /** Pause / resume. Local mode pauses the loopback clock too (no catch-up burst on resume). */
  | { type: "setRunning"; running: boolean };

export interface TerrainPayload {
  /** Chunk ids included, ascending. */
  chunks: Int32Array<ArrayBuffer>;
  /** CHUNK_CELLS heights per chunk, row-major within the chunk. */
  heights: Uint8Array<ArrayBuffer>;
  terrain: Uint8Array<ArrayBuffer>;
  flags: Uint8Array<ArrayBuffer>;
}

export type FromWorker =
  | {
      type: "ready";
      simVersion: number;
      contentVersion: number;
      width: number;
      height: number;
      chunksX: number;
      chunksY: number;
      heights: Uint8Array;
      baseHeights: Uint8Array;
      terrain: Uint8Array;
      flags: Uint8Array;
      anchor: Uint8Array;
      dozerCost: number;
      shared: boolean;
    }
  /**
   * Transfer path carries `buffer`; SAB path only announces the tick. While catching up the
   * worker posts one snapshot per wake (the newest). `behind` = turns received but not yet
   * simulated (> 0 means "catching up").
   */
  | { type: "snapshot"; tick: number; buffer?: ArrayBuffer; stepMs: number; behind: number }
  | ({ type: "terrain"; tick: number } & TerrainPayload)
  | { type: "events"; tick: number; events: SimEvent[] }
  | { type: "hash"; tick: number; hash: number }
  /**
   * Liveness from the worker clock (not throttled like main-thread timers). Emitted every
   * `heartbeatMs` while the page is hidden (`away: true`), and once with `away: false` when
   * it becomes visible again. A network host forwards it to the relay (see FL-035 notes).
   */
  | { type: "heartbeat"; tick: number; away: boolean; behind: number }
  /** A local submit the loopback relay refused (mirror of the relay's errors). */
  | { type: "rejected"; reason: string; commands: number }
  | { type: "error"; message: string };
