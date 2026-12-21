/**
 * FLR2, the one replay container (ADR-0027). Layout and strictness rules: ../REPLAY.md.
 * Mirrored in server/internal/protocol/replay.go.
 *
 * Works on uncompressed bytes; hosts apply gzip (node:zlib, CompressionStream).
 * The encoding is canonical: every accepted input re-encodes to identical bytes.
 */
import { type Command, commandSize, ProtocolError, readCommand, writeCommand } from "./commands.ts";
import { encodeDescriptor, type MatchDescriptor, parseDescriptor } from "./descriptor.ts";

export const REPLAY_FORMAT_VERSION = 2;
/** Largest uncompressed replay. Hosts should also pass it as the gunzip output limit. */
export const MAX_REPLAY_BYTES = 16 * 1024 * 1024;
export const MAX_REPLAY_MAP_BYTES = 1024 * 1024;
export const MAX_REPLAY_DESCRIPTOR_BYTES = 4096;
export const MAX_REPLAY_NAME_BYTES = 24;
export const MAX_REPLAY_COMMANDS_PER_TURN = 255;

/** How the match ended. 1..3 are the sim's win conditions, 4..8 the relay's other endings (ADR-0030). */
export const ReplayResult = {
  Unknown: 0,
  Elimination: 1,
  Control: 2,
  Timeout: 3,
  Unresolved: 4,
  Abandoned: 5,
  Desync: 6,
  TimeLimit: 7,
  RelayShutdown: 8,
} as const;
export type ReplayResult = (typeof ReplayResult)[keyof typeof ReplayResult];

export interface ReplayName {
  slot: number;
  /** 1..24 UTF-8 bytes. Untrusted display text. */
  name: string;
}
export interface ReplayTurn {
  tick: number;
  commands: Command[];
}
export interface ReplayCheckpoint {
  tick: number;
  /** `stateHash()` after `tick` ticks. */
  hash: number;
}

export interface Replay {
  descriptor: MatchDescriptor;
  /** FMAP bytes, only for maps that do not ship with the game. FNV-1a must equal `descriptor.map.hash`. */
  map?: Uint8Array;
  startedAtUnixMs: number;
  /** Ascending slot order. */
  names: ReplayName[];
  /** Strictly ascending ticks, all `< endTick`. The encoder drops turns without commands. */
  turns: ReplayTurn[];
  /** Strictly ascending ticks `<= endTick`, the first one tick 0. */
  checkpoints: ReplayCheckpoint[];
  endTick: number;
  result: ReplayResult;
  /** -1 when there is no winner. */
  winnerTeam: number;
  /** State hash at `endTick`; 0 when the writer does not know it. */
  finalHash: number;
}

export class ReplayCodecError extends ProtocolError {
  override name = "ReplayCodecError";
}

function fail(what: string): never {
  throw new ReplayCodecError(`replay: ${what}`);
}

const MAGIC = [0x46, 0x4c, 0x52, 0x32]; // "FLR2"

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** CRC-32 (IEEE), as in zlib and Go's hash/crc32. */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  return h;
}

// encodeURIComponent/decodeURIComponent are strict UTF-8 codecs that need no DOM or Node globals.
function utf8Encode(s: string): number[] {
  let escaped: string;
  try {
    escaped = encodeURIComponent(s);
  } catch {
    fail("name has a lone surrogate");
  }
  const out: number[] = [];
  for (let i = 0; i < escaped.length; i++) {
    if (escaped[i] === "%") {
      out.push(Number.parseInt(escaped.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(escaped.charCodeAt(i));
  }
  return out;
}

function utf8Decode(bytes: Uint8Array): string {
  let escaped = "";
  for (const b of bytes) escaped += `%${b.toString(16).padStart(2, "0")}`;
  try {
    return decodeURIComponent(escaped);
  } catch {
    fail("name is not valid UTF-8");
  }
}

/** Cuts a display name to what FLR2 can store, on a code point boundary. May return "" (then omit it). */
export function truncateReplayName(name: string): string {
  let out = "";
  let size = 0;
  for (const ch of name) {
    const code = ch.codePointAt(0) as number;
    const c = code >= 0xd800 && code <= 0xdfff ? "\ufffd" : ch;
    size += utf8Encode(c).length;
    if (size > MAX_REPLAY_NAME_BYTES) break;
    out += c;
  }
  return out;
}

class Writer {
  private buf = new Uint8Array(1024);
  private view = new DataView(this.buf.buffer);
  length = 0;

  private reserve(n: number): number {
    const at = this.length;
    this.length += n;
    if (this.length > MAX_REPLAY_BYTES) fail("too large");
    if (this.length > this.buf.length) {
      const next = new Uint8Array(Math.max(this.buf.length * 2, this.length));
      next.set(this.buf);
      this.buf = next;
      this.view = new DataView(next.buffer);
    }
    return at;
  }
  u8(v: number): void {
    const at = this.reserve(1);
    this.view.setUint8(at, v);
  }
  u16(v: number): void {
    const at = this.reserve(2);
    this.view.setUint16(at, v, true);
  }
  u32(v: number): void {
    const at = this.reserve(4);
    this.view.setUint32(at, v, true);
  }
  u64(v: number): void {
    this.u32(v % 0x100000000);
    this.u32(Math.floor(v / 0x100000000));
  }
  varint(v: number): void {
    let x = v >>> 0;
    while (x >= 0x80) {
      this.u8((x & 0x7f) | 0x80);
      x >>>= 7;
    }
    this.u8(x);
  }
  bytes(b: ArrayLike<number>): void {
    const at = this.reserve(b.length);
    this.buf.set(b, at);
  }
  command(c: Command): void {
    const at = this.reserve(commandSize(c));
    writeCommand(this.view, at, c);
  }
  /** The bytes so far (a view, valid until the next write). */
  written(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }
}

class Reader {
  pos = 0;
  private readonly buf: Uint8Array;
  private readonly view: DataView;

  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  get remaining(): number {
    return this.buf.length - this.pos;
  }
  private take(n: number): number {
    if (n > this.remaining) fail("unexpected end of data");
    const at = this.pos;
    this.pos += n;
    return at;
  }
  u8(): number {
    return this.view.getUint8(this.take(1));
  }
  i8(): number {
    return this.view.getInt8(this.take(1));
  }
  u32(): number {
    return this.view.getUint32(this.take(4), true);
  }
  u64(): number {
    const lo = this.u32();
    const hi = this.u32();
    if (hi > 0x1fffff) fail("u64 above 2^53-1");
    return hi * 0x100000000 + lo;
  }
  /** Minimal unsigned LEB128, u32 range. */
  varint(): number {
    let x = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.u8();
      if (shift === 28 && b > 0x0f) fail("varint overflows u32");
      x += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) {
        if (b === 0 && shift > 0) fail("varint is not minimal");
        return x;
      }
    }
    return fail("varint too long");
  }
  bytes(n: number): Uint8Array {
    const at = this.take(n);
    return this.buf.subarray(at, at + n);
  }
  command(): Command {
    const start = this.pos;
    let cmd: Command;
    let end: number;
    try {
      [cmd, end] = readCommand(this.view, start);
    } catch (e) {
      if (e instanceof ProtocolError) fail(e.message);
      throw e;
    }
    // Canonical form only, e.g. the castPower reserved byte must be 0.
    const again = new Uint8Array(end - start);
    writeCommand(new DataView(again.buffer), 0, cmd);
    for (let i = 0; i < again.length; i++) if (again[i] !== this.buf[start + i]) fail("command is not canonical");
    this.pos = end;
    return cmd;
  }
}

/** Ticks are stored as deltas from the previous entry (the first from 0); all entries after it must advance. */
function readTick(r: Reader, previous: number, what: string): number {
  const delta = r.varint();
  if (previous >= 0 && delta === 0) fail(`${what} ticks must be strictly ascending`);
  const tick = Math.max(previous, 0) + delta;
  if (tick > 0xffffffff) fail(`${what} tick overflows u32`);
  return tick;
}

/** Strictly decodes uncompressed FLR2 bytes. Throws only {@link ReplayCodecError}. */
export function decodeReplay(bytes: Uint8Array): Replay {
  if (bytes.length > MAX_REPLAY_BYTES) fail("too large");
  if (bytes.length < 10 || MAGIC.some((b, i) => bytes[i] !== b)) fail("not an FLR2 file");
  const version = bytes[4] | (bytes[5] << 8);
  if (version !== REPLAY_FORMAT_VERSION) fail(`unsupported formatVersion ${version}`);
  const body = bytes.subarray(0, bytes.length - 4);
  if (new Reader(bytes.subarray(body.length)).u32() !== crc32(body)) fail("crc32 mismatch (corrupt)");

  const r = new Reader(body);
  r.pos = 6;

  const descriptorLength = r.u32();
  if (descriptorLength > MAX_REPLAY_DESCRIPTOR_BYTES) fail("descriptor too large");
  const raw = r.bytes(descriptorLength);
  let descriptor: MatchDescriptor;
  try {
    descriptor = parseDescriptor(String.fromCharCode(...raw));
  } catch (e) {
    if (e instanceof ProtocolError) fail(e.message);
    throw e;
  }
  const canonical = encodeDescriptor(descriptor);
  if (canonical.length !== raw.length || canonical.some((b, i) => b !== raw[i])) fail("descriptor is not canonical");

  const mapLength = r.u32();
  if (mapLength > MAX_REPLAY_MAP_BYTES) fail("map too large");
  const map = mapLength > 0 ? r.bytes(mapLength).slice() : undefined;
  if (map && fnv1a(map) !== descriptor.map.hash) fail("embedded map does not match descriptor.map.hash");

  const startedAtUnixMs = r.u64();

  const names: ReplayName[] = [];
  const nameCount = r.u8();
  for (let i = 0, last = -1; i < nameCount; i++) {
    const slot = r.u8();
    if (slot <= last || slot >= descriptor.slots.length) fail("name slots must be ascending descriptor slots");
    last = slot;
    const length = r.u8();
    if (length < 1 || length > MAX_REPLAY_NAME_BYTES) fail(`name must be 1..${MAX_REPLAY_NAME_BYTES} bytes`);
    names.push({ slot, name: utf8Decode(r.bytes(length)) });
  }

  const turns: ReplayTurn[] = [];
  const turnCount = r.u32();
  for (let i = 0, tick = -1; i < turnCount; i++) {
    tick = readTick(r, tick, "turn");
    const count = r.u8();
    if (count === 0) fail("empty turn");
    const commands: Command[] = [];
    for (let k = 0; k < count; k++) commands.push(r.command());
    turns.push({ tick, commands });
  }

  const checkpoints: ReplayCheckpoint[] = [];
  const hashCount = r.u32();
  for (let i = 0, tick = -1; i < hashCount; i++) {
    tick = readTick(r, tick, "checkpoint");
    checkpoints.push({ tick, hash: r.u32() });
  }

  const endTick = r.u32();
  const result = r.u8() as ReplayResult;
  const winnerTeam = r.i8();
  const finalHash = r.u32();
  if (r.remaining !== 0) fail("trailing bytes");

  if (result > ReplayResult.RelayShutdown) fail(`unknown result ${result}`);
  if (winnerTeam < -1 || winnerTeam > 7) fail("winnerTeam out of range");
  if (checkpoints.length === 0 || checkpoints[0].tick !== 0) fail("the tick 0 checkpoint is missing");
  const last = checkpoints[checkpoints.length - 1];
  if (last.tick > endTick) fail("checkpoint after endTick");
  if (last.tick === endTick && finalHash !== 0 && last.hash !== finalHash) fail("finalHash contradicts checkpoint");
  if (turns.length > 0 && turns[turns.length - 1].tick >= endTick) fail("turn at or after endTick");

  const replay: Replay = {
    descriptor,
    startedAtUnixMs,
    names,
    turns,
    checkpoints,
    endTick,
    result,
    winnerTeam,
    finalHash,
  };
  if (map) replay.map = map;
  return replay;
}

/** True when every field of `input` survived encoding unchanged (DataView silently wraps out-of-range numbers). */
function survived(input: unknown, decoded: unknown): boolean {
  if (typeof input !== "object" || input === null) return Object.is(input, decoded) || input === decoded;
  if (typeof decoded !== "object" || decoded === null) return false;
  const a = input as Record<string, unknown>;
  const b = decoded as Record<string, unknown>;
  if (Array.isArray(input) && (input.length !== (decoded as unknown[]).length || !Array.isArray(decoded))) return false;
  return Object.keys(b).every((k) => k in a) && Object.keys(a).every((k) => survived(a[k], b[k]));
}

/** Encodes to uncompressed FLR2 bytes. Refuses anything `decodeReplay` would not return unchanged. */
export function encodeReplay(replay: Replay): Uint8Array {
  const turns = replay.turns.filter((t) => t.commands.length > 0);
  const w = new Writer();
  w.bytes(MAGIC);
  w.u16(REPLAY_FORMAT_VERSION);

  const descriptor = encodeDescriptor(replay.descriptor);
  w.u32(descriptor.length);
  w.bytes(descriptor);
  w.u32(replay.map?.length ?? 0);
  if (replay.map) w.bytes(replay.map);
  w.u64(replay.startedAtUnixMs);

  if (replay.names.length > 255) fail("too many names");
  w.u8(replay.names.length);
  for (const n of replay.names) {
    const name = utf8Encode(n.name);
    if (name.length > MAX_REPLAY_NAME_BYTES) fail(`name longer than ${MAX_REPLAY_NAME_BYTES} bytes`);
    w.u8(n.slot);
    w.u8(name.length);
    w.bytes(name);
  }

  w.u32(turns.length);
  let previous = 0;
  for (const t of turns) {
    if (t.commands.length > MAX_REPLAY_COMMANDS_PER_TURN) fail(`turn ${t.tick} has more than 255 commands`);
    w.varint(t.tick - previous);
    previous = t.tick;
    w.u8(t.commands.length);
    for (const c of t.commands) w.command(c);
  }

  w.u32(replay.checkpoints.length);
  previous = 0;
  for (const c of replay.checkpoints) {
    w.varint(c.tick - previous);
    previous = c.tick;
    w.u32(c.hash);
  }

  w.u32(replay.endTick);
  w.u8(replay.result);
  w.u8(replay.winnerTeam);
  w.u32(replay.finalHash);
  w.u32(crc32(w.written()));

  const out = w.written().slice();
  const decoded = decodeReplay(out);
  const expected = { ...replay, turns, map: replay.map?.length ? replay.map : undefined };
  if (expected.map === undefined) delete expected.map;
  if (!survived(expected, decoded)) fail("a field is out of range for the format");
  return out;
}
