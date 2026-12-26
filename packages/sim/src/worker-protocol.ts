/**
 * Messages between the main thread and the sim worker (structured clone).
 * The sim never blocks the main thread: all calls are fire-and-forget messages.
 */
import type { Command } from "@faultline/protocol";
import type { MatchEndReason, SimConfig, SimEvent } from "./sim.ts";

export interface AiPlayerSpec {
  slot: number;
  bot: string;
  intervalTicks?: number;
}

export interface MatchStatePlayer {
  slot: number;
  team: number;
  faction: number;
  leader: string;
  supply: number;
  power: number;
  popUsed: number;
  popCap: number;
  tier: number;
  upgradeLeft: number;
  lp: number;
  ce: number;
  cooldownUntil: number[];
  eliminated: boolean;
  aiControlled: boolean;
}

export interface MatchStateDisaster {
  disasterId: string;
  name: string;
  phase: "warning" | "active";
  cx: number;
  cy: number;
  /** Second end of a line-shaped disaster, in cells. Equal to cx, cy for any other shape. */
  cx2: number;
  cy2: number;
  x: number;
  y: number;
  radiusM: number;
  remainingTicks: number;
  totalTicks: number;
}

export interface MatchStateSocket {
  slot: number;
  entityId: number;
  buildingId: string | null;
  buildLeft: number;
  prodQueue: string[];
  prodProgress: number;
}

export interface MatchStateHub {
  id: number;
  owner: number;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  buildLeft: number;
  sockets: MatchStateSocket[];
}

export interface MatchStateControlPoint {
  index: number;
  x: number;
  y: number;
  radius: number;
  ownerTeam: number;
  capTeam: number;
  progressPct: number;
}

export interface MatchStateSweep {
  powerId: string;
  player: number;
  /** The line's two points in cells: it runs `lengthM` from the first toward the second. */
  cx: number;
  cy: number;
  cx2: number;
  cy2: number;
  lengthM: number;
  /** Tick of the first slice. */
  startTick: number;
  totalTicks: number;
}

export interface MatchStatePendingPower {
  powerId: string;
  leaderId: string;
  player: number;
  team: number;
  cx: number;
  cy: number;
  x: number;
  y: number;
  radiusM: number;
  remainingTicks: number;
  totalTicks: number;
}

export interface MatchStatePad {
  index: number;
  x: number;
  y: number;
  hubId: number;
}

export interface MatchStatePayload {
  tick: number;
  /** Set on state posted in catch-up mode: changes since the last one are history, not news. */
  catchingUp?: boolean;
  holdSince: number[];
  outcome: { winnerTeam: number; reason: MatchEndReason; tick: number } | null;
  players: MatchStatePlayer[];
  hubs: MatchStateHub[];
  controlPoints: MatchStateControlPoint[];
  pendingPowers: MatchStatePendingPower[];
  /** Line-shaped terraform effects that sweep over time, from their telegraph until their last slice. */
  sweeps: MatchStateSweep[];
  pads: MatchStatePad[];
  activeDisaster: MatchStateDisaster | null;
}

export interface RecordedTurn {
  tick: number;
  commands: Command[];
}

export interface RecordedCheckpoint {
  tick: number;
  hash: number;
}

export interface ReplayDataPayload {
  seed: number;
  ticks: number;
  simVersion: number;
  protocolVersion: number;
  contentVersion: number;
  config: {
    width: number;
    height: number;
    players: number;
    startingSupply: number;
    chargeTerraform: boolean;
    disasters?: "off" | "light" | "chaos";
    fog?: boolean;
  };
  /** False when a snapshot restore skipped turns, so `commands` cannot reproduce the match from tick 0. */
  historyComplete: boolean;
  commands: RecordedTurn[];
  checkpoints: RecordedCheckpoint[];
}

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
      /** Optional local-mode AI players driven inside the worker via `registerBotFactory`. */
      aiPlayers?: AiPlayerSpec[];
      /** Optional benchmark scene setup applied strictly in the worker host (no SIM_VERSION bump). */
      benchScene?: "units300";
      /** Spectators and replay viewers see everything: no `fog` messages. */
      viewAll?: boolean;
      /** Optional biome metadata echoed back for client theming. */
      biome?: string;
      /** Optional authoritative turns for local replay playback (disables AI and local command submit). */
      replayTurns?: RecordedTurn[];
      /**
       * Replay playback (ADR-0027 §4): the recorded state hash at each listed tick. The host checks every one as it
       * reaches it, also while seeking, and stops with `replayMismatch` at the first that differs.
       */
      replayCheckpoints?: RecordedCheckpoint[];
      /** Replay playback stops after this many ticks. */
      replayEndTick?: number;
    }
  /**
   * Local player input. Local mode: submitted to the loopback relay for
   * `sim.tick + inputDelayTicks`, exactly like a SUBMIT to the network relay.
   * Lockstep mode: ignored here (the network layer sends SUBMIT).
   */
  | { type: "commands"; commands: Command[] }
  /** Lockstep mode: a server-ordered turn (may be empty). */
  | { type: "turn"; tick: number; commands: Command[] }
  /** Lockstep mode: several turns at once, the same as that many `turn` messages (a resume's history). */
  | { type: "turns"; turns: RecordedTurn[] }
  /** Input delay changed (relay hint, or a setting in single-player). */
  | { type: "inputDelay"; ticks: number }
  /**
   * Lockstep mode (ADR-0032): run the registered bot for `slot` and post its commands as `botCommands`. A repeat
   * starts a fresh bot.
   */
  | { type: "botHost"; slot: number; bot: string }
  /** Stop running the bot in `slot`, or every hosted bot when null. */
  | { type: "botHostEnd"; slot: number | null }
  /** Page visibility: while hidden the worker keeps ticking and emits an "away" heartbeat. */
  | { type: "visibility"; hidden: boolean }
  /** Transfer path: return a snapshot buffer to the worker's pool. */
  | { type: "release"; buffer: ArrayBuffer }
  /** Pause / resume. Local mode pauses the loopback clock too (no catch-up burst on resume). */
  | { type: "setRunning"; running: boolean }
  /** Request an export of the recorded turns and checkpoint hashes for the current match. */
  | { type: "exportReplay" }
  /** Local playback speed multiplier (clamped to 0.5..4). */
  | { type: "setSpeed"; multiplier: number }
  /** Serialize the live simulation into a full `FLS1` binary snapshot (ADR-0014 §2). */
  | { type: "captureState" }
  /**
   * Restore a full `FLS1` snapshot and synchronously fast-forward through any missed turns. Only for state this client
   * made itself: online play passes `snapshot: null`, which rebuilds tick 0 from the init config (ADR-0034). With
   * `catchUpTick`, the worker posts `caughtUp` once the sim has reached that tick.
   */
  | {
      type: "restoreState";
      snapshot: ArrayBuffer | null;
      fastForwardTurns?: RecordedTurn[];
      catchUpTick?: number;
    }
  /** Collect the diagnostics for a desync reported at checkpoint `tick` (ADR-0021). Answered by `desyncDump`. */
  | { type: "desyncDump"; tick: number }
  /** Seek an active local replay to `targetTick` via indexed `FLS1` snapshots (ADR-0014 §4). */
  | { type: "seekReplay"; targetTick: number };

export interface TerrainPayload {
  /** Chunk ids included, ascending. */
  chunks: Int32Array<ArrayBuffer>;
  /** CHUNK_CELLS heights per chunk, row-major within the chunk. */
  heights: Uint8Array<ArrayBuffer>;
  terrain: Uint8Array<ArrayBuffer>;
  flags: Uint8Array<ArrayBuffer>;
}

/**
 * The local team's fog of war (ADR-0033), posted when it changes and only in fog matches. One bit per cell,
 * row-major, LSB first.
 */
export interface FogPayload {
  /** Bit per player slot on the local team. */
  allies: number;
  visible: Uint32Array<ArrayBuffer>;
  explored: Uint32Array<ArrayBuffer>;
}

export type FromWorker =
  /** Lockstep mode: a hosted bot's commands, to SUBMIT for `targetTick`. Each names the bot's slot as `player`. */
  | { type: "botCommands"; slot: number; targetTick: number; commands: Command[] }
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
   * worker posts one snapshot per wake or catch-up slice (the newest). `behind` = turns received but not yet
   * simulated (> 0 means "catching up").
   */
  | { type: "snapshot"; tick: number; buffer?: ArrayBuffer; stepMs: number; behind: number }
  | ({ type: "terrain"; tick: number } & TerrainPayload)
  | { type: "events"; tick: number; events: SimEvent[] }
  | { type: "hash"; tick: number; hash: number }
  | ({ type: "fog"; tick: number } & FogPayload)
  | ({ type: "matchState" } & MatchStatePayload)
  /**
   * Liveness from the worker clock (not throttled like main-thread timers). Emitted every
   * `heartbeatMs` while the page is hidden (`away: true`), and once with `away: false` when
   * it becomes visible again. A network host forwards it to the relay (see FL-035 notes).
   */
  | { type: "heartbeat"; tick: number; away: boolean; behind: number }
  /** A local submit the loopback relay refused (mirror of the relay's errors). */
  | { type: "rejected"; reason: string; commands: number }
  /** Exported replay payload emitted in response to `exportReplay`. */
  | ({ type: "replayData" } & ReplayDataPayload)
  /** Replay playback left the recorded timeline and has stopped for good. */
  | { type: "replayMismatch"; tick: number; expected: number; actual: number }
  /** Full `FLS1` state snapshot emitted automatically every 600 ticks or on `captureState`. */
  | { type: "stateSnapshot"; tick: number; hash: number; snapshot: ArrayBuffer; automatic: boolean }
  /** Emitted after `restoreState` completes deserialization and fast-forward. */
  | { type: "restored"; tick: number; hash: number; fastForwardTicks: number }
  /** The sim reached `catchUpTick`; `tick`/`hash` are the newest checkpoint at or before it. */
  | { type: "caughtUp"; tick: number; hash: number }
  /** Catch-up mode (`catchingUp` match states) is over, at `tick`. Posted even when the match has ended. */
  | { type: "historyEnd"; tick: number }
  | {
      type: "desyncDump";
      desyncTick: number;
      /** Current tick and state hash. */
      tick: number;
      hash: number;
      /** FNV-1a of every section of the state dump, by section name. */
      sectionHashes: Record<string, number>;
      /** `FLS1` of the current state. */
      state: ArrayBuffer;
      /** Newest automatic snapshot before the desync tick. */
      lastSnapshot: ArrayBuffer | null;
    }
  /** Posted once, when the outcome is first reached by stepping. `hash` is the state hash after `tick` ticks. */
  | { type: "matchResult"; tick: number; winnerTeam: number; reason: MatchEndReason; hash: number }
  | { type: "error"; message: string };
