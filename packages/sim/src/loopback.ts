/**
 * Local loopback "relay" for single-player / vs-AI matches (FL-023, ADR-0003).
 *
 * It mirrors the ordering rules of the Go relay room (`server/internal/relay/room.go`)
 * so single-player runs through exactly the same `Turn` stream as multiplayer:
 *
 * - The relay owns the clock and emits one TURN every `tickMs`, in ascending tick order,
 *   always (an empty turn is a valid turn).
 * - SUBMIT{targetTick} lands in turn `max(targetTick, nextTurn)`, in arrival order, and the
 *   command's `player` byte is overwritten with the submitting slot.
 * - `targetTick > nextTurn + maxFutureTicks` is rejected, as is a submit that would put more
 *   than `maxCommandsPerTurn` commands from one player into one turn.
 *
 * Pure logic: no timers and no wall clock. The host passes `now` (milliseconds from any
 * monotonic clock) into `advance`, so tests drive it with a fake clock. The relay never
 * touches the Sim; it only produces turns. (Token-bucket rate limiting, adaptive input
 * delay and the silence → AI policy of the Go room are not mirrored: there is no network.)
 */
import { type Command, MsgType, type TurnPacket } from "@faultline/protocol";
import { TICK_MS } from "./constants.ts";

export interface LoopbackOptions {
  /** Wall-clock length of one turn. Default TICK_MS (20 Hz). */
  tickMs?: number;
  /** Mirror of the Go relay's MaxFutureTicks (default 40). */
  maxFutureTicks?: number;
  /** Mirror of the Go relay's MaxCommandsPerTurn, per player per turn (default 16). */
  maxCommandsPerTurn?: number;
  /**
   * Single-player only: the most turns one `advance` call may emit after a long stall
   * (laptop sleep, heavily throttled tab). Wall time beyond that is dropped, as if the
   * match had been paused. This never changes a state hash: in single-player every
   * turn's contents depend only on submits, not on when the turn was stamped.
   * Default 1200 (60 s).
   */
  maxBacklogTicks?: number;
}

export type SubmitResult =
  { ok: true; turn: number } | { ok: false; reason: "not_started" | "too_far_ahead" | "turn_full" };

export interface Presence {
  /** `now` of the last submit or heartbeat from this player, or -1. */
  lastSeen: number;
  /** The player's tab reported itself hidden in its last heartbeat. */
  away: boolean;
}

export const LOOPBACK_DEFAULTS = {
  tickMs: TICK_MS,
  maxFutureTicks: 40,
  maxCommandsPerTurn: 16,
  maxBacklogTicks: 1200,
} as const;

export class LoopbackRelay {
  readonly tickMs: number;
  readonly maxFutureTicks: number;
  readonly maxCommandsPerTurn: number;
  readonly maxBacklogTicks: number;

  private started = false;
  private paused = false;
  private next = 0;
  private nextAt = 0;
  private readonly pending = new Map<number, Command[]>();
  /** turn → per-player command counts (cap check). */
  private readonly perTurn = new Map<number, Map<number, number>>();
  private readonly presence = new Map<number, Presence>();
  /** Wall time dropped after stalls longer than `maxBacklogTicks`, in turns (never emitted). */
  droppedTurns = 0;

  constructor(opts: LoopbackOptions = {}) {
    this.tickMs = opts.tickMs ?? LOOPBACK_DEFAULTS.tickMs;
    this.maxFutureTicks = opts.maxFutureTicks ?? LOOPBACK_DEFAULTS.maxFutureTicks;
    this.maxCommandsPerTurn = opts.maxCommandsPerTurn ?? LOOPBACK_DEFAULTS.maxCommandsPerTurn;
    this.maxBacklogTicks = Math.max(1, opts.maxBacklogTicks ?? LOOPBACK_DEFAULTS.maxBacklogTicks);
  }

  /** Starts the turn clock: turn `startTick` is due at `now`. */
  start(now: number, startTick = 0): void {
    this.started = true;
    this.paused = false;
    this.next = startTick;
    this.nextAt = now;
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** The tick of the next TURN to be emitted. */
  get nextTurn(): number {
    return this.next;
  }

  /** When (in `now` units) the next TURN is due. */
  get nextTurnAt(): number {
    return this.nextAt;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  /** Single-player pause: no turns are emitted until `resume`. */
  pause(): void {
    this.paused = true;
  }

  /** Resumes the clock without converting the paused time into turns. */
  resume(now: number): void {
    if (!this.paused) return;
    this.paused = false;
    this.nextAt = now;
  }

  /** Mirror of `Room.Submit`. Returns the turn the batch was scheduled into. */
  submit(player: number, targetTick: number, commands: readonly Command[], now?: number): SubmitResult {
    if (now !== undefined) this.touch(player, now);
    if (!this.started) return { ok: false, reason: "not_started" };
    if (targetTick > this.next + this.maxFutureTicks) return { ok: false, reason: "too_far_ahead" };
    if (commands.length === 0) return { ok: true, turn: 0 };
    const turn = Math.max(targetTick, this.next);
    let counts = this.perTurn.get(turn);
    const have = counts?.get(player) ?? 0;
    if (have + commands.length > this.maxCommandsPerTurn) return { ok: false, reason: "turn_full" };
    if (!counts) {
      counts = new Map();
      this.perTurn.set(turn, counts);
    }
    counts.set(player, have + commands.length);
    let list = this.pending.get(turn);
    if (!list) {
      list = [];
      this.pending.set(turn, list);
    }
    for (const c of commands) list.push({ ...c, player });
    return { ok: true, turn };
  }

  /** Liveness (mirror of `Room.Touch`), plus the "away" flag from the hidden-tab heartbeat. */
  touch(player: number, now: number, away?: boolean): void {
    const p = this.presence.get(player);
    if (p) {
      p.lastSeen = now;
      if (away !== undefined) p.away = away;
    } else this.presence.set(player, { lastSeen: now, away: away ?? false });
  }

  presenceOf(player: number): Presence {
    const p = this.presence.get(player);
    return p ? { ...p } : { lastSeen: -1, away: false };
  }

  /**
   * Emits every TURN that is due at `now` (mirror of calling `Room.Tick` once per
   * TickInterval). After a stall it emits the whole backlog at once, up to
   * `maxBacklogTicks`; the consumer decides how fast to simulate it.
   */
  advance(now: number): TurnPacket[] {
    if (!this.started || this.paused || now < this.nextAt) return [];
    let due = Math.floor((now - this.nextAt) / this.tickMs) + 1;
    let resync = false;
    if (due > this.maxBacklogTicks) {
      this.droppedTurns += due - this.maxBacklogTicks;
      due = this.maxBacklogTicks;
      resync = true;
    }
    const out: TurnPacket[] = [];
    for (let i = 0; i < due; i++) out.push(this.emit());
    this.nextAt = resync ? now + this.tickMs : this.nextAt + due * this.tickMs;
    return out;
  }

  private emit(): TurnPacket {
    const tick = this.next++;
    const commands = this.pending.get(tick) ?? [];
    this.pending.delete(tick);
    this.perTurn.delete(tick);
    return { type: MsgType.Turn, tick, commands };
  }
}
