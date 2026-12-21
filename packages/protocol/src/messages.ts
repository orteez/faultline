/**
 * Message framing. Binary frames start with a u8 msgType (see WIRE.md §3):
 *
 *   TURN   (1): u32 tick | u16 cmdCount | Command[cmdCount]       server → client
 *   SUBMIT (2): u32 targetTick | u16 cmdCount | Command[cmdCount] client → server
 *   HASH   (3): u32 tick | u32 stateHash                          client → server
 *   PING   (4): u32 nonce
 *   PONG   (5): u32 nonce
 *
 * Handshake/control messages are JSON text frames.
 */
import { type Command, commandSize, ProtocolError, readCommand, writeCommand } from "./commands.ts";
import type {
  CaughtUpControlMessage,
  MatchEndControlMessage,
  MatchResultControlMessage,
  ResumeStateControlMessage,
  SnapshotRejectedControlMessage,
} from "./control.ts";
import { type MatchDescriptor, validateDescriptor } from "./descriptor.ts";
import { CONTENT_VERSION_PLACEHOLDER, PROTOCOL_VERSION } from "./version.ts";

export const MsgType = {
  Turn: 1,
  Submit: 2,
  Hash: 3,
  Ping: 4,
  Pong: 5,
} as const;
export type MsgType = (typeof MsgType)[keyof typeof MsgType];

export const MAX_COMMANDS_PER_PACKET = 0xffff;

/** A server-ordered lockstep turn: the commands to apply at `tick`. */
export interface TurnPacket {
  type: typeof MsgType.Turn;
  tick: number;
  commands: Command[];
}
export interface SubmitPacket {
  type: typeof MsgType.Submit;
  targetTick: number;
  commands: Command[];
}
export interface HashPacket {
  type: typeof MsgType.Hash;
  tick: number;
  hash: number;
}
export interface PingPacket {
  type: typeof MsgType.Ping | typeof MsgType.Pong;
  nonce: number;
}
export type BinaryMessage = TurnPacket | SubmitPacket | HashPacket | PingPacket;

function commandListSize(commands: readonly Command[]): number {
  if (commands.length > MAX_COMMANDS_PER_PACKET) throw new ProtocolError("too many commands");
  let n = 0;
  for (const c of commands) n += commandSize(c);
  return n;
}

export function encodeMessage(msg: BinaryMessage): Uint8Array {
  switch (msg.type) {
    case MsgType.Turn:
    case MsgType.Submit: {
      const out = new Uint8Array(7 + commandListSize(msg.commands));
      const v = new DataView(out.buffer);
      v.setUint8(0, msg.type);
      v.setUint32(1, msg.type === MsgType.Turn ? msg.tick : msg.targetTick, true);
      v.setUint16(5, msg.commands.length, true);
      let o = 7;
      for (const c of msg.commands) o = writeCommand(v, o, c);
      return out;
    }
    case MsgType.Hash: {
      const out = new Uint8Array(9);
      const v = new DataView(out.buffer);
      v.setUint8(0, msg.type);
      v.setUint32(1, msg.tick, true);
      v.setUint32(5, msg.hash >>> 0, true);
      return out;
    }
    case MsgType.Ping:
    case MsgType.Pong: {
      const out = new Uint8Array(5);
      const v = new DataView(out.buffer);
      v.setUint8(0, msg.type);
      v.setUint32(1, msg.nonce >>> 0, true);
      return out;
    }
    default:
      throw new ProtocolError(`unknown msgType ${(msg as { type: number }).type}`);
  }
}

export function decodeMessage(bytes: Uint8Array): BinaryMessage {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 1) throw new ProtocolError("empty frame");
  const type = v.getUint8(0);
  const need = (n: number) => {
    if (bytes.byteLength < n) throw new ProtocolError(`frame too short for msgType ${type}`);
  };
  switch (type) {
    case MsgType.Turn:
    case MsgType.Submit: {
      need(7);
      const tick = v.getUint32(1, true);
      const count = v.getUint16(5, true);
      const commands: Command[] = [];
      let o = 7;
      for (let i = 0; i < count; i++) {
        const [cmd, next] = readCommand(v, o);
        commands.push(cmd);
        o = next;
      }
      if (o !== bytes.byteLength) throw new ProtocolError("trailing bytes after commands");
      return type === MsgType.Turn
        ? { type: MsgType.Turn, tick, commands }
        : { type: MsgType.Submit, targetTick: tick, commands };
    }
    case MsgType.Hash:
      need(9);
      return { type: MsgType.Hash, tick: v.getUint32(1, true), hash: v.getUint32(5, true) };
    case MsgType.Ping:
    case MsgType.Pong:
      need(5);
      return { type, nonce: v.getUint32(1, true) };
    default:
      throw new ProtocolError(`unknown msgType ${type}`);
  }
}

// ---------------------------------------------------------------- handshake (JSON)

export interface HelloMessage {
  type: "hello";
  protocolVersion: number;
  simVersion: number;
  /** u32 FNV-1a of canonical content JSON. */
  contentVersion: number;
  matchId: string;
  token: string;
  clientBuild: string;
  resume?: boolean;
  /** Required by the relay when `resume` is true (ADR-0028): the token from the last `welcome`. */
  resumeToken?: string;
  /** Ignored by the relay on resume; the token names the slot. */
  playerId?: number;
  role?: "player" | "spectator";
  /** Read only by an unverified development relay, which takes the first joiner's (ADR-0026). */
  descriptor?: MatchDescriptor;
}

export interface WelcomeMessage {
  type: "welcome";
  playerId: number;
  descriptor: MatchDescriptor;
  /** 32 lowercase hex chars (128 bits), or "" when this connection cannot resume. */
  resumeToken: string;
  tickHz: number;
  inputDelayTicks: number;
  hashIntervalTicks: number;
  startTick: number;
}

export const RejectReason = [
  "protocol_mismatch",
  "sim_mismatch",
  "content_mismatch",
  "match_full",
  "bad_token",
  "match_not_found",
  "setup_mismatch",
  "bad_resume_token",
  "slot_claimed",
  "match_ended",
  "server_draining",
] as const;

const RESUME_TOKEN_PATTERN = /^[0-9a-f]{32}$/;
export type RejectReason = (typeof RejectReason)[number];

export interface RejectMessage {
  type: "reject";
  reason: RejectReason;
}

export interface StartControlMessage {
  type: "start";
  startTick: number;
  players: number[];
}

export interface InputDelayControlMessage {
  type: "inputDelay";
  ticks: number;
}

export interface DesyncControlMessage {
  type: "desync";
  tick: number;
  hashes: { playerId: number; hash: number }[];
}

export type QuickPingKind = "attack" | "defend" | "terraform" | "omw" | "danger";

export interface QuickPingControlMessage {
  type: "quickPing";
  playerId?: number;
  kind: QuickPingKind;
  x: number;
  y: number;
  tick?: number;
}

export interface SnapshotRequestControlMessage {
  type: "snapshotRequest";
  tick: number;
}

export interface SnapshotUploadControlMessage {
  type: "snapshotUpload";
  tick: number;
  hash: number;
  dataBase64: string;
}

export type RelayControlMessage =
  | StartControlMessage
  | InputDelayControlMessage
  | DesyncControlMessage
  | QuickPingControlMessage
  | SnapshotRequestControlMessage
  | SnapshotUploadControlMessage
  | ResumeStateControlMessage
  | SnapshotRejectedControlMessage
  | CaughtUpControlMessage
  | MatchResultControlMessage
  | MatchEndControlMessage;

export type HandshakeMessage = HelloMessage | WelcomeMessage | RejectMessage;

export function makeHello(opts: {
  simVersion: number;
  contentVersion?: number;
  matchId: string;
  token?: string;
  clientBuild: string;
  resume?: boolean;
  resumeToken?: string;
  playerId?: number;
  role?: "player" | "spectator";
  descriptor?: MatchDescriptor;
}): HelloMessage {
  const msg: HelloMessage = {
    type: "hello",
    protocolVersion: PROTOCOL_VERSION,
    simVersion: opts.simVersion,
    contentVersion: (opts.contentVersion ?? CONTENT_VERSION_PLACEHOLDER) >>> 0,
    matchId: opts.matchId,
    token: opts.token ?? "",
    clientBuild: opts.clientBuild,
  };
  if (opts.resume !== undefined) msg.resume = opts.resume;
  if (opts.resumeToken) msg.resumeToken = opts.resumeToken;
  if (opts.playerId !== undefined) msg.playerId = opts.playerId;
  if (opts.role !== undefined) msg.role = opts.role;
  if (opts.descriptor !== undefined) msg.descriptor = opts.descriptor;
  return msg;
}

/** Parses and minimally validates a JSON control frame. */
export function parseHandshake(text: string): HandshakeMessage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProtocolError("handshake is not valid JSON");
  }
  if (typeof raw !== "object" || raw === null) throw new ProtocolError("handshake must be an object");
  const m = raw as Record<string, unknown>;
  const int = (k: string) => {
    if (typeof m[k] !== "number" || !Number.isInteger(m[k]))
      throw new ProtocolError(`handshake.${k} must be an integer`);
  };
  switch (m.type) {
    case "hello":
      for (const k of ["protocolVersion", "simVersion", "contentVersion"]) int(k);
      if (
        m.resumeToken !== undefined &&
        !(typeof m.resumeToken === "string" && RESUME_TOKEN_PATTERN.test(m.resumeToken))
      )
        throw new ProtocolError("handshake.resumeToken is malformed");
      if (m.descriptor !== undefined)
        return { ...m, descriptor: validateDescriptor(m.descriptor) } as unknown as HelloMessage;
      return m as unknown as HelloMessage;
    case "welcome":
      for (const k of ["playerId", "tickHz", "inputDelayTicks", "hashIntervalTicks", "startTick"]) int(k);
      if (m.resumeToken !== "" && !(typeof m.resumeToken === "string" && RESUME_TOKEN_PATTERN.test(m.resumeToken)))
        throw new ProtocolError("handshake.resumeToken is malformed");
      return { ...m, descriptor: validateDescriptor(m.descriptor) } as unknown as WelcomeMessage;
    case "reject":
      if (!RejectReason.includes(m.reason as RejectReason)) throw new ProtocolError("unknown reject reason");
      return m as unknown as RejectMessage;
    default:
      throw new ProtocolError(`unknown handshake type ${String(m.type)}`);
  }
}

/** Server-side style check, shared so the TS headless relay/tests behave like Go. */
export function checkHello(
  hello: HelloMessage,
  expected: { simVersion?: number; contentVersion?: number },
): RejectReason | null {
  if (hello.protocolVersion !== PROTOCOL_VERSION) return "protocol_mismatch";
  if (expected.simVersion !== undefined && hello.simVersion !== expected.simVersion) return "sim_mismatch";
  if (expected.contentVersion !== undefined && hello.contentVersion >>> 0 !== expected.contentVersion >>> 0)
    return "content_mismatch";
  return null;
}
