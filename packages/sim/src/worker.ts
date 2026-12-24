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
 * A lockstep client that is far behind uses catch-up mode instead (ADR-0034 §6): long slices,
 * a yield without a timer between them, and no events, automatic snapshots or bot commands.
 * While the page is hidden the worker emits an "away" heartbeat from its own clock.
 *
 * `SimHost` holds all of this behind an injected clock/timer/post environment so tests can
 * drive it deterministically; the bottom of the file binds it to the real worker globals.
 */
import { CONTENT_VERSION } from "@faultline/content";
import { type Command, PROTOCOL_VERSION } from "@faultline/protocol";
import {
  CHUNK,
  CHUNK_CELLS,
  HASH_INTERVAL_TICKS,
  PROD_QUEUE_MAX,
  SLOTS_PER_HUB,
  SNAPSHOT_STATE_INTERVAL_TICKS,
  TICK_MS,
} from "./constants.ts";
import { DisasterPhase, disasterModeName, disasterRadiusM } from "./disasters.ts";
import { dumpState } from "./dump.ts";
import { EntityType, NO_ENTITY } from "./entities.ts";
import { fnv1aBytes, fnv1aInt } from "./hash.ts";
import { LoopbackRelay } from "./loopback.ts";
import { Sim, type SimConfig } from "./sim.ts";
import { initShared, publishShared, SNAPSHOT_BYTES, writeSnapshot } from "./snapshot.ts";
import { deserializeSimState, serializeSimState } from "./state-snapshot.ts";
import type {
  FromWorker,
  MatchStateControlPoint,
  MatchStateDisaster,
  MatchStateHub,
  MatchStatePad,
  MatchStatePayload,
  MatchStatePendingPower,
  MatchStatePlayer,
  MatchStateSocket,
  RecordedCheckpoint,
  RecordedTurn,
  TerrainPayload,
  ToWorker,
  WorkerMode,
} from "./worker-protocol.ts";

export type BotDriver = (sim: Sim) => Command[];
export type BotFactory = (slot: number, botName: string, seed: number) => BotDriver;

let registeredBotFactory: BotFactory | undefined;

/** Registers a bot factory used by the worker bootstrap for local-mode `aiPlayers`. */
export function registerBotFactory(factory: BotFactory): void {
  registeredBotFactory = factory;
}

const MATCH_STATE_INTERVAL_TICKS = 4;
/** Ticks between a bot's thinks, unless an `AiPlayerSpec` says otherwise. */
const BOT_INTERVAL_TICKS = 10;
/** A hosted bot sits out while this many turns are waiting: its commands would arrive stale. */
const BOT_MAX_BACKLOG = 5;
/** Lockstep catch-up mode starts when more turns than this are waiting (ADR-0034 §6). */
const CATCH_UP_BACKLOG = 100;
/** How long one catch-up slice runs before the host yields to incoming messages. */
const CATCH_UP_SLICE_MS = 50;
/** Matches the relay's per-turn command cap; a longer batch is spread over later turns. */
const BOT_COMMANDS_PER_TURN = 16;
const MAX_RECORDED_TURNS = 20_000;

/** Everything the host needs from its environment. Tests pass a fake clock here. */
export interface HostEnv {
  /** Monotonic milliseconds. */
  now(): number;
  /** One-shot timer; returns a handle for `cancel`. */
  wake(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
  /**
   * Runs `fn` after the messages already queued, without a timer: browsers clamp nested timers to about 4 ms, which
   * dominates a long catch-up. Falls back to `wake(fn, 0)`.
   */
  defer?(fn: () => void): void;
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
  private readonly botFactoryOverride: BotFactory | undefined;
  private readonly aiDrivers: { slot: number; interval: number; drive: BotDriver }[] = [];
  /** Lockstep mode: bots this client runs for the match (ADR-0032), by slot. */
  private readonly hosted: { slot: number; name: string; drive: BotDriver }[] = [];
  private outcomeSent = false;
  private viewAll = false;
  /** The fog last posted, to post only changes. */
  private sentFog: { visible: Uint32Array; explored: Uint32Array } | null = null;
  private speedMultiplier = 1;
  private simClockMs = 0;
  private lastPumpNow = 0;
  private isReplay = false;
  private maxReplayTick = 0;
  private readonly replayExpected = new Map<number, number>();
  private replayEndTick = Number.POSITIVE_INFINITY;
  private replayHalted = false;
  private historyComplete = true;
  private readonly replayTurnLog = new Map<number, Command[]>();
  private readonly replayIndex: { tick: number; bytes: Uint8Array }[] = [];
  private readonly recordedTurns: RecordedTurn[] = [];
  private readonly recordedCheckpoints: RecordedCheckpoint[] = [];
  private readonly stateSnapshots: { tick: number; hash: number; bytes: Uint8Array }[] = [];
  private lastRecordedCheckpointTick = -1;
  private config: SimConfig | null = null;
  /** Checkpoint ticks a `captureCheckpoint` is still waiting for. */
  private readonly pendingCaptures = new Set<number>();
  private catchUp: { target: number; checkpoint: number; hash: number | null } | null = null;
  /** Catch-up mode (lockstep only): the ticks being simulated are history. */
  private catchingUp = false;
  /** A deferred catch-up slice is queued; it replaces the wake timer until it runs. */
  private deferred = false;
  /** Bumped by `init`, so a slice deferred for the previous match does nothing. */
  private epoch = 0;
  /** A catch-up frame was dropped for want of a buffer, and no later tick may come to replace it. */
  private frameOwed = false;

  constructor(env: HostEnv, botFactory?: BotFactory) {
    this.env = env;
    this.botFactoryOverride = botFactory;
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
        if (!s || !relay || this.isReplay) return; // lockstep or replay: ignore local input
        const r = relay.submit(this.localPlayer, s.tick + this.delay, msg.commands, this.env.now());
        if (!r.ok) this.env.post({ type: "rejected", reason: r.reason, commands: msg.commands.length });
        return;
      }
      case "turn":
        if (this.mode !== "lockstep") return;
        this.turns.set(msg.tick, msg.commands);
        this.schedule(0);
        return;
      case "botHost":
        this.hostBot(msg.slot, msg.bot);
        return;
      case "botHostEnd":
        this.endBotHost(msg.slot);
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
          // While still catching up, the next slice's frame replaces the dropped one.
          if (this.frameOwed && !this.catchingUp && this.simRef) this.publishFrame(this.simRef, 0);
        }
        return;
      case "setRunning":
        this.setRunning(msg.running);
        return;
      case "exportReplay":
        this.exportReplay();
        return;
      case "setSpeed":
        this.setSpeed(msg.multiplier);
        return;
      case "captureState":
        this.captureState();
        return;
      case "restoreState":
        this.restoreState(msg);
        return;
      case "captureCheckpoint":
        this.captureCheckpoint(msg.tick);
        return;
      case "desyncDump":
        this.desyncDump(msg.tick);
        return;
      case "seekReplay":
        this.seekReplay(msg.targetTick);
        return;
    }
  }

  private init(msg: Extract<ToWorker, { type: "init" }>): void {
    const s = new Sim(msg.config);
    if (msg.benchScene === "units300") spawnBenchUnits300(s);
    this.simRef = s;
    this.config = msg.config;
    this.pendingCaptures.clear();
    this.catchUp = null;
    this.catchingUp = false;
    this.deferred = false;
    this.frameOwed = false;
    this.epoch++;
    this.mode = msg.mode;
    this.localPlayer = msg.localPlayer;
    this.delay = Math.max(0, msg.inputDelayTicks | 0);
    this.maxTicksPerWake = Math.max(1, msg.host?.maxTicksPerWake ?? HOST_DEFAULTS.maxTicksPerWake);
    this.heartbeatMs = Math.max(1, msg.host?.heartbeatMs ?? HOST_DEFAULTS.heartbeatMs);
    this.sab = msg.sab;
    this.turns.clear();
    this.pool.length = 0;
    this.allocatedBuffers = 0;
    this.aiDrivers.length = 0;
    this.hosted.length = 0;
    this.outcomeSent = false;
    this.viewAll = msg.viewAll === true;
    this.sentFog = null;
    this.speedMultiplier = 1;
    this.simClockMs = 0;
    this.lastPumpNow = this.env.now();
    this.isReplay = msg.replayTurns !== undefined;
    this.recordedTurns.length = 0;
    this.recordedCheckpoints.length = 0;
    this.stateSnapshots.length = 0;
    this.replayTurnLog.clear();
    this.replayIndex.length = 0;
    this.maxReplayTick = 0;
    this.replayExpected.clear();
    this.replayEndTick = Number.POSITIVE_INFINITY;
    this.replayHalted = false;
    this.historyComplete = true;
    this.recordedCheckpoints.push({ tick: s.tick, hash: s.stateHash() });
    this.lastRecordedCheckpointTick = s.tick;
    if (msg.replayTurns) {
      let maxTick = 0;
      for (const t of msg.replayTurns) {
        if (t.tick > maxTick) maxTick = t.tick;
        const existing = this.turns.get(t.tick);
        if (existing) existing.push(...t.commands);
        else this.turns.set(t.tick, t.commands.slice());
        const logged = this.replayTurnLog.get(t.tick);
        if (logged) logged.push(...t.commands);
        else this.replayTurnLog.set(t.tick, t.commands.slice());
      }
      this.maxReplayTick = maxTick;
      this.replayIndex.push({ tick: 0, bytes: serializeSimState(s) });
      for (const c of msg.replayCheckpoints ?? []) this.replayExpected.set(c.tick, c.hash >>> 0);
      this.replayEndTick = msg.replayEndTick ?? Number.POSITIVE_INFINITY;
      // Posted before `ready`, so the page knows before it shows anything.
      this.verifyReplayTick(s);
    }
    const factory = this.botFactoryOverride ?? registeredBotFactory;
    if (this.mode === "local" && !this.isReplay && factory && msg.aiPlayers) {
      for (const ai of msg.aiPlayers) {
        if (ai.slot < 0 || ai.slot >= s.config.players) continue;
        this.aiDrivers.push({
          slot: ai.slot,
          interval: Math.max(1, ai.intervalTicks ?? BOT_INTERVAL_TICKS),
          drive: factory(ai.slot, ai.bot, msg.config.seed),
        });
      }
    }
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
    this.publishFog(s);
    this.env.post({ type: "matchState", ...buildMatchState(s) });
    // Setup check (ADR-0026): the relay starts the turn clock once every player agrees on tick 0.
    if (this.mode === "lockstep") this.env.post({ type: "hash", tick: s.tick, hash: s.stateHash() });
    this.relayRef =
      this.mode === "local" ? new LoopbackRelay({ tickMs: TICK_MS, maxBacklogTicks: msg.host?.maxBacklogTicks }) : null;
    this.relayRef?.start(this.simClockMs, s.tick);
    if (!this.running) this.relayRef?.pause();
    this.schedule(0);
  }

  private hostBot(slot: number, name: string): void {
    const s = this.simRef;
    const factory = this.botFactoryOverride ?? registeredBotFactory;
    if (this.mode !== "lockstep" || !s || !factory || slot < 0 || slot >= s.config.players) return;
    const drive = factory(slot, name, s.config.seed);
    this.endBotHost(slot);
    this.hosted.push({ slot, name, drive });
    this.hosted.sort((a, b) => a.slot - b.slot);
  }

  private endBotHost(slot: number | null): void {
    for (let i = this.hosted.length - 1; i >= 0; i--) {
      if (slot === null || this.hosted[i].slot === slot) this.hosted.splice(i, 1);
    }
  }

  private driveHostedBots(s: Sim): void {
    if (s.outcome || this.catchUp || this.catchingUp || this.turns.has(s.tick + BOT_MAX_BACKLOG)) return;
    for (const bot of this.hosted) {
      if (s.tick % BOT_INTERVAL_TICKS !== bot.slot % BOT_INTERVAL_TICKS) continue;
      const commands = bot.drive(s).map((c) => ({ ...c, player: bot.slot }));
      for (let i = 0; i < commands.length; i += BOT_COMMANDS_PER_TURN) {
        this.env.post({
          type: "botCommands",
          slot: bot.slot,
          targetTick: s.tick + this.delay + i / BOT_COMMANDS_PER_TURN,
          commands: commands.slice(i, i + BOT_COMMANDS_PER_TURN),
        });
      }
    }
  }

  private advanceClock(now: number): void {
    const dt = Math.max(0, now - this.lastPumpNow);
    this.lastPumpNow = now;
    if (this.running) this.simClockMs += dt * this.speedMultiplier;
  }

  private setSpeed(multiplier: number): void {
    const nextSpeed = Number.isFinite(multiplier) ? Math.max(0.5, Math.min(4, multiplier)) : 1;
    if (nextSpeed === this.speedMultiplier) return;
    this.advanceClock(this.env.now());
    this.speedMultiplier = nextSpeed;
    const s = this.simRef;
    const relay = this.relayRef;
    if (s && relay && this.running) {
      const wait = this.turns.has(s.tick) ? 0 : (relay.nextTurnAt - this.simClockMs) / this.speedMultiplier;
      this.schedule(wait);
    }
  }

  private exportReplay(): void {
    const s = this.simRef;
    if (!s) return;
    const checkpoints = this.recordedCheckpoints.slice();
    if (this.lastRecordedCheckpointTick !== s.tick) {
      checkpoints.push({ tick: s.tick, hash: s.stateHash() });
    }
    this.env.post({
      type: "replayData",
      seed: s.config.seed,
      ticks: s.tick,
      simVersion: s.version,
      protocolVersion: PROTOCOL_VERSION,
      contentVersion: CONTENT_VERSION,
      historyComplete: this.historyComplete,
      config: {
        width: s.config.width,
        height: s.config.height,
        players: s.config.players,
        startingSupply: s.config.startingSupply,
        chargeTerraform: s.config.chargeTerraform,
        disasters: disasterModeName(s.config.disasters),
        ...(s.config.fog ? { fog: true } : {}),
      },
      commands: this.recordedTurns.map((t) => ({ tick: t.tick, commands: t.commands.slice() })),
      checkpoints,
    });
  }

  /** Latest automatic 30 s snapshots retained in memory (max 2, ADR-0014 §2). */
  get recentSnapshots(): readonly { tick: number; hash: number; bytes: Uint8Array }[] {
    return this.stateSnapshots;
  }

  private captureState(): void {
    const s = this.simRef;
    if (!s) return;
    const bytes = serializeSimState(s);
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    this.env.post({ type: "stateSnapshot", tick: s.tick, hash: s.stateHash(), snapshot: buf, automatic: false }, [buf]);
  }

  private restoreState(msg: Extract<ToWorker, { type: "restoreState" }>): void {
    const prev = this.simRef;
    const { snapshot, fastForwardTurns, expected } = msg;
    this.catchUp = null;
    let restored: Sim;
    if (snapshot === null) {
      if (!this.config) return;
      restored = new Sim(this.config);
      this.turns.clear();
    } else {
      let decoded: Sim | null = null;
      try {
        decoded = deserializeSimState(new Uint8Array(snapshot), prev?.content.source);
      } catch (err) {
        if (!expected) throw err;
      }
      const hash = decoded?.stateHash() ?? 0;
      if (!decoded || (expected && (decoded.tick !== expected.tick || hash !== expected.hash >>> 0))) {
        this.env.post({ type: "restoreRejected", tick: expected?.tick ?? 0, hash });
        return;
      }
      restored = decoded;
    }
    const startTick = restored.tick;
    // History from here on is replaced by the restored timeline.
    truncate(this.recordedTurns, startTick);
    truncate(this.recordedCheckpoints, startTick);
    truncate(this.stateSnapshots, startTick);
    if (snapshot === null && !fastForwardTurns?.length) {
      // Rebuilt from tick 0: the recording starts over.
      this.historyComplete = true;
      if (this.recordedCheckpoints.length === 0) {
        this.recordedCheckpoints.push({ tick: restored.tick, hash: restored.stateHash() });
      }
    } else this.historyComplete = false;
    this.lastRecordedCheckpointTick = this.recordedCheckpoints.at(-1)?.tick ?? -1;
    const turnMap = new Map<number, Command[]>();
    if (fastForwardTurns) {
      for (const t of fastForwardTurns) {
        if (t.tick < startTick) continue;
        const existing = turnMap.get(t.tick);
        if (existing) existing.push(...t.commands);
        else turnMap.set(t.tick, t.commands.slice());
      }
      // Also preserve any already-buffered live turns from the relay.
      for (const [tick, cmds] of this.turns) {
        if (tick >= startTick && !turnMap.has(tick)) turnMap.set(tick, cmds);
      }
      while (turnMap.has(restored.tick)) {
        const cmds = turnMap.get(restored.tick) as Command[];
        turnMap.delete(restored.tick);
        restored.step(cmds);
      }
    }
    this.simRef = restored;
    // Hosted bots start over from the restored state.
    for (const bot of [...this.hosted]) this.hostBot(bot.slot, bot.name);
    this.outcomeSent = restored.outcome !== null;
    // Drop stale turns strictly before restored.tick; retain any future live turns.
    for (const tick of [...this.turns.keys()]) {
      if (tick < restored.tick) this.turns.delete(tick);
    }
    const w = restored.world;
    const allChunks = Array.from({ length: w.chunkCount }, (_, i) => i);
    const p = terrainPayload(restored, allChunks);
    this.env.post({ type: "terrain", tick: restored.tick, ...p }, [
      p.chunks.buffer,
      p.heights.buffer,
      p.terrain.buffer,
      p.flags.buffer,
    ]);
    w.takeDirtyChunks();
    this.env.post({ type: "matchState", ...buildMatchState(restored) });
    this.publishFrame(restored, 0);
    this.env.post({
      type: "restored",
      tick: restored.tick,
      hash: restored.stateHash(),
      fastForwardTicks: restored.tick - startTick,
    });
    if (msg.catchUpTick !== undefined) {
      const checkpoint = msg.catchUpTick - (msg.catchUpTick % HASH_INTERVAL_TICKS);
      this.catchUp = {
        target: msg.catchUpTick,
        checkpoint,
        hash: restored.tick === checkpoint ? restored.stateHash() : null,
      };
      this.reportCaughtUp(restored);
    }
    this.schedule(0);
  }

  private reportCaughtUp(s: Sim): void {
    const c = this.catchUp;
    if (!c) return;
    if (s.tick === c.checkpoint && c.hash === null) c.hash = s.stateHash();
    if (s.tick < c.target || c.hash === null) return;
    this.catchUp = null;
    // The hand-back that follows reads `aiControlled`; mid-slice the page's copy may be far older than the sim.
    if (this.catchingUp) this.postMatchState(s);
    this.env.post({ type: "caughtUp", tick: c.checkpoint, hash: c.hash });
  }

  private captureCheckpoint(tick: number): void {
    const s = this.simRef;
    if (!s) return;
    if (tick > s.tick) {
      this.pendingCaptures.add(tick);
      return;
    }
    if (tick === s.tick) {
      this.postCheckpoint(tick, s.stateHash(), serializeSimState(s));
      return;
    }
    // Already past it: only an automatic capture of exactly that tick will do.
    const kept = this.stateSnapshots.find((x) => x.tick === tick);
    if (kept) this.postCheckpoint(kept.tick, kept.hash, kept.bytes);
  }

  private postCheckpoint(tick: number, hash: number, bytes: Uint8Array): void {
    const snapshot = copyBuffer(bytes);
    this.env.post({ type: "checkpointSnapshot", tick, hash, snapshot }, [snapshot]);
  }

  private desyncDump(desyncTick: number): void {
    const s = this.simRef;
    if (!s) return;
    const sectionHashes: Record<string, number> = {};
    for (const section of dumpState(s).sections) {
      sectionHashes[section.name] =
        section.kind === "int" ? fnv1aInt(section.value ?? 0) : fnv1aBytes(section.bytes ?? new Uint8Array(0));
    }
    const state = copyBuffer(serializeSimState(s));
    let last: Uint8Array | null = null;
    for (const x of this.stateSnapshots) if (x.tick < desyncTick) last = x.bytes;
    const lastSnapshot = last ? copyBuffer(last) : null;
    this.env.post(
      { type: "desyncDump", desyncTick, tick: s.tick, hash: s.stateHash(), sectionHashes, state, lastSnapshot },
      lastSnapshot ? [state, lastSnapshot] : [state],
    );
  }

  private cacheReplaySnapshot(s: Sim): void {
    if (this.replayIndex.some((entry) => entry.tick === s.tick)) return;
    if (this.replayIndex.length >= 40) return;
    this.replayIndex.push({ tick: s.tick, bytes: serializeSimState(s) });
    this.replayIndex.sort((a, b) => a.tick - b.tick);
  }

  /** Checks `s` against the recorded hash for its tick, if there is one. False halts playback. */
  private verifyReplayTick(s: Sim): boolean {
    const expected = this.replayExpected.get(s.tick);
    if (expected === undefined) return true;
    const actual = s.stateHash();
    if (actual === expected) return true;
    this.replayHalted = true;
    this.env.post({ type: "replayMismatch", tick: s.tick, expected, actual });
    return false;
  }

  /** True once replay playback has reached its end or has stopped on a mismatch. */
  private replayDone(s: Sim): boolean {
    return this.replayHalted || s.tick >= this.replayEndTick;
  }

  /** Answers a seek that halted playback, leaving the shown state as it was. */
  private postSeekRefused(s: Sim): void {
    this.env.post({ type: "restored", tick: s.tick, hash: s.stateHash(), fastForwardTicks: 0 });
  }

  private seekReplay(rawTargetTick: number): void {
    if (!this.isReplay || !this.simRef) return;
    if (this.replayHalted) {
      this.postSeekRefused(this.simRef);
      return;
    }
    const upper = Number.isFinite(this.replayEndTick)
      ? this.replayEndTick
      : Math.max(this.maxReplayTick, this.simRef.tick, Math.max(0, Math.floor(rawTargetTick)));
    const targetTick = Math.max(0, Math.min(upper, Math.floor(rawTargetTick)));
    let base = this.replayIndex[0];
    for (let i = 1; i < this.replayIndex.length; i++) {
      const entry = this.replayIndex[i];
      if (entry.tick <= targetTick && (!base || entry.tick > base.tick)) base = entry;
    }
    if (!base) return;
    const restored = deserializeSimState(base.bytes, this.simRef.content.source);
    const startTick = restored.tick;
    while (restored.tick < targetTick) {
      const cmds = this.replayTurnLog.get(restored.tick) ?? [];
      restored.step(cmds);
      if (!this.verifyReplayTick(restored)) {
        this.postSeekRefused(this.simRef);
        return;
      }
      if (restored.tick > 0 && restored.tick % SNAPSHOT_STATE_INTERVAL_TICKS === 0) {
        this.cacheReplaySnapshot(restored);
      }
    }
    this.simRef = restored;
    this.outcomeSent = restored.outcome !== null;
    this.turns.clear();
    for (const [tick, cmds] of this.replayTurnLog) {
      if (tick >= restored.tick) this.turns.set(tick, cmds.slice());
    }
    this.relayRef?.start(this.simClockMs, restored.tick);
    if (!this.running) this.relayRef?.pause();
    const w = restored.world;
    const allChunks = Array.from({ length: w.chunkCount }, (_, i) => i);
    const p = terrainPayload(restored, allChunks);
    this.env.post({ type: "terrain", tick: restored.tick, ...p }, [
      p.chunks.buffer,
      p.heights.buffer,
      p.terrain.buffer,
      p.flags.buffer,
    ]);
    w.takeDirtyChunks();
    this.env.post({ type: "matchState", ...buildMatchState(restored) });
    this.publishFrame(restored, 0);
    this.env.post({
      type: "restored",
      tick: restored.tick,
      hash: restored.stateHash(),
      fastForwardTicks: restored.tick - startTick,
    });
    // Seeking back from the end has to wake the clock again.
    this.schedule(0);
  }

  private setRunning(running: boolean): void {
    if (running === this.running) return;
    this.advanceClock(this.env.now());
    this.running = running;
    const relay = this.relayRef;
    if (relay) {
      if (running) relay.resume(this.simClockMs);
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
    if (this.deferred) return; // the queued catch-up slice re-arms
    const at = this.env.now() + Math.max(0, ms);
    if (this.timer !== undefined && this.timerAt <= at) return;
    if (this.timer !== undefined) this.env.cancel(this.timer);
    this.timerAt = at;
    this.timer = this.env.wake(() => this.pump(), Math.max(0, ms));
  }

  private deferPump(): void {
    const { epoch } = this;
    const run = () => {
      if (epoch !== this.epoch) return;
      this.deferred = false;
      this.pump();
    };
    this.deferred = true;
    if (this.env.defer) this.env.defer(run);
    else this.env.wake(run, 0);
  }

  /**
   * True when a resume announced a turn (`catchUpTick`) far past the sim. It covers the turns still on their way, so
   * that the mode neither starts late nor drops out whenever the sim outruns the delivery.
   */
  private farFromResumeTarget(s: Sim): boolean {
    return this.catchUp !== null && this.catchUp.target - s.tick > CATCH_UP_BACKLOG;
  }

  /**
   * Catch-up mode starts past `CATCH_UP_BACKLOG` and ends only when nothing is left to run, so it cannot flap around
   * the threshold. Turns behind a gap do not count: they cannot be simulated until the missing one arrives.
   */
  private enterCatchUp(s: Sim): void {
    if (this.mode !== "lockstep" || this.catchingUp) return;
    // `behind` counts the whole backlog, so test the cheap necessary condition first.
    this.catchingUp =
      this.farFromResumeTarget(s) || (this.turns.has(s.tick + CATCH_UP_BACKLOG) && this.behind > CATCH_UP_BACKLOG);
  }

  /** One worker wake: pull due loopback turns, simulate up to the budget, publish, re-arm. */
  private pump(): void {
    this.timer = undefined;
    this.timerAt = Number.POSITIVE_INFINITY;
    const s = this.simRef;
    if (!s || this.replayDone(s)) return;
    const now = this.env.now();
    this.advanceClock(now);
    const relay = this.relayRef;
    if (relay && this.running) {
      for (const t of relay.advance(this.simClockMs)) {
        if (!this.isReplay || !this.turns.has(t.tick)) this.turns.set(t.tick, t.commands);
      }
    }

    let stepped = 0;
    let stepMs = 0;
    if (this.running) {
      this.enterCatchUp(s);
      const maxTicks = this.catchingUp ? Number.POSITIVE_INFINITY : this.maxTicksPerWake;
      while (stepped < maxTicks && !this.replayDone(s)) {
        const cmds = this.turns.get(s.tick);
        if (!cmds) break; // lockstep stall: waiting for the relay
        const stepTick = s.tick;
        this.turns.delete(stepTick);
        if (cmds.length > 0) {
          if (this.recordedTurns.length < MAX_RECORDED_TURNS) {
            this.recordedTurns.push({ tick: stepTick, commands: cmds.slice() });
          } else this.historyComplete = false;
        }
        const t0 = this.env.now();
        s.step(cmds);
        const t1 = this.env.now();
        stepMs = t1 - t0;
        if (!this.verifyReplayTick(s)) return;
        if (relay && this.aiDrivers.length > 0 && !s.outcome) {
          for (const ai of this.aiDrivers) {
            if (s.tick % ai.interval === ai.slot % ai.interval) {
              const botCmds = ai.drive(s);
              if (botCmds.length > 0) relay.submit(ai.slot, s.tick + this.delay, botCmds, now);
            }
          }
        }
        this.driveHostedBots(s);
        this.publishTick(s);
        stepped++;
        if (this.catchingUp && t1 - now >= CATCH_UP_SLICE_MS) break;
      }
    }
    if (stepped > 0) this.publishFrame(s, stepMs);
    // After the frame: the slice that drains the backlog is still history to whoever reads it.
    if (this.catchingUp && !this.turns.has(s.tick) && !this.farFromResumeTarget(s)) this.catchingUp = false;
    if (this.replayDone(s)) return;

    if (this.hidden && now >= this.nextHeartbeatAt) {
      this.heartbeat(now);
      this.nextHeartbeatAt = now + this.heartbeatMs;
    }

    // Re-arm: immediately while a backlog remains (yield first), else at the next due turn.
    let next = Number.POSITIVE_INFINITY;
    if (this.running && this.turns.has(s.tick)) {
      if (this.catchingUp) {
        this.deferPump();
        return;
      }
      next = 0;
    } else if (relay && this.running) {
      const elapsed = this.env.now() - this.lastPumpNow;
      next = (relay.nextTurnAt - this.simClockMs) / this.speedMultiplier - elapsed;
    }
    if (this.hidden) next = Math.min(next, this.nextHeartbeatAt - this.env.now());
    if (next !== Number.POSITIVE_INFINITY) this.schedule(next);
  }

  /** Per-tick outputs: checkpoint hash and events (the network and UI need every one). */
  private publishTick(s: Sim): void {
    if (s.tick % HASH_INTERVAL_TICKS === 0) {
      const h = s.stateHash();
      this.recordedCheckpoints.push({ tick: s.tick, hash: h });
      this.lastRecordedCheckpointTick = s.tick;
      this.env.post({ type: "hash", tick: s.tick, hash: h });
    }
    // Skipped during catch-up, serialization and all: a later tick's capture serves the same purpose.
    if (!this.catchingUp && s.tick > 0 && s.tick % SNAPSHOT_STATE_INTERVAL_TICKS === 0) {
      const bytes = serializeSimState(s);
      const hash = s.stateHash();
      this.stateSnapshots.push({ tick: s.tick, hash, bytes });
      if (this.stateSnapshots.length > 2) this.stateSnapshots.shift();
      if (this.isReplay) this.cacheReplaySnapshot(s);
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
      this.env.post({ type: "stateSnapshot", tick: s.tick, hash, snapshot: buf, automatic: true }, [buf]);
    }
    if (this.pendingCaptures.delete(s.tick)) {
      const kept = this.stateSnapshots.at(-1);
      if (kept?.tick === s.tick) this.postCheckpoint(kept.tick, kept.hash, kept.bytes);
      else this.postCheckpoint(s.tick, s.stateHash(), serializeSimState(s));
    }
    this.reportCaughtUp(s);
    // Old events would replay their sounds, effects and telemetry.
    if (!this.catchingUp && s.events.length > 0) this.env.post({ type: "events", tick: s.tick, events: s.events });
    if (s.outcome && !this.outcomeSent) {
      this.outcomeSent = true;
      this.postMatchState(s);
      const { winnerTeam, reason } = s.outcome;
      this.env.post({ type: "matchResult", tick: s.tick, winnerTeam, reason, hash: s.stateHash() });
    }
  }

  private postMatchState(s: Sim): void {
    const history = this.catchingUp ? { catchingUp: true } : {};
    this.env.post({ type: "matchState", ...buildMatchState(s), ...history });
  }

  /** Posts the local team's visibility when it differs from the last post. Read-only on the sim. */
  private publishFog(s: Sim): void {
    const { vis, players } = s;
    const team = players.team[this.localPlayer];
    if (this.viewAll || !vis.enabled || this.localPlayer >= s.config.players || team >= vis.teams) return;
    const from = team * vis.words;
    const visible = vis.visible.subarray(from, from + vis.words);
    const explored = vis.explored.subarray(from, from + vis.words);
    const last = this.sentFog;
    if (last && sameWords(last.visible, visible) && sameWords(last.explored, explored)) return;
    this.sentFog = { visible: visible.slice(), explored: explored.slice() };
    let allies = 0;
    for (let p = 0; p < s.config.players; p++) if (players.team[p] === team) allies |= 1 << p;
    const msg = { type: "fog" as const, tick: s.tick, allies, visible: visible.slice(), explored: explored.slice() };
    this.env.post(msg, [msg.visible.buffer, msg.explored.buffer]);
  }

  /** Per-wake outputs: dirty terrain since the last wake and the newest render snapshot. */
  private publishFrame(s: Sim, stepMs: number): void {
    this.publishFog(s);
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
    // Every catch-up frame carries it: a slice may end on any tick, and no later one may follow.
    if ((this.catchingUp || s.tick % MATCH_STATE_INTERVAL_TICKS === 0) && !s.outcome) this.postMatchState(s);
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
    if (!buffer) {
      // The main thread still holds all MAX_TRANSFER_BUFFERS buffers; it keeps the latest one.
      this.frameOwed ||= this.catchingUp;
      return;
    }
    this.frameOwed = false;
    writeSnapshot(s, new Int32Array(buffer), hash);
    this.env.post({ type: "snapshot", tick: s.tick, buffer, stepMs, behind }, [buffer]);
  }
}

function sameWords(a: Uint32Array, b: Uint32Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Drops entries at or after `tick` from a tick-ordered list. */
function truncate(list: { tick: number }[], tick: number): void {
  while (list.length > 0 && (list.at(-1)?.tick ?? 0) >= tick) list.pop();
}

function copyBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function spawnBenchUnits300(s: Sim): void {
  const c = s.content;
  const e = s.world.entities;
  const midX = (s.world.width * 65536) | 0;
  const midY = (s.world.height * 65536) | 0;
  const nPlayers = Math.min(2, s.config.players);
  for (let i = 0; i < 300; i++) {
    const p = i % nPlayers;
    const u = Math.max(0, c.unitForRole(s.players.faction[p], i % 5 === 0 ? "mainTank" : "starterInfantry"));
    const idx = (i / nPlayers) | 0;
    const col = idx % 25;
    const row = (idx / 25) | 0;
    // Keep opposing players separated by 80 m (> 3x max weapon range) so both team colors stay alive while moving.
    const bandY = p === 0 ? -42 : 42;
    const x = (midX + (col - 12) * 3 * 65536) | 0;
    const y = (midY + (bandY + (row - 3) * 3) * 65536) | 0;
    const id = s.spawnUnit(u, p, x, y);
    if (id === NO_ENTITY) break;
    s.players.popUsed[p] += c.uPop[u];
    e.moving[id] = 1;
    e.targetX[id] = (midX + (p === 0 ? 36 : -36) * 65536) | 0;
    e.targetY[id] = y;
  }
}

function buildMatchState(s: Sim): MatchStatePayload {
  const c = s.content;
  const P = s.players;
  const e = s.world.entities;
  const bDefs = c.source.buildings;
  const uDefs = c.units;

  const players: MatchStatePlayer[] = [];
  for (let p = 0; p < s.config.players; p++) {
    const li = P.leader[p];
    const leader = li >= 0 && li < c.leaders.length ? c.leaders[li].id : "";
    players.push({
      slot: p,
      team: P.team[p],
      faction: P.faction[p],
      leader,
      supply: Math.floor(s.world.supply[p] / 65536),
      power: P.power[p],
      popUsed: P.popUsed[p],
      popCap: s.popCapOf(p),
      tier: P.tier[p],
      upgradeLeft: P.upgradeLeft[p],
      lp: P.lp[p],
      ce: Math.floor(P.ce[p] / 65536),
      cooldownUntil: [
        P.cooldownUntil[p * 4],
        P.cooldownUntil[p * 4 + 1],
        P.cooldownUntil[p * 4 + 2],
        P.cooldownUntil[p * 4 + 3],
      ],
      eliminated: P.eliminated[p] !== 0,
      aiControlled: P.aiControlled[p] !== 0,
    });
  }

  const hubs: MatchStateHub[] = [];
  for (let id = 0; id < e.highWater; id++) {
    if (!e.alive[id] || e.type[id] !== EntityType.Hub) continue;
    const sockets: MatchStateSocket[] = [];
    for (let slot = 0; slot < SLOTS_PER_HUB; slot++) {
      const occ = s.sockets[id * SLOTS_PER_HUB + slot];
      if (occ === NO_ENTITY || !e.alive[occ]) {
        sockets.push({ slot, entityId: NO_ENTITY, buildingId: null, buildLeft: 0, prodQueue: [], prodProgress: 0 });
        continue;
      }
      const bIdx = e.def[occ];
      const buildingId = bIdx < bDefs.length ? bDefs[bIdx].id : null;
      const prodQueue: string[] = [];
      const qLen = e.prodLen[occ];
      for (let k = 0; k < qLen; k++) {
        const uIdx = e.prodQueue[occ * PROD_QUEUE_MAX + k];
        if (uIdx < uDefs.length) prodQueue.push(uDefs[uIdx].id);
      }
      sockets.push({
        slot,
        entityId: occ,
        buildingId,
        buildLeft: e.buildLeft[occ],
        prodQueue,
        prodProgress: e.prodProgress[occ],
      });
    }
    hubs.push({
      id,
      owner: e.owner[id],
      x: e.posX[id] / 65536,
      y: e.posY[id] / 65536,
      hp: e.hp[id],
      maxHp: e.maxHp[id],
      buildLeft: e.buildLeft[id],
      sockets,
    });
  }

  const captureTicks = Math.max(1, c.tuning.captureTicks);
  const controlPoints: MatchStateControlPoint[] = [];
  for (let i = 0; i < s.cpX.length; i++) {
    controlPoints.push({
      index: i,
      x: s.cpX[i] / 65536,
      y: s.cpY[i] / 65536,
      radius: s.cpR[i] / 65536,
      ownerTeam: s.cpOwner[i],
      capTeam: s.cpCapTeam[i],
      progressPct: Math.min(100, Math.round((s.cpProgress[i] / captureTicks) * 100)),
    });
  }

  const pendingPowers: MatchStatePendingPower[] = [];
  for (let i = 0; i < s.peCount; i++) {
    const due = s.peTick[i];
    if (due < s.tick) continue;
    const pi = s.pePower[i];
    if (pi < 0 || pi >= c.powers.length) continue;
    const pw = c.powers[pi];
    const li = pw.leader;
    const leaderId = li >= 0 && li < c.leaders.length ? c.leaders[li].id : "";
    const cx = s.peCoords[i * 4];
    const cy = s.peCoords[i * 4 + 1];
    const eff = pw.effects[s.peEffect[i]];
    const shape = eff && "shape" in eff ? eff.shape : undefined;
    const radiusM =
      shape && "radiusM" in shape ? shape.radiusM : shape && "widthM" in shape ? Math.max(8, shape.widthM / 2) : 10;
    const p = s.pePlayer[i];
    pendingPowers.push({
      powerId: pw.def.id,
      leaderId,
      player: p,
      team: p < P.team.length ? P.team[p] : 0,
      cx,
      cy,
      x: cx * 2 + 1,
      y: cy * 2 + 1,
      radiusM,
      remainingTicks: due - s.tick,
      totalTicks: Math.max(1, pw.telegraph + (eff?.delayTicks ?? 0)),
    });
  }

  const pads: MatchStatePad[] = [];
  for (let i = 0; i < s.padX.length; i++) {
    pads.push({
      index: i,
      x: s.padX[i] * 2 + 1,
      y: s.padY[i] * 2 + 1,
      hubId: s.padHub[i],
    });
  }

  let activeDisaster: MatchStateDisaster | null = null;
  const ds = s.disasters;
  if (ds.phase !== DisasterPhase.Idle && ds.activeIndex >= 0 && ds.activeIndex < c.disasters.length) {
    const d = c.disasters[ds.activeIndex];
    const totalTicks = Math.max(1, ds.phase === DisasterPhase.Warning ? d.warningTicks : d.durationTicks);
    activeDisaster = {
      disasterId: d.def.id,
      name: d.def.name,
      phase: ds.phase === DisasterPhase.Warning ? "warning" : "active",
      cx: ds.cx,
      cy: ds.cy,
      x: ds.cx * 2 + 1,
      y: ds.cy * 2 + 1,
      radiusM: disasterRadiusM(d),
      remainingTicks: Math.max(0, ds.phaseUntil - s.tick),
      totalTicks,
    };
  }

  return {
    tick: s.tick,
    holdSince: Array.from(s.holdSince),
    outcome: s.outcome ? { winnerTeam: s.outcome.winnerTeam, reason: s.outcome.reason, tick: s.outcome.tick } : null,
    players,
    hubs,
    controlPoints,
    pendingPowers,
    pads,
    activeDisaster,
  };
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
declare const MessageChannel: new () => {
  port1: { onmessage: (() => void) | null };
  port2: { postMessage(msg: null): void };
};

// Only bind when actually running as a worker (tests import `SimHost` in Node).
if (typeof self !== "undefined" && self && typeof self.postMessage === "function") {
  const scope = self;
  const channel = new MessageChannel();
  const queued: (() => void)[] = [];
  channel.port1.onmessage = () => queued.shift()?.();
  const host = new SimHost({
    now: () => performance.now(),
    wake: (fn, ms) => setTimeout(fn, ms),
    cancel: (h) => clearTimeout(h as number),
    defer: (fn) => {
      queued.push(fn);
      channel.port2.postMessage(null);
    },
    post: (msg, transfer = []) => scope.postMessage(msg, transfer),
  });
  scope.onmessage = (ev) => host.handle(ev.data);
}
