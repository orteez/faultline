/**
 * Glue between the relay and the sim worker for one online match (ADR-0029, ADR-0030).
 *
 * The relay connects before the sim can be built (the descriptor arrives in `welcome`), so everything that needs the
 * sim is queued, in arrival order, until `attach`.
 */
import type {
  Command,
  DesyncControlMessage,
  MatchEndControlMessage,
  QuickPingControlMessage,
  ResumeStateControlMessage,
  TurnPacket,
} from "@faultline/protocol";
import { HASH_INTERVAL_TICKS } from "@faultline/sim";
import type { DesyncDump, SimClient } from "../sim-client.ts";
import { type ApiClient, isServerBusy } from "./api-client.ts";
import { QuietPlayers } from "./quiet-players.ts";
import {
  buildDesyncReport,
  bytesToBase64,
  type DesyncReport,
  type RelayClient,
  type RelayClientHandlers,
} from "./relay-client.ts";

export type SessionSim = Pick<
  SimClient,
  | "turn"
  | "setInputDelay"
  | "botHost"
  | "botHostEnd"
  | "onBotCommands"
  | "rebuild"
  | "requestDesyncDump"
  | "matchState"
  | "hashes"
  | "onHash"
  | "onHeartbeat"
  | "onRestored"
  | "onCaughtUp"
  | "onDesyncDump"
  | "onMatchResult"
>;

export interface SessionContext {
  localPlayer: number;
  isSpectator: boolean;
  matchId: string;
  simVersion: number;
  contentVersion: number;
  seed: number;
  api: Pick<ApiClient, "submitDesync">;
}

/** Non-empty turns kept for a desync report. */
const REPORT_TURN_WINDOW_TICKS = 1200;
/** The api refuses larger reports (2 MiB), so big states are left out. */
const MAX_REPORT_CHARS = 2_000_000;
const MAX_HAND_BACK_RETRIES = 5;
const REHASH_WINDOW_TICKS = 200;

export function matchEndMessage(end: MatchEndControlMessage): string {
  switch (end.reason) {
    case "result":
      return end.winnerTeam < 0 ? "Match over — draw." : `Match over — team ${end.winnerTeam + 1} wins.`;
    case "unresolved":
      return "Match ended — players reported different results.";
    case "abandoned":
      return "Match ended — abandoned.";
    case "desync":
      return "Match ended — the games went out of sync (no contest).";
    case "time_limit":
      return "Match ended — time limit reached.";
    case "relay_shutdown":
      return "Match ended — the server is restarting.";
  }
}

export class OnlineSession {
  /** Checkpoint of an unresolved desync, for the HUD banner. */
  desyncTick: number | null = null;
  matchEnd: MatchEndControlMessage | null = null;
  /** `currentTurn` of the last `resumeState`: the sim is behind the match until it gets there. */
  resumeTarget = 0;
  /** Set when the relay refuses us, including `setup_mismatch` after `welcome`. */
  rejectText: string | null = null;
  lastReport: DesyncReport | null = null;
  /** Players the relay reports silent (ADR-0038). */
  readonly quiet: QuietPlayers;
  onQuickPing: ((msg: QuickPingControlMessage) => void) | null = null;

  private relay: RelayClient | null = null;
  private sim: SessionSim | null = null;
  private context: SessionContext | null = null;
  private readonly queued: ((sim: SessionSim) => void)[] = [];
  private readonly quickPings: QuickPingControlMessage[] = [];
  private turns: { tick: number; commands: Command[] }[] = [];
  private desyncHashes: DesyncControlMessage["hashes"] = [];
  /** A `resumeState` rebuild is under way. */
  private rebuilding = false;
  /** Set after `caughtUp` while the AI may still hold our slot. */
  private handBack: { tick: number; hash: number; previous: number | null; retries: number } | null = null;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(opts: { setTimer?: (fn: () => void, ms: number) => unknown; now?: () => number } = {}) {
    this.quiet = new QuietPlayers(opts.now);
    this.setTimer = opts.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  }

  handlers(): Partial<RelayClientHandlers> {
    return {
      onTurn: (turn) => this.onTurn(turn),
      onInputDelay: (msg) => this.run((sim) => sim.setInputDelay(msg.ticks)),
      onResume: (meta) => this.onResume(meta),
      onKeep: (meta, from) => this.onKeep(meta, from),
      onDesync: (msg) => {
        // The relay tells everyone, but a player in the strict majority stays in sync and gets no resync to
        // clear a banner (ADR-0029 §8). They still report.
        const mine = msg.hashes.find((h) => h.playerId === this.context?.localPlayer)?.hash;
        const inMajority =
          mine !== undefined && 2 * msg.hashes.filter((h) => h.hash === mine).length > msg.hashes.length;
        if (!inMajority) this.desyncTick = msg.tick;
        this.desyncHashes = msg.hashes;
        // Queued ahead of any resync, so the dump describes the diverged state.
        this.run((sim) => sim.requestDesyncDump(msg.tick));
      },
      onMatchEnd: (msg) => {
        this.matchEnd = msg;
      },
      onBotHost: (msg) => this.run((sim) => sim.botHost(msg.slot, msg.bot)),
      onBotHostEnd: (slot) => this.run((sim) => sim.botHostEnd(slot)),
      onReject: (_msg, friendly) => {
        this.rejectText = friendly;
      },
      onPlayerQuiet: (msg) => this.quiet.notice(msg),
      onQuickPing: (msg) => {
        if (this.onQuickPing) this.onQuickPing(msg);
        else this.quickPings.push(msg);
      },
    };
  }

  /** Delivers pings that arrived before the HUD existed. */
  listenQuickPings(fn: (msg: QuickPingControlMessage) => void): void {
    this.onQuickPing = fn;
    for (const msg of this.quickPings.splice(0)) fn(msg);
  }

  attach(sim: SessionSim, relay: RelayClient, context: SessionContext): void {
    this.sim = sim;
    this.relay = relay;
    this.context = context;
    const player = !context.isSpectator;
    sim.onHash = (tick, hash) => {
      if (!player) return;
      relay.sendHash(tick, hash);
      this.retryHandBack(tick, hash);
    };
    sim.onBotCommands = (batch) => {
      if (player) relay.submit(batch.targetTick, batch.commands);
    };
    sim.onHeartbeat = () => {
      relay.sendHeartbeat();
    };
    sim.onRestored = () => {
      // A rebuild from an unprompted `resumeState` puts us back on the agreed timeline.
      if (this.rebuilding) this.desyncTick = null;
      this.rebuilding = false;
    };
    sim.onCaughtUp = ({ tick, hash }) => {
      if (!player) return;
      relay.sendCaughtUp(tick, hash);
      this.handBack = { tick, hash, previous: null, retries: 0 };
    };
    sim.onMatchResult = (result) => {
      if (player) relay.sendMatchResult(result);
    };
    sim.onDesyncDump = (dump) => this.report(dump);
    // The worker may have published the tick-0 hash before we were listening.
    const setup = sim.hashes.get(0);
    if (player && setup !== undefined) relay.sendHash(0, setup);
    for (const action of this.queued.splice(0)) action(sim);
  }

  private run(action: (sim: SessionSim) => void): void {
    if (this.sim) action(this.sim);
    else this.queued.push(action);
  }

  private onTurn(turn: TurnPacket): void {
    if (turn.commands.length > 0) {
      this.turns.push({ tick: turn.tick, commands: turn.commands });
      while ((this.turns[0]?.tick ?? turn.tick) < turn.tick - REPORT_TURN_WINDOW_TICKS) this.turns.shift();
    }
    this.run((sim) => sim.turn(turn.tick, turn.commands));
  }

  /**
   * The match is rebuilt from tick 0 and the relay's turns; state from the network is never loaded (ADR-0034). A
   * relay from before that decision sends a snapshot: refusing it makes it fall back, finally to tick 0.
   */
  private onResume(meta: ResumeStateControlMessage): void {
    if (meta.data === null) this.resumeTarget = meta.currentTurn;
    this.run((sim) => {
      if (meta.data !== null) {
        this.relay?.sendSnapshotRejected(meta.tick, meta.hash);
        return;
      }
      this.rebuilding = true;
      this.handBack = null;
      // Spectators take the target too, so that they also catch up without replaying old events.
      sim.rebuild(meta.currentTurn);
    });
  }

  /**
   * The sim goes on with the turns from `from`. Hashes computed or in flight around the drop may be lost, so the
   * recent ones are sent again (ADR-0036 §2).
   */
  private onKeep(meta: ResumeStateControlMessage, from: number): void {
    this.resumeTarget = meta.currentTurn;
    this.run((sim) => {
      this.handBack = null;
      if (this.context?.isSpectator) return;
      for (const [tick, hash] of sim.hashes) {
        if (tick > 0 && tick >= from - REHASH_WINDOW_TICKS && tick <= from) this.relay?.sendHash(tick, hash);
      }
    });
  }

  /**
   * The relay returns the slot only for a `caughtUp` hash it has judged. If the first one arrived before the other
   * players' hashes did, repeat with an older checkpoint until the AI lets go.
   */
  private retryHandBack(tick: number, hash: number): void {
    const pending = this.handBack;
    if (!pending || tick <= pending.tick || tick % HASH_INTERVAL_TICKS !== 0) return;
    const me = this.sim?.matchState?.players.find((p) => p.slot === this.context?.localPlayer);
    if (!me?.aiControlled || pending.retries >= MAX_HAND_BACK_RETRIES) {
      this.handBack = null;
      return;
    }
    if (pending.previous !== null) {
      this.relay?.sendCaughtUp(pending.tick, pending.hash);
      pending.retries++;
    }
    pending.previous = pending.tick;
    pending.tick = tick;
    pending.hash = hash;
  }

  private report(dump: DesyncDump): void {
    const context = this.context;
    if (!context) return;
    const report = buildDesyncReport({
      matchId: context.matchId,
      tick: dump.desyncTick,
      playerId: context.localPlayer,
      simVersion: context.simVersion,
      contentVersion: context.contentVersion,
      seed: context.seed,
      hashes: this.desyncHashes,
      turns: this.turns,
      subHashes: dump.sectionHashes,
      snapshotBase64: dump.lastSnapshot ? bytesToBase64(dump.lastSnapshot) : null,
      stateTick: dump.tick,
      stateBase64: bytesToBase64(dump.state),
    });
    if (JSON.stringify(report).length > MAX_REPORT_CHARS) report.stateBase64 = null;
    if (JSON.stringify(report).length > MAX_REPORT_CHARS) report.snapshotBase64 = null;
    this.lastReport = report;
    this.upload(report, true);
  }

  private upload(report: DesyncReport, retry: boolean): void {
    this.context?.api.submitDesync(report).catch((err: unknown) => {
      if (retry && isServerBusy(err)) {
        this.setTimer(() => this.upload(report, false), (err.retryAfterSeconds ?? 5) * 1000);
        return;
      }
      console.warn("[online] desync report upload failed", err);
    });
  }
}
