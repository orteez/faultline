/**
 * Messages between the main thread and the sim worker (structured clone).
 * The sim never blocks the main thread: all calls are fire-and-forget messages.
 */
import type { Command } from "@faultline/protocol";
import type { SimConfig, SimEvent } from "./sim.ts";

export type WorkerMode =
  /** Single-player / vs AI: the worker clocks itself and feeds its own turns. */
  | "local"
  /** Networked lockstep: the worker only advances when it has the relay TURN for the next tick. */
  | "lockstep";

export type ToWorker =
  | {
      type: "init";
      config: SimConfig;
      mode: WorkerMode;
      localPlayer: number;
      /** Local mode: commands are scheduled at currentTick + inputDelayTicks. */
      inputDelayTicks: number;
      /** Present when the page is crossOriginIsolated: SAB snapshot path. */
      sab?: SharedArrayBuffer;
    }
  /** Local mode: player input, scheduled by the worker. */
  | { type: "commands"; commands: Command[] }
  /** Lockstep mode: a server-ordered turn (may be empty). */
  | { type: "turn"; tick: number; commands: Command[] }
  /** Transfer path: return a snapshot buffer to the worker's pool. */
  | { type: "release"; buffer: ArrayBuffer }
  | { type: "setRunning"; running: boolean };

export interface TerrainPayload {
  /** Chunk ids included, ascending. */
  chunks: Int32Array<ArrayBuffer>;
  /** CHUNK_CELLS heights per chunk, row-major within the chunk. */
  heights: Uint8Array<ArrayBuffer>;
  terrain: Uint8Array<ArrayBuffer>;
}

export type FromWorker =
  | {
      type: "ready";
      simVersion: number;
      width: number;
      height: number;
      chunksX: number;
      chunksY: number;
      heights: Uint8Array;
      terrain: Uint8Array;
      flags: Uint8Array;
      shared: boolean;
    }
  /** Transfer path carries `buffer`; SAB path only announces the tick. */
  | { type: "snapshot"; tick: number; buffer?: ArrayBuffer; stepMs: number }
  | ({ type: "terrain"; tick: number } & TerrainPayload)
  | { type: "events"; tick: number; events: SimEvent[] }
  | { type: "hash"; tick: number; hash: number }
  | { type: "error"; message: string };
