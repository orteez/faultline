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
  type AiPlayerSpec,
  CHUNK,
  CHUNK_CELLS,
  claimShared,
  type FromWorker,
  type HostOptions,
  initShared,
  type MatchEndReason,
  type MatchStatePayload,
  type RecordedCheckpoint,
  type RecordedTurn,
  type ReplayDataPayload,
  SHARED_SNAPSHOT_BYTES,
  type SimConfig,
  type SimEvent,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  type ToWorker,
  type WorkerMode,
} from "@faultline/sim";
import { CatchUpTracker } from "./catch-up.ts";
import { FogView } from "./render/fog-view.ts";

const DEFAULT_INPUT_DELAY_TICKS = 3;
/** A resume's history goes to the worker this many turns a message. */
export const TURN_BATCH = 256;

export interface DesyncDump {
  desyncTick: number;
  tick: number;
  hash: number;
  sectionHashes: Record<string, number>;
  state: Uint8Array;
  lastSnapshot: Uint8Array | null;
}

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
  /** Optional injected worker instance (used by unit tests). */
  worker?: Worker;
  /** Force the transferable double-buffer path even when crossOriginIsolated (used by tests). */
  forceTransfer?: boolean;
  /** Optional local-mode AI players driven deterministically inside the worker. */
  aiPlayers?: AiPlayerSpec[];
  /** Optional benchmark scene setup (worker host only; zero SIM_VERSION change). */
  benchScene?: "units300";
  /** Spectator or replay viewer: see everything in a fog match. */
  viewAll?: boolean;
  /** Optional biome metadata passed through to the worker init message. */
  biome?: string;
  /** Optional recorded replay turns for deterministic in-browser playback (ADR-0014). */
  replayTurns?: RecordedTurn[];
  /** Recorded state hashes the worker checks during playback (ADR-0027 §4). */
  replayCheckpoints?: RecordedCheckpoint[];
  /** Playback stops here. */
  replayEndTick?: number;
}

export interface ReplayMismatch {
  tick: number;
  expected: number;
  actual: number;
}

/** Separate from `SimClient` so that a match can fetch the worker script before it has a config. */
export function createSimWorker(): Worker {
  return new Worker(new URL("./sim.worker.ts", import.meta.url), { type: "module", name: "faultline-sim" });
}

export class SimClient {
  readonly worker: Worker;
  info: WorldInfo | null = null;
  /** The local team's fog of war; sees everything until the worker says otherwise. */
  readonly fog = new FogView();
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
  /** Latest checkpoint hash emitted by the worker. */
  lastHash = 0;
  lastHashTick = -1;
  readonly hashes = new Map<number, number>();
  /** Bridge receive-side cost metrics (ms). */
  lastBridgeMs = 0;
  maxBridgeMs = 0;
  bridgeSamples = 0;
  /** While `active`, the sim is running history and the world is not to be drawn. */
  readonly catchUp = new CatchUpTracker();
  /** The worker reported an error. `fatal`: the sim will not go on unless it is rebuilt (ADR-0036 §3). */
  onError: (message: string, fatal: boolean) => void = () => {};
  /** Latest structured match state (resources, sockets, control points, powers, outcome). */
  matchState: MatchStatePayload | null = null;

  /** Set when replay playback left the recorded timeline and stopped. */
  replayMismatch: ReplayMismatch | null = null;
  onReplayMismatch: (mismatch: ReplayMismatch) => void = () => {};
  onTerrain: (chunks: number[]) => void = () => {};
  onEvents: (events: SimEvent[], tick: number) => void = () => {};
  onReady: (info: WorldInfo) => void = () => {};
  onHash: (tick: number, hash: number) => void = () => {};
  onMatchState: (state: MatchStatePayload) => void = () => {};
  /** A hosted bot's commands (ADR-0032), to submit to the relay. */
  onBotCommands: (batch: { slot: number; targetTick: number; commands: Command[] }) => void = () => {};
  /** Worker heartbeat: every `heartbeatMs` while hidden (`away`), once more on return. */
  onHeartbeat: (beat: { tick: number; away: boolean; behind: number }) => void = () => {};
  /** Emitted when a full `FLS1` snapshot is captured (automatic every 600 ticks or requested). */
  onStateSnapshot: (snap: { tick: number; hash: number; snapshot: Uint8Array; automatic: boolean }) => void = () => {};

  /** A `rebuild` or `restoreState` was applied. */
  onRestored: (res: { tick: number; hash: number }) => void = () => {};
  /** The sim reached a `rebuild`'s `catchUpTick`. */
  onCaughtUp: (res: { tick: number; hash: number }) => void = () => {};
  /** Answer to `requestDesyncDump`. */
  onDesyncDump: (dump: DesyncDump) => void = () => {};
  /** The match outcome, once, as the sim first reaches it. */
  onMatchResult: (result: { tick: number; winnerTeam: number; reason: MatchEndReason; hash: number }) => void =
    () => {};

  /** Turns below this tick are a resume's history: all of them are on the way, so they can wait for each other. */
  private historyUntil = 0;
  private batch: RecordedTurn[] = [];
  /** `rebuild`s posted and not yet `restored`. */
  private rebuilds = 0;

  private readonly sab: SharedArrayBuffer | undefined;
  private prevBuf: ArrayBuffer | null = null;
  private curBuf: ArrayBuffer | null = null;
  private readonly onVisibilityChange: (() => void) | null = null;
  private readonly replayResolvers: ((data: ReplayDataPayload) => void)[] = [];
  private readonly snapshotResolvers: ((snap: { tick: number; hash: number; snapshot: Uint8Array }) => void)[] = [];
  private readonly restoreResolvers: ((res: { tick: number; hash: number; fastForwardTicks: number }) => void)[] = [];

  private wantsRunning = true;
  private readonly holds = new Set<string>();

  constructor(config: SimConfig, localPlayer: number, opts: SimClientOptions = {}) {
    this.worker = opts.worker ?? createSimWorker();
    const useSab = !opts.forceTransfer && Boolean(globalThis.crossOriginIsolated);
    this.sab = useSab ? new SharedArrayBuffer(SHARED_SNAPSHOT_BYTES) : undefined;
    if (this.sab) initShared(this.sab);
    this.inputDelayTicks = opts.inputDelayTicks ?? DEFAULT_INPUT_DELAY_TICKS;
    this.worker.onmessage = (ev: MessageEvent<FromWorker>) => this.handle(ev.data);
    this.worker.onerror = (ev) => this.onError(ev.message || "The simulation stopped.", true);
    this.post({
      type: "init",
      config,
      mode: opts.mode ?? "local",
      localPlayer,
      inputDelayTicks: this.inputDelayTicks,
      sab: this.sab,
      host: opts.host,
      aiPlayers: opts.aiPlayers,
      benchScene: opts.benchScene,
      biome: opts.biome,
      viewAll: opts.viewAll,
      replayTurns: opts.replayTurns,
      replayCheckpoints: opts.replayCheckpoints,
      replayEndTick: opts.replayEndTick,
    });
    if (typeof document !== "undefined") {
      const sync = () => this.post({ type: "visibility", hidden: document.visibilityState === "hidden" });
      this.onVisibilityChange = sync;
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

  /** Lockstep mode: run a bot for the match, or stop (null: every bot). */
  botHost(slot: number, bot: string): void {
    this.post({ type: "botHost", slot, bot });
  }

  botHostEnd(slot: number | null): void {
    this.post({ type: "botHostEnd", slot });
  }

  /** Input delay for later submits (settings, or the relay's adaptive hint). */
  setInputDelay(ticks: number): void {
    this.inputDelayTicks = ticks;
    this.post({ type: "inputDelay", ticks });
  }

  /** Lockstep mode: hand a relay TURN to the worker. */
  turn(tick: number, commands: Command[]): void {
    if (tick >= this.historyUntil) {
      this.post({ type: "turn", tick, commands });
      return;
    }
    this.batch.push({ tick, commands });
    if (this.batch.length >= TURN_BATCH || tick === this.historyUntil - 1) this.flushTurns();
  }

  /** Explicit pause or play. Hiding the tab does NOT pause: the sim keeps running (FL-035). */
  setRunning(running: boolean): void {
    this.wantsRunning = running;
    this.postRunning();
  }

  /**
   * Keeps the sim paused while `reason` holds it (an open menu). Letting go goes back to what `setRunning` last asked
   * for, so a match that was paused stays paused.
   */
  setHold(reason: string, held: boolean): void {
    if (held) this.holds.add(reason);
    else this.holds.delete(reason);
    this.postRunning();
  }

  private postRunning(): void {
    this.post({ type: "setRunning", running: this.wantsRunning && this.holds.size === 0 });
  }

  /** Scales local-mode loopback clock speed (0.5..4) for vs-AI and replay playback. */
  setSpeed(multiplier: number): void {
    this.post({ type: "setSpeed", multiplier });
  }

  /** Seeks a running local replay to `targetTick` via indexed `FLS1` snapshots (ADR-0014 §4). */
  seekReplay(targetTick: number): Promise<{ tick: number; hash: number; fastForwardTicks: number }> {
    return new Promise((resolve) => {
      this.restoreResolvers.push(resolve);
      this.post({ type: "seekReplay", targetTick });
    });
  }

  /** Requests a snapshot of recorded turns and checkpoints from the sim worker. */
  exportReplay(): Promise<ReplayDataPayload> {
    return new Promise<ReplayDataPayload>((resolve) => {
      this.replayResolvers.push(resolve);
      this.post({ type: "exportReplay" });
    });
  }

  /** Requests a full `FLS1` state snapshot from the sim worker. */
  captureState(): Promise<{ tick: number; hash: number; snapshot: Uint8Array }> {
    return new Promise((resolve) => {
      this.snapshotResolvers.push(resolve);
      this.post({ type: "captureState" });
    });
  }

  /** Restores a full `FLS1` snapshot in the worker and fast-forwards through missed turns. */
  restoreState(
    snapshot: Uint8Array,
    fastForwardTurns?: RecordedTurn[],
  ): Promise<{ tick: number; hash: number; fastForwardTicks: number }> {
    const copy = snapshot.buffer.slice(snapshot.byteOffset, snapshot.byteOffset + snapshot.byteLength) as ArrayBuffer;
    return new Promise((resolve) => {
      this.restoreResolvers.push(resolve);
      this.post({ type: "restoreState", snapshot: copy, fastForwardTurns }, [copy]);
    });
  }

  /**
   * Replaces the simulation with tick 0 of the match, for a `resumeState`. Turns handed to `turn` afterwards apply on
   * top, and `onCaughtUp` fires once they reach `catchUpTick`. It takes no state: none from the network may be
   * loaded (ADR-0034).
   */
  rebuild(catchUpTick?: number): void {
    this.catchUp.begin(catchUpTick ?? 0);
    this.rebuilds++;
    this.forgetHashes();
    this.post({ type: "restoreState", snapshot: null, catchUpTick });
    this.historyUntil = catchUpTick ?? 0;
  }

  /** Tick 0 is the same in every sim of the match, and is not reported again. */
  private forgetHashes(): void {
    for (const tick of this.hashes.keys()) if (tick > 0) this.hashes.delete(tick);
  }

  /** Asks for desync diagnostics (answered via `onDesyncDump`). */
  requestDesyncDump(tick: number): void {
    this.post({ type: "desyncDump", tick });
  }

  /**
   * Polls the lock-free triple-buffered SAB for a newly published snapshot without waiting
   * for a `postMessage` notification. Returns true when a fresh snapshot was claimed.
   */
  pollShared(): boolean {
    if (!this.sab) return false;
    const t0 = performance.now();
    const claimed = claimShared(this.sab);
    if (!claimed) return false;
    const words = SNAPSHOT_HEADER + (claimed.view[1] ?? 0) * SNAPSHOT_STRIDE;
    this.pushSnapshot((into) => into.set(claimed.view.subarray(0, words)));
    this.catchUp.snapshot(this.cur[0] ?? 0);
    this.recordBridgeCost(performance.now() - t0);
    return true;
  }

  dispose(): void {
    if (this.onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.worker.terminate();
  }

  private recordBridgeCost(ms: number): void {
    this.lastBridgeMs = ms;
    if (ms > this.maxBridgeMs) this.maxBridgeMs = ms;
    this.bridgeSamples++;
  }

  private flushTurns(): void {
    if (this.batch.length === 0) return;
    this.worker.postMessage({ type: "turns", turns: this.batch.splice(0) } satisfies ToWorker);
  }

  private post(msg: ToWorker, transfer: Transferable[] = []): void {
    // Nothing overtakes a turn still waiting for its batch.
    this.flushTurns();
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
        this.fog.resize(msg.width, msg.height);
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
      case "botCommands":
        this.onBotCommands(msg);
        return;
      case "fog":
        this.fog.apply(msg);
        return;
      case "snapshot": {
        this.lastStepMs = msg.stepMs;
        this.behindTicks = msg.behind;
        const buffer = msg.buffer;
        if (buffer) {
          const t0 = performance.now();
          const view = new Int32Array(buffer);
          if (!this.hasSnapshot) {
            // Copy first snapshot into local `prev` so `prev` and `cur` never alias a detachable buffer.
            const words = SNAPSHOT_HEADER + (view[1] ?? 0) * SNAPSHOT_STRIDE;
            this.prev.set(view.subarray(0, words));
            this.curBuf = buffer;
            this.cur = view;
            this.hasSnapshot = true;
            this.curTime = performance.now();
          } else {
            const toRelease = this.prevBuf;
            this.prevBuf = this.curBuf;
            this.prev = this.cur;
            this.curBuf = buffer;
            this.cur = view;
            this.curTime = performance.now();
            if (toRelease) this.post({ type: "release", buffer: toRelease }, [toRelease]);
          }
          this.recordBridgeCost(performance.now() - t0);
          this.catchUp.snapshot(view[0] ?? 0);
        } else if (this.sab) {
          this.pollShared();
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
        this.onEvents(msg.events, msg.tick);
        return;
      case "hash":
        this.lastHashTick = msg.tick;
        this.lastHash = msg.hash;
        this.hashes.set(msg.tick, msg.hash);
        this.onHash(msg.tick, msg.hash);
        return;
      case "matchState": {
        const { type: _type, ...state } = msg;
        this.matchState = state;
        if (state.catchingUp) this.catchUp.history(state.tick, this.behindTicks);
        this.onMatchState(state);
        return;
      }
      case "replayData": {
        const { type: _type, ...payload } = msg;
        for (const resolve of this.replayResolvers.splice(0)) resolve(payload);
        return;
      }
      case "replayMismatch": {
        const { type: _type, ...mismatch } = msg;
        this.replayMismatch = mismatch;
        this.onReplayMismatch(mismatch);
        return;
      }
      case "stateSnapshot": {
        const bytes = new Uint8Array(msg.snapshot);
        this.onStateSnapshot({ tick: msg.tick, hash: msg.hash, snapshot: bytes, automatic: msg.automatic });
        if (!msg.automatic) {
          const resolve = this.snapshotResolvers.shift();
          resolve?.({ tick: msg.tick, hash: msg.hash, snapshot: bytes });
        }
        return;
      }
      case "historyEnd":
        this.catchUp.historyEnd(msg.tick);
        return;
      case "caughtUp":
        this.catchUp.caughtUp();
        this.onCaughtUp({ tick: msg.tick, hash: msg.hash });
        return;
      case "desyncDump": {
        const { type: _type, state, lastSnapshot, ...rest } = msg;
        this.onDesyncDump({
          ...rest,
          state: new Uint8Array(state),
          lastSnapshot: lastSnapshot ? new Uint8Array(lastSnapshot) : null,
        });
        return;
      }
      case "matchResult": {
        const { type: _type, ...result } = msg;
        this.onMatchResult(result);
        return;
      }
      case "restored": {
        if (this.rebuilds > 0) {
          this.rebuilds--;
          // The replaced sim's last hashes may have arrived since `rebuild`.
          this.forgetHashes();
        }
        this.catchUp.restored(msg.tick);
        this.onRestored({ tick: msg.tick, hash: msg.hash });
        for (const resolve of this.restoreResolvers.splice(0)) {
          resolve({ tick: msg.tick, hash: msg.hash, fastForwardTicks: msg.fastForwardTicks });
        }
        return;
      }
      case "heartbeat":
        this.onHeartbeat({ tick: msg.tick, away: msg.away, behind: msg.behind });
        return;
      case "rejected":
        console.warn("[sim] input rejected by relay:", msg.reason, `(${msg.commands} commands)`);
        return;
      case "error": {
        console.error("[sim worker]", msg.message);
        const fatal = this.rebuilds > 0;
        this.rebuilds = 0;
        this.onError(msg.message, fatal);
        return;
      }
    }
  }
}
