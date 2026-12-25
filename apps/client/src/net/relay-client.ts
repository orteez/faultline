/**
 * WebSocket lockstep relay client for multiplayer matches (ADR-0010, PROTOCOL_VERSION 3).
 *
 * Uses an injectable `SocketLike` factory, clock, timers, and storage so unit tests run
 * deterministically in Node without browser globals or real sockets.
 */
import {
  type BotHostControlMessage,
  type CaughtUpControlMessage,
  type Command,
  type DesyncControlMessage,
  decodeMessage,
  encodeMessage,
  type InputDelayControlMessage,
  MAX_SLOTS,
  type MatchDescriptor,
  type MatchEndControlMessage,
  type MatchResultControlMessage,
  MsgType,
  makeHello,
  type PlayerQuietControlMessage,
  PROTOCOL_VERSION,
  parseControlMessage,
  parseHandshake,
  type QuickPingControlMessage,
  type QuickPingKind,
  type RejectMessage,
  type ResumeStateControlMessage,
  type SnapshotRejectedControlMessage,
  type StartControlMessage,
  type TurnPacket,
  validateDescriptor,
  type WelcomeMessage,
} from "@faultline/protocol";
import { MAX_DISPLAY_NAME_RUNES, sanitizePlayerName } from "./player-name.ts";
import { workerTimer } from "./queue.ts";

export const ACTIVE_MATCH_STORAGE_KEY = "faultline.activeMatch";
export const STALL_THRESHOLD_MS = 250;
/** A link with no frame for this long is dead (ADR-0036 §4). The relay pings players every second. */
export const SILENCE_LIMIT_MS = 5000;
const SILENCE_CHECK_MS = 1000;
/** A check this late means the page was frozen or busy, and frames may be waiting unread. */
const LATE_CHECK_MS = 1000;
/** Spectators get no pings, and no turns for up to 30 s, so they ask for a frame themselves. */
const SPECTATOR_PING_AFTER_MS = 2000;
/**
 * How long a first join is retried, from `connect()` (ADR-0037 §2). The ticket was signed before that, so it has expired
 * by then; this client's clock is not asked.
 */
export const FIRST_JOIN_LIMIT_MS = 60_000;
/** How long an attempt may take to reach `welcome`: the first, second and later attempt in a row to hang. */
export const ATTEMPT_LIMITS_MS: readonly number[] = [5000, 10_000, 15_000];
const SLOW_RETRY_AFTER_MS = 30_000;
/** After this many failed ticket refreshes in a row, reconnect anyway and let the relay answer. */
const MAX_TICKET_REFRESH_FAILURES = 10;

const READY_STATE_CONNECTING = 0;
const READY_STATE_OPEN = 1;
const STALE_PING_MS = 10_000;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Pure RFC 4648 base64 encoder safe for multi-megabyte buffers (never uses spread args or call stack).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  const chunks: string[] = [];
  const chunkSize = 0x6000; // Multiple of 3 bytes (24 KB per chunk)
  for (let start = 0; start < len; start += chunkSize) {
    const end = Math.min(len, start + chunkSize);
    let out = "";
    let i = start;
    while (i + 2 < end) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out +=
        BASE64_ALPHABET[(n >> 18) & 63] +
        BASE64_ALPHABET[(n >> 12) & 63] +
        BASE64_ALPHABET[(n >> 6) & 63] +
        BASE64_ALPHABET[n & 63];
      i += 3;
    }
    const rem = end - i;
    if (rem === 1) {
      const n = bytes[i] << 16;
      out += `${BASE64_ALPHABET[(n >> 18) & 63]}${BASE64_ALPHABET[(n >> 12) & 63]}==`;
    } else if (rem === 2) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out += `${BASE64_ALPHABET[(n >> 18) & 63]}${BASE64_ALPHABET[(n >> 12) & 63]}${BASE64_ALPHABET[(n >> 6) & 63]}=`;
    }
    chunks.push(out);
  }
  return chunks.join("");
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export type RelayConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "rejected" | "closed";

export interface ActiveMatchRecord {
  matchId: string;
  relayUrl: string;
  /** The join ticket. Stored here (sessionStorage) and never in a URL (ADR-0028). */
  token: string;
  /** -1 until the relay has seated us. */
  playerId: number;
  simVersion: number;
  contentVersion: number;
  /** From the last `welcome`; "" when the relay gave none. */
  resumeToken: string;
  /** From an API grant, until the relay seats us. A development relay takes it as `hello.descriptor`. */
  descriptor?: MatchDescriptor;
  /** The match's map, from the last `welcome`: a reload loads it before it asks for the turns. */
  mapId?: string;
  /** Player names by slot, from the lobby or queue ("" when unknown). The relay knows none. */
  names?: string[];
}

export interface DesyncReportTurn {
  tick: number;
  commands: readonly Command[];
}

export interface DesyncReportInput {
  matchId: string;
  tick: number;
  playerId: number;
  simVersion: number;
  protocolVersion?: number;
  contentVersion: number;
  seed: number;
  hashes: readonly { playerId: number; hash: number }[];
  commands?: readonly Command[];
  turns?: readonly DesyncReportTurn[];
  subHashes?: Readonly<Record<string, number>>;
  snapshotBase64?: string | null;
  /** `FLS1` of the state the dump was taken from (ADR-0021), and its tick. */
  stateTick?: number | null;
  stateBase64?: string | null;
  userAgent?: string;
  timestamp?: string;
}

export interface DesyncReport {
  schemaVersion: 1;
  matchId: string;
  tick: number;
  playerId: number;
  versions: {
    protocolVersion: number;
    simVersion: number;
    contentVersion: number;
  };
  seed: number;
  hashes: { playerId: number; hash: number; hex: string }[];
  commands: Command[];
  turns: { tick: number; commands: Command[] }[];
  subHashes: Record<string, number>;
  snapshotBase64: string | null;
  stateTick: number | null;
  stateBase64: string | null;
  userAgent: string;
  timestamp: string;
}

export interface RelayClientOptions {
  relayUrl: string;
  matchId: string;
  token?: string;
  simVersion: number;
  contentVersion: number;
  clientBuild?: string;
  role?: "player" | "spectator";
  resume?: boolean;
  resumeToken?: string;
  playerId?: number;
  /** Sent on a first join; only an unverified development relay reads it (ADR-0026). */
  descriptor?: MatchDescriptor;
  autoReconnect?: boolean;
  /**
   * The open socket sends no `hello` before this settles. A resume's whole history follows `hello` at once, so whatever
   * the game has yet to load is loaded first (the relay waits 15 s).
   */
  helloAfter?: Promise<unknown>;
  /** A new spectate ticket, asked for before each spectator reconnect: tickets expire in seconds (ADR-0028). */
  refreshTicket?: () => Promise<string>;
  createSocket?: (url: string) => SocketLike;
  now?: () => number;
  /** Defaults to the timer worker, which hidden tabs do not throttle. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Spreads retries, so that players dropped together do not return together. */
  random?: () => number;
  sessionStorage?: StorageLike | null;
  onWelcome?: (msg: WelcomeMessage) => void;
  onReject?: (msg: RejectMessage, friendlyMessage: string) => void;
  onStart?: (msg: StartControlMessage) => void;
  onTurn?: (msg: TurnPacket) => void;
  onInputDelay?: (msg: InputDelayControlMessage) => void;
  onDesync?: (msg: DesyncControlMessage) => void;
  onQuickPing?: (msg: QuickPingControlMessage) => void;
  /** `msg.slot` has been silent (ADR-0038). Display only. */
  onPlayerQuiet?: (msg: PlayerQuietControlMessage) => void;
  /**
   * A `resumeState` that means rebuilding from tick 0 (ADR-0034): any `data` is another client's state and is never
   * decoded or loaded. The turns follow through `onTurn`.
   */
  onResume?: (meta: ResumeStateControlMessage) => void;
  /** The relay sends the turns from `from`, the first one we lack: the running sim is kept (ADR-0036 §1). */
  onKeep?: (meta: ResumeStateControlMessage, from: number) => void;
  onMatchEnd?: (msg: MatchEndControlMessage) => void;
  /** The match could not be restored: nothing more is tried until a reload (ADR-0036 §3). */
  onGaveUp?: () => void;
  /** Run the bot in `msg.slot` (ADR-0032). */
  onBotHost?: (msg: BotHostControlMessage) => void;
  /** Stop running the bot in `slot`; null (the socket dropped) stops them all. */
  onBotHostEnd?: (slot: number | null) => void;
  onStateChange?: (state: RelayConnectionState) => void;
  onRtt?: (rttMs: number) => void;
  onError?: (err: Error) => void;
}

export function rejectReasonMessage(reason: string): string {
  switch (reason) {
    case "protocol_mismatch":
    case "sim_mismatch":
    case "content_mismatch":
      return "Version mismatch — refresh to update.";
    case "match_full":
      return "Match is full.";
    case "bad_token":
      return "Session expired or invalid token — refresh to sign in again.";
    case "match_not_found":
      return "Match not found.";
    case "setup_mismatch":
      return "Match setup differs between players — refresh and start a new match.";
    case "bad_resume_token":
      return "Could not resume this match — your session has been replaced or has expired.";
    case "slot_claimed":
      return "That seat is already taken. If it is yours, return in the tab you joined from.";
    case "match_ended":
      return "That match has already ended.";
    case "server_draining":
      return "The server is restarting — try a new match in a moment.";
    default:
      return `Connection rejected (${reason}).`;
  }
}

export function buildDesyncReport(input: DesyncReportInput): DesyncReport {
  const subHashes: Record<string, number> = {};
  if (input.subHashes) {
    for (const key of Object.keys(input.subHashes).sort()) {
      subHashes[key] = input.subHashes[key] >>> 0;
    }
  }
  const userAgent =
    input.userAgent ?? (typeof navigator !== "undefined" && navigator.userAgent ? navigator.userAgent : "unknown");
  const timestamp = input.timestamp ?? new Date().toISOString();
  return {
    schemaVersion: 1,
    matchId: input.matchId,
    tick: input.tick,
    playerId: input.playerId,
    versions: {
      protocolVersion: input.protocolVersion ?? PROTOCOL_VERSION,
      simVersion: input.simVersion,
      contentVersion: input.contentVersion >>> 0,
    },
    seed: input.seed >>> 0,
    hashes: input.hashes.map((entry) => {
      const normalized = entry.hash >>> 0;
      return {
        playerId: entry.playerId,
        hash: normalized,
        hex: `0x${normalized.toString(16).padStart(8, "0")}`,
      };
    }),
    commands: input.commands ? [...input.commands] : [],
    turns: input.turns ? input.turns.map((t) => ({ tick: t.tick, commands: [...t.commands] })) : [],
    subHashes,
    snapshotBase64: input.snapshotBase64 ?? null,
    stateTick: input.stateTick ?? null,
    stateBase64: input.stateBase64 ?? null,
    userAgent,
    timestamp,
  };
}

function defaultSessionStorage(): StorageLike | null {
  try {
    if (typeof globalThis === "undefined" || !("sessionStorage" in globalThis)) return null;
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function saveActiveMatch(record: ActiveMatchRecord, storage?: StorageLike | null): void {
  const target = storage === undefined ? defaultSessionStorage() : storage;
  if (!target) return;
  try {
    target.setItem(ACTIVE_MATCH_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Ignore storage quota or security restrictions.
  }
}

/** At most one name per slot, each within the length limit. */
function isNameList(value: unknown, descriptor: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const slots = (descriptor as Partial<MatchDescriptor> | undefined)?.slots?.length ?? MAX_SLOTS;
  return (
    value.length <= slots &&
    value.every((name) => typeof name === "string" && [...name].length <= MAX_DISPLAY_NAME_RUNES)
  );
}

export function loadActiveMatch(storage?: StorageLike | null): ActiveMatchRecord | null {
  const target = storage === undefined ? defaultSessionStorage() : storage;
  if (!target) return null;
  try {
    const raw = target.getItem(ACTIVE_MATCH_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.matchId !== "string" ||
      typeof rec.relayUrl !== "string" ||
      typeof rec.token !== "string" ||
      typeof rec.playerId !== "number" ||
      !Number.isInteger(rec.playerId) ||
      typeof rec.simVersion !== "number" ||
      !Number.isInteger(rec.simVersion) ||
      typeof rec.contentVersion !== "number" ||
      typeof rec.resumeToken !== "string"
    ) {
      return null;
    }
    return {
      matchId: rec.matchId,
      relayUrl: rec.relayUrl,
      token: rec.token,
      playerId: rec.playerId,
      simVersion: rec.simVersion,
      contentVersion: rec.contentVersion >>> 0,
      resumeToken: rec.resumeToken,
      ...(rec.descriptor === undefined ? {} : { descriptor: validateDescriptor(rec.descriptor) }),
      ...(typeof rec.mapId === "string" ? { mapId: rec.mapId } : {}),
      ...(isNameList(rec.names, rec.descriptor) ? { names: rec.names.map(sanitizePlayerName) } : {}),
    };
  } catch {
    return null;
  }
}

export function clearActiveMatch(storage?: StorageLike | null): void {
  const target = storage === undefined ? defaultSessionStorage() : storage;
  if (!target) return;
  try {
    target.removeItem(ACTIVE_MATCH_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

/** New paths this page has opened. It never goes back, so that none is used twice (ADR-0039 §1). */
let newPaths = 0;

/** `newPath` appends `/<n>` to the relay's path, before any query. */
function buildRelaySocketUrl(base: string, matchId: string, from: number, newPath: boolean): string {
  const relayUrl = newPath ? base.replace(/(?=\?)|$/, `/${++newPaths}`) : base;
  const sep = relayUrl.includes("?") ? "&" : "?";
  const url = `${relayUrl}${sep}match=${encodeURIComponent(matchId)}`;
  return from > 0 ? `${url}&from=${from}` : url;
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export type RelayClientHandlers = Pick<
  RelayClientOptions,
  | "onWelcome"
  | "onReject"
  | "onStart"
  | "onTurn"
  | "onInputDelay"
  | "onDesync"
  | "onQuickPing"
  | "onPlayerQuiet"
  | "onResume"
  | "onKeep"
  | "onMatchEnd"
  | "onGaveUp"
  | "onBotHost"
  | "onBotHostEnd"
  | "onStateChange"
  | "onRtt"
  | "onError"
>;

export class RelayClient {
  private opts: RelayClientOptions;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly storage: StorageLike | null;
  private readonly autoReconnect: boolean;

  private socket: SocketLike | null = null;
  private _state: RelayConnectionState = "idle";
  private _playerId: number | null;
  private _inputDelayTicks = 3;
  private _lastRttMs: number | null = null;
  private _highestTurnTick = -1;
  private _lastTurnAtMs: number | null = null;
  private _started = false;
  private _reconnectAttempt = 0;

  private hasWelcomed = false;
  private isReconnecting = false;
  private awaitingResume = false;
  /** A `resumeState` with `data` was refused: the turns that go with that state are not ours to run. */
  private refused: ResumeStateControlMessage | null = null;
  /** The tick the next turn must have: turns reach `onTurn` in order, without a gap. Never stored. */
  private nextTick = 0;
  /** The `from` of this socket's URL; 0 when it has none. */
  private askedFrom = 0;
  /** A `welcome` whose `resumeState` has not arrived: without one, a `resumeState` is a resync. */
  private welcomed = false;
  /** This socket has had its `welcome`, and the token is stored. */
  private maySend = false;
  /** We sent `from`: the first turn will tell whether the relay used it. */
  private undecided: ResumeStateControlMessage | null = null;
  /** Never goes down, so that no path can loop (ADR-0036 §3). */
  private failures = 0;
  /** A failure's rebuild has not been answered yet. */
  private recovering = false;
  private _gaveUp = false;
  private closedByUser = false;
  private rejected = false;
  private reconnectTimer: unknown = null;
  /**
   * The next attempt takes a new path: the other kind than the last attempt's, or, first after a welcomed socket or a
   * sim failure, the kind of the last `welcome` (ADR-0039 §1).
   */
  private nextNewPath = false;
  /** The newest socket's URL has a new path. */
  private onNewPath = false;
  /** The last `welcome` came on a new path, so the relay serves them. Never stored. */
  private welcomedOnNewPath = false;
  /** The browser came online: the next socket takes a new path, whatever the turn. */
  private onlineAttempt = false;
  private disconnectedAtMs = 0;
  private watchTimer: unknown = null;
  private lastFrameAtMs = 0;
  private lastCheckAtMs = 0;
  private attemptTimer: unknown = null;
  /** Ends a first join that has had no `welcome` in FIRST_JOIN_LIMIT_MS. */
  private joinTimer: unknown = null;
  private joinStartedAtMs = 0;
  /** Attempts in a row that reached no `welcome` in time. */
  private hungAttempts = 0;
  private helloReady = false;
  private refreshFailures = 0;
  private pingNonce = 0;
  private readonly pendingPings = new Map<number, number>();
  private resumeToken: string;
  private ended = false;
  /** Kept to repeat after a reconnect: the tick-0 hash until turns flow, the result until the match ends. */
  private setupHash: number | null = null;
  private result: MatchResultControlMessage | null = null;

  constructor(opts: RelayClientOptions) {
    this.opts = opts;
    this.createSocket = opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
    // The handle of the default timer is its own cancel function.
    this.setTimer = opts.setTimer ?? workerTimer();
    this.clearTimer =
      opts.clearTimer ??
      ((handle) => {
        if (typeof handle === "function") handle();
        else globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
    const ready = () => {
      this.helloReady = true;
    };
    void opts.helloAfter?.then(ready, ready);
    this.helloReady = !opts.helloAfter;
    this.storage = opts.sessionStorage === undefined ? defaultSessionStorage() : opts.sessionStorage;
    this.autoReconnect = opts.autoReconnect ?? true;
    this._playerId = opts.playerId ?? null;
    this.resumeToken = opts.resumeToken ?? "";
    // `resumeState` always follows a resume or spectate welcome; turns wait for it.
    this.awaitingResume = Boolean(opts.resume) || opts.role === "spectator";
    // A resume that drops before its welcome is retried like any other reconnect.
    this.hasWelcomed = Boolean(opts.resume);
  }

  get state(): RelayConnectionState {
    return this._state;
  }

  get playerId(): number | null {
    return this._playerId;
  }

  get inputDelayTicks(): number {
    return this._inputDelayTicks;
  }

  get lastRttMs(): number | null {
    return this._lastRttMs;
  }

  setHandlers(handlers: Partial<RelayClientHandlers>): void {
    this.opts = { ...this.opts, ...handlers };
  }

  get highestTurnTick(): number {
    return this._highestTurnTick;
  }

  get lastTurnAtMs(): number | null {
    return this._lastTurnAtMs;
  }

  get isStarted(): boolean {
    return this._started;
  }

  get isConnected(): boolean {
    return this._state === "connected";
  }

  get reconnectAttempts(): number {
    return this._reconnectAttempt;
  }

  /** True from a resume or spectate until the relay has answered it. */
  get resuming(): boolean {
    return this.awaitingResume;
  }

  get gaveUp(): boolean {
    return this._gaveUp;
  }

  /** The browser is online again: try now, also in place of an attempt that may be hanging. */
  networkBackOnline(): void {
    const joining = this.joinTimer !== null;
    if (this.closedByUser || this.rejected || this.ended || !(this.isReconnecting || joining)) return;
    if (joining) {
      // This is a retry, also in place of the first attempt.
      if (this._reconnectAttempt === 0) {
        this._reconnectAttempt = 1;
        this.disconnectedAtMs = this.now();
      }
      this.setState("reconnecting");
    }
    this.cancelReconnectTimer();
    this.dropSocket("network back");
    this.onlineAttempt = true;
    this.attemptReconnect();
  }

  connect(): void {
    if (
      this._gaveUp ||
      this.socket?.readyState === READY_STATE_CONNECTING ||
      this.socket?.readyState === READY_STATE_OPEN
    ) {
      return;
    }
    this.cancelReconnectTimer();
    this.closedByUser = false;
    this.rejected = false;
    this.startJoinTimer();
    this.nextNewPath = false;
    this.welcomedOnNewPath = false;
    this.onlineAttempt = false;
    this.openSocket();
  }

  submit(targetTick: number, commands: Command[]): boolean {
    return this.sendBinary(encodeMessage({ type: MsgType.Submit, targetTick, commands }));
  }

  sendHash(tick: number, hash: number): boolean {
    if (tick === 0) this.setupHash = hash >>> 0;
    return this.sendBinary(encodeMessage({ type: MsgType.Hash, tick, hash: hash >>> 0 }));
  }

  sendHeartbeat(): boolean {
    const nowMs = this.now();
    this.pruneStalePings(nowMs);
    this.pingNonce = (this.pingNonce + 1) >>> 0;
    const nonce = this.pingNonce;
    this.pendingPings.set(nonce, nowMs);
    const sent = this.sendBinary(encodeMessage({ type: MsgType.Ping, nonce }));
    if (!sent) {
      this.pendingPings.delete(nonce);
    }
    return sent;
  }

  sendQuickPing(kind: QuickPingKind, x: number, y: number): boolean {
    const msg: QuickPingControlMessage = { type: "quickPing", kind, x, y };
    return this.sendJson(msg);
  }

  sendCaughtUp(tick: number, hash: number): boolean {
    const msg: CaughtUpControlMessage = {
      type: "caughtUp",
      tick,
      hash: hash >>> 0,
    };
    return this.sendJson(msg);
  }

  sendSnapshotRejected(tick: number, hash: number): boolean {
    const msg: SnapshotRejectedControlMessage = { type: "snapshotRejected", tick, hash: hash >>> 0 };
    return this.sendJson(msg);
  }

  sendMatchResult(result: Omit<MatchResultControlMessage, "type">): boolean {
    this.result = { type: "matchResult", ...result, hash: result.hash >>> 0 };
    return this.sendJson(this.result);
  }

  checkStall(nowMs: number = this.now()): boolean {
    if (this.ended || !this._started || this._state !== "connected" || this._lastTurnAtMs === null) {
      return false;
    }
    return nowMs - this._lastTurnAtMs > STALL_THRESHOLD_MS;
  }

  close(clearStorage = false): void {
    this.closedByUser = true;
    this.cancelReconnectTimer();
    this.cancelJoinTimer();
    this.isReconnecting = false;
    this.awaitingResume = false;
    if (clearStorage) {
      clearActiveMatch(this.storage);
    }
    this.dropSocket("client close");
    if (this._state !== "rejected") {
      this.setState("closed");
    }
  }

  /**
   * The sim can no longer be trusted or can no longer run: an unexpected tick, or a fatal worker error. The first time,
   * reconnect at once and rebuild; the second time, give up (ADR-0036 §3).
   */
  reportFailure(): void {
    if (this._gaveUp || this.closedByUser) return;
    this.failures++;
    // Once the match is over, or we are not to reconnect, nothing can restore the sim.
    if (this.failures > 1 || this.ended || !this.hasWelcomed || !this.autoReconnect) {
      this.giveUp();
      return;
    }
    this.recovering = true;
    this.restart();
  }

  private giveUp(): void {
    if (this._gaveUp) return;
    this._gaveUp = true;
    this.closedByUser = true;
    this.cancelReconnectTimer();
    // The stored session stays: a reload can still resume.
    this.dropSocket("could not restore");
    this.setState("closed");
    this.opts.onGaveUp?.();
  }

  /** Detaches and closes the socket, without waiting for `onclose`. */
  private dropSocket(reason: string): void {
    this.stopWatching();
    this.cancelAttemptTimer();
    this.pendingPings.clear();
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      this.detachSocket(ws);
      ws.close(1000, reason);
    }
  }

  /** Replaces the connection now, without the wait of a retry. */
  private restart(): void {
    this.cancelReconnectTimer();
    this.dropSocket("restart");
    this.opts.onBotHostEnd?.(null);
    this.expectResume();
    this.nextNewPath = this.welcomedOnNewPath;
    this.attemptReconnect();
  }

  private expectResume(): void {
    this.isReconnecting = true;
    this.awaitingResume = true;
    this.setState("reconnecting");
  }

  private openSocket(): void {
    // After a failure the sim is not worth keeping.
    this.askedFrom = this.isReconnecting && this.failures === 0 ? this.nextTick : 0;
    this.welcomed = false;
    this.maySend = false;
    this.undecided = null;
    // Once a new path has worked, only new ones, until `/ws` comes back into turn for a relay that stopped serving them.
    const onlyNew = this.welcomedOnNewPath && this.now() - this.disconnectedAtMs < SLOW_RETRY_AFTER_MS;
    const newPath = this.onlineAttempt || this.nextNewPath || onlyNew;
    this.onNewPath = newPath;
    this.onlineAttempt = false;
    this.nextNewPath = !newPath;
    const url = buildRelaySocketUrl(this.opts.relayUrl, this.opts.matchId, this.askedFrom, newPath);
    this.setState(this.isReconnecting || this._reconnectAttempt > 0 ? "reconnecting" : "connecting");

    const ws = this.createSocket(url);
    ws.binaryType = "arraybuffer";
    this.socket = ws;
    this.refused = null;

    ws.onopen = () => {
      if (this.socket !== ws) return;
      const spectator = this.opts.role === "spectator";
      const resume = !spectator && (this.isReconnecting || Boolean(this.opts.resume));
      const playerId = resume ? (this._playerId ?? this.opts.playerId) : this.opts.playerId;
      const hello = makeHello({
        simVersion: this.opts.simVersion,
        contentVersion: this.opts.contentVersion,
        matchId: this.opts.matchId,
        token: this.opts.token ?? "",
        clientBuild: this.opts.clientBuild ?? "dev",
        resume: resume ? true : undefined,
        resumeToken: resume && this.resumeToken ? this.resumeToken : undefined,
        descriptor: resume || spectator ? undefined : this.opts.descriptor,
        playerId: playerId !== undefined && playerId !== null ? playerId : undefined,
        role: this.opts.role,
      });
      // Our own wait does not count against the attempt.
      const waits = !this.helloReady;
      if (waits) this.cancelAttemptTimer();
      const send = () => {
        if (this.socket !== ws || ws.readyState !== READY_STATE_OPEN) return;
        ws.send(JSON.stringify(hello));
        if (waits) this.startAttemptTimer();
      };
      if (this.opts.helloAfter) void this.opts.helloAfter.then(send, send);
      else send();
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      this.lastFrameAtMs = this.now();
      this.handleMessage(event.data);
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.hungAttempts = 0;
      this.lost(ws);
    };

    ws.onerror = () => {
      if (this.socket !== ws) return;
      this.opts.onError?.(new Error("Relay socket error"));
    };
    this.startAttemptTimer();
  }

  private lost(ws: SocketLike): void {
    if (this.maySend) this.nextNewPath = this.welcomedOnNewPath;
    this.detachSocket(ws);
    this.socket = null;
    this.stopWatching();
    this.cancelAttemptTimer();
    this.pendingPings.clear();
    // The relay picks another host; it tells us again if it picks us.
    this.opts.onBotHostEnd?.(null);
    this.handleUnexpectedClose();
  }

  /** Counts as closed at once: a dead network delays `onclose`. The relay replaces the old connection on resume. */
  private abandon(reason: string): void {
    const ws = this.socket;
    if (!ws) return;
    this.lost(ws);
    ws.close(1000, reason);
  }

  /** A first join is retried until its limit; a reconnect has none. */
  private startJoinTimer(): void {
    if (this.hasWelcomed || !this.autoReconnect || this.joinTimer !== null) return;
    this.joinStartedAtMs = this.now();
    this._reconnectAttempt = 0;
    this.hungAttempts = 0;
    this.joinTimer = this.setTimer(() => {
      this.joinTimer = null;
      this.abandonJoin();
    }, FIRST_JOIN_LIMIT_MS);
  }

  private cancelJoinTimer(): void {
    if (this.joinTimer === null) return;
    this.clearTimer(this.joinTimer);
    this.joinTimer = null;
  }

  /** The first join is out of time. The stored session stays: a reload tries the ticket again. */
  private abandonJoin(): void {
    this.closedByUser = true;
    this.cancelReconnectTimer();
    this.cancelJoinTimer();
    this.dropSocket("could not join in time");
    this.setState("closed");
  }

  private startAttemptTimer(): void {
    this.cancelAttemptTimer();
    if (!this.autoReconnect) return;
    const limit = ATTEMPT_LIMITS_MS[Math.min(this.hungAttempts, ATTEMPT_LIMITS_MS.length - 1)] as number;
    this.attemptTimer = this.setTimer(() => {
      this.attemptTimer = null;
      this.hungAttempts++;
      this.abandon("no answer");
    }, limit);
  }

  private cancelAttemptTimer(): void {
    if (this.attemptTimer === null) return;
    this.clearTimer(this.attemptTimer);
    this.attemptTimer = null;
  }

  private watch(): void {
    this.stopWatching();
    this.lastCheckAtMs = this.now();
    this.watchTimer = this.setTimer(() => {
      this.watchTimer = null;
      this.checkSilence();
    }, SILENCE_CHECK_MS);
  }

  private checkSilence(): void {
    const now = this.now();
    // Only observed silence counts.
    if (now - this.lastCheckAtMs > SILENCE_CHECK_MS + LATE_CHECK_MS) {
      this.lastFrameAtMs = now;
      this.sendHeartbeat();
    } else if (now - this.lastFrameAtMs >= SILENCE_LIMIT_MS) {
      this.abandon("silent link");
      return;
    } else if (this.opts.role === "spectator" && now - this.lastFrameAtMs >= SPECTATOR_PING_AFTER_MS) {
      this.sendHeartbeat();
    }
    this.watch();
  }

  private stopWatching(): void {
    if (this.watchTimer === null) return;
    this.clearTimer(this.watchTimer);
    this.watchTimer = null;
  }

  private detachSocket(ws: SocketLike): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  }

  private handleUnexpectedClose(): void {
    if (this.closedByUser || this.rejected || this.ended || !this.autoReconnect) {
      if (this._state !== "rejected") {
        this.setState("closed");
      }
      return;
    }
    if (this._reconnectAttempt === 0) this.disconnectedAtMs = this.now();
    const delayMs = this.retryDelayMs();
    this._reconnectAttempt += 1;
    // A first join sends the same `hello` again: with no `welcome` there is no token to resume with.
    if (this.hasWelcomed) this.expectResume();
    else this.setState("reconnecting");
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      this.attemptReconnect();
    }, delayMs);
  }

  /** 0.2–1.2 s, then 1 s, then 2 s, each ±25%, and 4–5 s once it has been failing for 30 s. */
  private retryDelayMs(): number {
    const r = this.random();
    if (this._reconnectAttempt === 0) return 200 + 1000 * r;
    if (this.now() - this.disconnectedAtMs >= SLOW_RETRY_AFTER_MS) return 4000 + 1000 * r;
    return (this._reconnectAttempt === 1 ? 1000 : 2000) * (0.75 + r / 2);
  }

  private attemptReconnect(): void {
    if (this.closedByUser || this.rejected) return;
    // The join timer may be late, in a page that was frozen.
    if (this.joinTimer !== null && this.now() - this.joinStartedAtMs >= FIRST_JOIN_LIMIT_MS) {
      this.abandonJoin();
      return;
    }
    if (this.opts.role === "spectator" && this.opts.refreshTicket) {
      void this.refreshAndReconnect(this.opts.refreshTicket, this.onlineAttempt);
    } else {
      this.openSocket();
    }
  }

  private async refreshAndReconnect(refresh: () => Promise<string>, online: boolean): Promise<void> {
    let token: string | null = null;
    try {
      token = await refresh();
    } catch (err) {
      this.opts.onError?.(err instanceof Error ? err : new Error("Could not refresh the spectate ticket"));
    }
    // close(), or a connect() of the caller's own, may have happened meanwhile.
    if (this.closedByUser || this.rejected || this.ended || this.socket) return;
    if (token !== null) {
      this.refreshFailures = 0;
      this.opts = { ...this.opts, token };
    } else if (++this.refreshFailures < MAX_TICKET_REFRESH_FAILURES) {
      // No socket was opened. Only the refresh that `online` asked for may give its new path up.
      if (online) this.onlineAttempt = false;
      this.handleUnexpectedClose();
      return;
    }
    this.openSocket();
  }

  private handleMessage(data: unknown): void {
    if (typeof data === "string") {
      this.handleJsonFrame(data);
      return;
    }
    const bytes = toUint8Array(data);
    if (!bytes) {
      this.opts.onError?.(new Error("Unsupported relay frame payload"));
      return;
    }
    this.handleBinaryFrame(bytes);
  }

  private handleJsonFrame(text: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      this.opts.onError?.(new Error("Invalid JSON control frame from relay"));
      return;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      this.opts.onError?.(new Error("Relay control frame must be a JSON object"));
      return;
    }
    const msg = raw as Record<string, unknown>;
    switch (msg.type) {
      case "welcome": {
        let welcome: WelcomeMessage;
        try {
          welcome = parseHandshake(text) as WelcomeMessage;
        } catch (err) {
          this.opts.onError?.(err instanceof Error ? err : new Error("Invalid welcome from relay"));
          this.close();
          return;
        }
        const reconnected = this.hasWelcomed;
        this.hasWelcomed = true;
        this.cancelJoinTimer();
        this.welcomed = true;
        this.welcomedOnNewPath = this.onNewPath;
        this._playerId = welcome.playerId;
        this._inputDelayTicks = welcome.inputDelayTicks;
        this.resumeToken = welcome.resumeToken;
        if (!this.awaitingResume) {
          this._reconnectAttempt = 0;
        }
        this.isReconnecting = false;
        this.hungAttempts = 0;
        this.cancelAttemptTimer();
        if (!this.ended) this.watch();
        if (this.opts.role !== "spectator") {
          const known = loadActiveMatch(this.storage);
          const names = known?.matchId === this.opts.matchId ? known.names : undefined;
          saveActiveMatch(
            {
              matchId: this.opts.matchId,
              relayUrl: this.opts.relayUrl,
              token: this.opts.token ?? "",
              playerId: welcome.playerId,
              simVersion: this.opts.simVersion,
              contentVersion: this.opts.contentVersion >>> 0,
              resumeToken: welcome.resumeToken,
              mapId: welcome.descriptor.map.id,
              ...(names ? { names } : {}),
            },
            this.storage,
          );
        }
        // The token is stored, so the relay may retire what came before it. The PING tells it so at once.
        this.maySend = true;
        this.sendHeartbeat();
        this.setState("connected");
        if (this.setupHash !== null && this._highestTurnTick < 0) this.sendHash(0, this.setupHash);
        if (this.result) this.sendJson(this.result);
        this.opts.onWelcome?.(welcome);
        // The relay sends `inputDelay` only when the delay changes, so a change made while we were away shows only here.
        if (reconnected) this.opts.onInputDelay?.({ type: "inputDelay", ticks: welcome.inputDelayTicks });
        break;
      }
      case "reject": {
        const reject = msg as unknown as RejectMessage;
        // A ticket that expired while we retried: a refresh of the page cannot help.
        const tooLate = !this.hasWelcomed && this._reconnectAttempt > 0 && reject.reason === "bad_token";
        this.rejected = true;
        this.closedByUser = true;
        this.cancelReconnectTimer();
        this.cancelAttemptTimer();
        this.cancelJoinTimer();
        this.stopWatching();
        // A draining relay still resumes running rooms, so keep the session for that case.
        if (reject.reason !== "server_draining") clearActiveMatch(this.storage);
        this.setState("rejected");
        this.opts.onReject?.(reject, tooLate ? "Could not join in time." : rejectReasonMessage(reject.reason));
        // The sim is still broken and nothing will rebuild it: the way out has to be on screen.
        if (this.recovering) this.giveUp();
        break;
      }
      case "start": {
        const start = msg as unknown as StartControlMessage;
        this._started = true;
        this._lastTurnAtMs = this.now();
        this.opts.onStart?.(start);
        break;
      }
      case "inputDelay": {
        const inputDelay = msg as unknown as InputDelayControlMessage;
        this._inputDelayTicks = inputDelay.ticks;
        this.opts.onInputDelay?.(inputDelay);
        break;
      }
      case "desync": {
        this.opts.onDesync?.(msg as unknown as DesyncControlMessage);
        break;
      }
      case "quickPing": {
        this.opts.onQuickPing?.(msg as unknown as QuickPingControlMessage);
        break;
      }
      case "resumeState": {
        let resume: ResumeStateControlMessage;
        try {
          resume = parseControlMessage(text) as ResumeStateControlMessage;
        } catch (err) {
          this.opts.onError?.(err instanceof Error ? err : new Error("Invalid resumeState from relay"));
          return;
        }
        this._lastTurnAtMs = this.now();
        // A relay from before ADR-0034: `onResume` refuses the state, and another `resumeState` follows.
        this.refused = resume.data !== null ? resume : null;
        if (this.refused) {
          this.opts.onResume?.(resume);
          return;
        }
        const afterWelcome = this.welcomed;
        this.welcomed = false;
        if (afterWelcome && this.askedFrom > 0) this.undecided = resume;
        else this.rebuildFrom(resume);
        break;
      }
      case "botHost":
      case "botHostEnd": {
        try {
          const host = parseControlMessage(text);
          if (host.type === "botHost") this.opts.onBotHost?.(host);
          else if (host.type === "botHostEnd") this.opts.onBotHostEnd?.(host.slot);
        } catch (err) {
          this.opts.onError?.(err instanceof Error ? err : new Error("Invalid botHost from relay"));
        }
        break;
      }
      case "playerQuiet": {
        try {
          this.opts.onPlayerQuiet?.(parseControlMessage(text) as PlayerQuietControlMessage);
        } catch (err) {
          this.opts.onError?.(err instanceof Error ? err : new Error("Invalid playerQuiet from relay"));
        }
        break;
      }
      case "matchEnd": {
        let end: MatchEndControlMessage;
        try {
          end = parseControlMessage(text) as MatchEndControlMessage;
        } catch (err) {
          this.opts.onError?.(err instanceof Error ? err : new Error("Invalid matchEnd from relay"));
          return;
        }
        // The relay sends it after all the turns, so none was missed.
        if (this.undecided) this.keep(this.undecided);
        this.ended = true;
        this.result = null;
        this.cancelReconnectTimer();
        this.stopWatching();
        clearActiveMatch(this.storage);
        this.opts.onMatchEnd?.(end);
        break;
      }
      default:
        break;
    }
  }

  private resumeAnswered(resume: ResumeStateControlMessage): void {
    this.undecided = null;
    this.awaitingResume = false;
    this.recovering = false;
    this._reconnectAttempt = 0;
    this._started = this._started || resume.currentTurn > 0;
    this._highestTurnTick = Math.max(this._highestTurnTick, resume.currentTurn - 1);
  }

  private rebuildFrom(resume: ResumeStateControlMessage): void {
    this.resumeAnswered(resume);
    this.nextTick = 0;
    this.opts.onResume?.(resume);
  }

  private keep(resume: ResumeStateControlMessage): void {
    this.resumeAnswered(resume);
    this.opts.onKeep?.(resume, this.nextTick);
  }

  private handleBinaryFrame(bytes: Uint8Array): void {
    let msg: ReturnType<typeof decodeMessage>;
    try {
      msg = decodeMessage(bytes);
    } catch (err) {
      this.opts.onError?.(err instanceof Error ? err : new Error("Invalid binary frame from relay"));
      return;
    }
    switch (msg.type) {
      case MsgType.Turn: {
        this._lastTurnAtMs = this.now();
        if (this.refused) {
          if (msg.tick !== 0) break;
          // Turn 0 means the whole match is coming: it is rebuilt from that, and no other `resumeState` is needed.
          const meta = this.refused;
          this.refused = null;
          this.rebuildFrom({ ...meta, data: null });
        }
        // Rule B (ADR-0036 §1). A failure meanwhile would have dropped this socket, so the sim is still good.
        if (this.undecided) {
          if (msg.tick === this.nextTick) this.keep(this.undecided);
          else if (msg.tick === 0) this.rebuildFrom(this.undecided);
        }
        // The relay sends `resumeState` before any turn and TCP keeps the order, so anything else is a fault.
        if (this.awaitingResume || msg.tick !== this.nextTick) {
          this.reportFailure();
          break;
        }
        this.nextTick++;
        if (msg.tick > this._highestTurnTick) {
          this._highestTurnTick = msg.tick;
        }
        this.opts.onTurn?.(msg);
        break;
      }
      case MsgType.Ping: {
        this.sendBinary(encodeMessage({ type: MsgType.Pong, nonce: msg.nonce }));
        break;
      }
      case MsgType.Pong: {
        const sentAt = this.pendingPings.get(msg.nonce);
        if (sentAt !== undefined) {
          this.pendingPings.delete(msg.nonce);
          const rttMs = Math.max(0, this.now() - sentAt);
          this._lastRttMs = rttMs;
          this.opts.onRtt?.(rttMs);
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Nothing but `hello` goes out before this socket's `welcome` has arrived and its token is stored: any message lets the
   * relay retire the credential we would need if `welcome` were lost (ADR-0037 §1).
   */
  private sendBinary(bytes: Uint8Array): boolean {
    if (!this.maySend || !this.socket || this.socket.readyState !== READY_STATE_OPEN) return false;
    this.socket.send(bytes);
    return true;
  }

  private sendJson(payload: unknown): boolean {
    if (!this.maySend || !this.socket || this.socket.readyState !== READY_STATE_OPEN) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  private pruneStalePings(nowMs: number): void {
    for (const [nonce, sentAt] of this.pendingPings.entries()) {
      if (nowMs - sentAt > STALE_PING_MS) {
        this.pendingPings.delete(nonce);
      }
    }
  }

  private cancelReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.clearTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(next: RelayConnectionState): void {
    if (this._state === next) return;
    this._state = next;
    this.opts.onStateChange?.(next);
  }
}
