/**
 * WebSocket lockstep relay client for multiplayer matches (ADR-0010, PROTOCOL_VERSION 3).
 *
 * Uses an injectable `SocketLike` factory, clock, timers, and storage so unit tests run
 * deterministically in Node without browser globals or real sockets.
 */
import {
  type CaughtUpControlMessage,
  type Command,
  type DesyncControlMessage,
  decodeMessage,
  encodeMessage,
  type InputDelayControlMessage,
  MsgType,
  makeHello,
  PROTOCOL_VERSION,
  type QuickPingControlMessage,
  type QuickPingKind,
  type RejectMessage,
  type ResumeStateControlMessage,
  type SnapshotRequestControlMessage,
  type SnapshotUploadControlMessage,
  type StartControlMessage,
  type TurnPacket,
  type WelcomeMessage,
} from "@faultline/protocol";

export const ACTIVE_MATCH_STORAGE_KEY = "faultline.activeMatch";
export const STALL_THRESHOLD_MS = 250;
export const RECONNECT_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 4000, 4000];

const READY_STATE_CONNECTING = 0;
const READY_STATE_OPEN = 1;
const STALE_PING_MS = 10_000;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = buildBase64Lookup();

function buildBase64Lookup(): Int16Array {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
}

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

/**
 * Pure RFC 4648 base64 decoder safe for multi-megabyte strings. Ignores ASCII whitespace.
 */
export function base64ToBytes(b64: string): Uint8Array {
  if (b64.length === 0) return new Uint8Array(0);
  // First pass: validate length and compute exact decoded byte count.
  let validChars = 0;
  let padChars = 0;
  for (let i = 0; i < b64.length; i++) {
    const code = b64.charCodeAt(i);
    if (code === 32 || code === 10 || code === 13 || code === 9) continue;
    if (code === 61) {
      padChars++;
      validChars++;
      continue;
    }
    if (padChars > 0 || code >= 128 || BASE64_LOOKUP[code] === -1) {
      throw new Error(`Invalid base64 character at index ${i}`);
    }
    validChars++;
  }
  if (validChars === 0) return new Uint8Array(0);
  if (validChars % 4 !== 0 || padChars > 2) {
    throw new Error("Invalid base64 length or padding");
  }

  const outLen = (validChars / 4) * 3 - padChars;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let acc = 0;
  let groupCount = 0;
  for (let i = 0; i < b64.length; i++) {
    const code = b64.charCodeAt(i);
    if (code === 32 || code === 10 || code === 13 || code === 9) continue;
    const val = code === 61 ? 0 : BASE64_LOOKUP[code];
    acc = (acc << 6) | val;
    groupCount++;
    if (groupCount === 4) {
      if (outPos < outLen) out[outPos++] = (acc >> 16) & 0xff;
      if (outPos < outLen) out[outPos++] = (acc >> 8) & 0xff;
      if (outPos < outLen) out[outPos++] = acc & 0xff;
      acc = 0;
      groupCount = 0;
    }
  }
  return out;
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
  token: string;
  playerId: number;
  simVersion: number;
  contentVersion: number;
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
  playerId?: number;
  autoReconnect?: boolean;
  createSocket?: (url: string) => SocketLike;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  sessionStorage?: StorageLike | null;
  onWelcome?: (msg: WelcomeMessage) => void;
  onReject?: (msg: RejectMessage, friendlyMessage: string) => void;
  onStart?: (msg: StartControlMessage) => void;
  onTurn?: (msg: TurnPacket) => void;
  onInputDelay?: (msg: InputDelayControlMessage) => void;
  onDesync?: (msg: DesyncControlMessage) => void;
  onQuickPing?: (msg: QuickPingControlMessage) => void;
  onSnapshotRequest?: (msg: SnapshotRequestControlMessage) => void;
  onResume?: (snapshotBytes: Uint8Array, bufferedTurns: TurnPacket[], meta: ResumeStateControlMessage) => void;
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
      typeof rec.contentVersion !== "number"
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

function buildRelaySocketUrl(relayUrl: string, matchId: string): string {
  const sep = relayUrl.includes("?") ? "&" : "?";
  return `${relayUrl}${sep}match=${encodeURIComponent(matchId)}`;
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
  | "onSnapshotRequest"
  | "onResume"
  | "onStateChange"
  | "onRtt"
  | "onError"
>;

export class RelayClient {
  private opts: RelayClientOptions;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly now: () => number;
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
  private awaitingResumeSnapshot = false;
  private closedByUser = false;
  private rejected = false;
  private reconnectTimer: unknown = null;
  private pingNonce = 0;
  private readonly pendingPings = new Map<number, number>();
  private bufferedTurns: TurnPacket[] = [];

  constructor(opts: RelayClientOptions) {
    this.opts = opts;
    this.createSocket = opts.createSocket ?? ((url) => new WebSocket(url) as unknown as SocketLike);
    this.now = opts.now ?? (() => Date.now());
    this.setTimer = opts.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimer =
      opts.clearTimer ??
      ((handle) => {
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
    this.storage = opts.sessionStorage === undefined ? defaultSessionStorage() : opts.sessionStorage;
    this.autoReconnect = opts.autoReconnect ?? true;
    this._playerId = opts.playerId ?? null;
    if (opts.resume) {
      this.awaitingResumeSnapshot = true;
    }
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

  get bufferedTurnCount(): number {
    return this.bufferedTurns.length;
  }

  connect(): void {
    if (
      this.socket &&
      (this.socket.readyState === READY_STATE_CONNECTING || this.socket.readyState === READY_STATE_OPEN)
    ) {
      return;
    }
    this.cancelReconnectTimer();
    this.closedByUser = false;
    this.rejected = false;
    this.openSocket();
  }

  submit(targetTick: number, commands: Command[]): boolean {
    return this.sendBinary(encodeMessage({ type: MsgType.Submit, targetTick, commands }));
  }

  sendHash(tick: number, hash: number): boolean {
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

  sendSnapshot(tick: number, hash: number, bytes: Uint8Array): boolean {
    const msg: SnapshotUploadControlMessage = {
      type: "snapshotUpload",
      tick,
      hash: hash >>> 0,
      dataBase64: bytesToBase64(bytes),
    };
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

  checkStall(nowMs: number = this.now()): boolean {
    if (!this._started || this._state !== "connected" || this._lastTurnAtMs === null) {
      return false;
    }
    return nowMs - this._lastTurnAtMs > STALL_THRESHOLD_MS;
  }

  close(clearStorage = false): void {
    this.closedByUser = true;
    this.cancelReconnectTimer();
    this.pendingPings.clear();
    this.bufferedTurns = [];
    this.isReconnecting = false;
    this.awaitingResumeSnapshot = false;
    if (clearStorage) {
      clearActiveMatch(this.storage);
    }
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      this.detachSocket(ws);
      ws.close(1000, "client close");
    }
    if (this._state !== "rejected") {
      this.setState("closed");
    }
  }

  private openSocket(): void {
    const url = buildRelaySocketUrl(this.opts.relayUrl, this.opts.matchId);
    this.setState(this.isReconnecting ? "reconnecting" : "connecting");

    const ws = this.createSocket(url);
    ws.binaryType = "arraybuffer";
    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) return;
      const resume = this.isReconnecting || Boolean(this.opts.resume);
      const playerId = resume ? (this._playerId ?? this.opts.playerId) : this.opts.playerId;
      const hello = makeHello({
        simVersion: this.opts.simVersion,
        contentVersion: this.opts.contentVersion,
        matchId: this.opts.matchId,
        token: this.opts.token ?? "",
        clientBuild: this.opts.clientBuild ?? "dev",
        resume: resume ? true : undefined,
        playerId: playerId !== undefined && playerId !== null ? playerId : undefined,
        role: this.opts.role,
      });
      ws.send(JSON.stringify(hello));
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) return;
      this.handleMessage(event.data);
    };

    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.detachSocket(ws);
      this.socket = null;
      this.pendingPings.clear();
      this.handleUnexpectedClose();
    };

    ws.onerror = () => {
      if (this.socket !== ws) return;
      this.opts.onError?.(new Error("Relay socket error"));
    };
  }

  private detachSocket(ws: SocketLike): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  }

  private handleUnexpectedClose(): void {
    if (this.closedByUser || this.rejected || !this.hasWelcomed || !this.autoReconnect) {
      if (this._state !== "rejected") {
        this.setState("closed");
      }
      return;
    }
    const idx = Math.min(this._reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1);
    const delayMs = RECONNECT_BACKOFF_MS[idx] ?? 4000;
    this._reconnectAttempt += 1;
    this.isReconnecting = true;
    this.awaitingResumeSnapshot = true;
    this.setState("reconnecting");
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      if (this.closedByUser || this.rejected) return;
      this.openSocket();
    }, delayMs);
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
        const welcome = msg as unknown as WelcomeMessage;
        this.hasWelcomed = true;
        this._playerId = welcome.playerId;
        this._inputDelayTicks = welcome.inputDelayTicks;
        if (!this.awaitingResumeSnapshot) {
          this._reconnectAttempt = 0;
        }
        this.isReconnecting = false;
        saveActiveMatch(
          {
            matchId: this.opts.matchId,
            relayUrl: this.opts.relayUrl,
            token: this.opts.token ?? "",
            playerId: welcome.playerId,
            simVersion: this.opts.simVersion,
            contentVersion: this.opts.contentVersion >>> 0,
          },
          this.storage,
        );
        this.setState("connected");
        this.opts.onWelcome?.(welcome);
        break;
      }
      case "reject": {
        const reject = msg as unknown as RejectMessage;
        this.rejected = true;
        this.closedByUser = true;
        this.cancelReconnectTimer();
        clearActiveMatch(this.storage);
        this.setState("rejected");
        this.opts.onReject?.(reject, rejectReasonMessage(reject.reason));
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
      case "snapshotRequest": {
        this.opts.onSnapshotRequest?.(msg as unknown as SnapshotRequestControlMessage);
        break;
      }
      case "resumeState": {
        const resume = msg as unknown as ResumeStateControlMessage;
        let snapshotBytes: Uint8Array | null;
        try {
          snapshotBytes = resume.data === null ? null : base64ToBytes(resume.data);
        } catch (err) {
          this.opts.onError?.(err instanceof Error ? err : new Error("Failed to decode resume snapshot"));
          return;
        }
        const flushed = this.bufferedTurns.slice().sort((a, b) => a.tick - b.tick);
        this.bufferedTurns = [];
        this.awaitingResumeSnapshot = false;
        this._reconnectAttempt = 0;
        this._started = true;
        this._lastTurnAtMs = this.now();
        if (resume.tick > this._highestTurnTick) {
          this._highestTurnTick = resume.tick;
        }
        if (snapshotBytes === null) {
          // No snapshot: the turns start at tick 0 and apply as they are.
          for (const turn of flushed) this.opts.onTurn?.(turn);
        } else {
          this.opts.onResume?.(snapshotBytes, flushed, resume);
        }
        break;
      }
      default:
        break;
    }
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
        if (msg.tick > this._highestTurnTick) {
          this._highestTurnTick = msg.tick;
        }
        if (this.awaitingResumeSnapshot) {
          this.bufferedTurns.push(msg);
        } else {
          this.opts.onTurn?.(msg);
        }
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

  private sendBinary(bytes: Uint8Array): boolean {
    if (!this.socket || this.socket.readyState !== READY_STATE_OPEN) return false;
    this.socket.send(bytes);
    return true;
  }

  private sendJson(payload: unknown): boolean {
    if (!this.socket || this.socket.readyState !== READY_STATE_OPEN) return false;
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
