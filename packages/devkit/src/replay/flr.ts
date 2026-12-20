/**
 * `.flr` binary replay (ADR-0014 §1) — PROVISIONAL devkit implementation.
 *
 * Owned long-term by WS-NET (the relay writes the authoritative file). Until that lands this
 * codec lets tools exchange compact replays. Choices the ADR leaves open, fixed here:
 *   - mapId 0 = procedural gray-box map; then mapHash = width | height << 16.
 *   - body = u32 turnCount, turns…, u32 hashCount, u32 hash × hashCount (hash k is at tick k·hashInterval).
 *   - turn = varint tickDelta (vs previous turn, first vs startTick) | u8 count | count × (u8 slot, command bytes).
 *   - players: one entry per slot; leader/faction/name are placeholders until lobbies exist.
 *   - crc32 covers every byte before it; the whole file is gzipped.
 */
import { crc32, gunzipSync, gzipSync } from "node:zlib";
import { type Command, commandSize, readCommand, writeCommand } from "@faultline/protocol";
import { GOLDEN_FORMAT, type ReplayDoc, ReplayFormatError, type Turn } from "./format.ts";

const MAGIC = [0x46, 0x4c, 0x52, 0x31]; // "FLR1"
export const FLR_FORMAT_VERSION = 1;
const MODES = ["1v1", "2v2", "3v3", "coop", "blitz", "ffa3", "ffa4"];

class Writer {
  buf = new Uint8Array(1024);
  view = new DataView(this.buf.buffer);
  o = 0;
  ensure(n: number) {
    if (this.o + n <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.o + n));
    next.set(this.buf);
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  u8(v: number) {
    this.ensure(1);
    this.view.setUint8(this.o++, v);
  }
  u16(v: number) {
    this.ensure(2);
    this.view.setUint16(this.o, v, true);
    this.o += 2;
  }
  u32(v: number) {
    this.ensure(4);
    this.view.setUint32(this.o, v >>> 0, true);
    this.o += 4;
  }
  u64(v: number) {
    this.ensure(8);
    this.view.setBigUint64(this.o, BigInt(v), true);
    this.o += 8;
  }
  varint(v: number) {
    let x = v >>> 0;
    while (x >= 0x80) {
      this.u8((x & 0x7f) | 0x80);
      x >>>= 7;
    }
    this.u8(x);
  }
  str(s: string, max: number) {
    const b = new TextEncoder().encode(s).slice(0, max);
    this.u8(b.length);
    this.ensure(b.length);
    this.buf.set(b, this.o);
    this.o += b.length;
  }
  command(c: Command) {
    this.ensure(commandSize(c));
    this.o = writeCommand(this.view, this.o, c);
  }
  bytes() {
    return this.buf.slice(0, this.o);
  }
}

class Reader {
  o = 0;
  readonly buf: Uint8Array;
  readonly view: DataView;
  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  private need(n: number) {
    if (n < 0 || this.o + n > this.buf.length) throw new ReplayFormatError("unexpected end of replay data");
  }
  u8() {
    this.need(1);
    return this.view.getUint8(this.o++);
  }
  u16() {
    this.need(2);
    const v = this.view.getUint16(this.o, true);
    this.o += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.view.getUint32(this.o, true);
    this.o += 4;
    return v;
  }
  u64() {
    this.need(8);
    const v = this.view.getBigUint64(this.o, true);
    this.o += 8;
    return Number(v);
  }
  varint() {
    let x = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.u8();
      x |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return x >>> 0;
    }
    throw new ReplayFormatError("varint too long");
  }
  str() {
    const n = this.u8();
    this.need(n);
    const s = new TextDecoder().decode(this.buf.subarray(this.o, this.o + n));
    this.o += n;
    return s;
  }
  command(): Command {
    try {
      const [c, end] = readCommand(this.view, this.o);
      this.o = end;
      return c;
    } catch (e) {
      if (e instanceof ReplayFormatError) throw e;
      throw new ReplayFormatError((e as Error).message);
    }
  }
}

export function encodeFlr(doc: ReplayDoc): Uint8Array {
  const w = new Writer();
  for (const b of MAGIC) w.u8(b);
  w.u16(FLR_FORMAT_VERSION);
  w.u16(doc.versions.sim);
  w.u16(doc.versions.protocol);
  w.u32(doc.versions.content);
  w.u32(doc.seed);
  w.u32(0); // mapId: procedural
  w.u32((doc.config.width & 0xffff) | ((doc.config.height & 0xffff) << 16));
  w.u8(Math.max(0, MODES.indexOf(doc.mode)));
  w.u8(0); // events: off
  w.u8(doc.config.players);
  for (let p = 0; p < doc.config.players; p++) {
    w.u8(p);
    w.u8(p);
    w.u16(0);
    w.u8(0);
    w.u8(p);
    w.str(`Player ${p + 1}`, 24);
    w.u32(0);
  }
  w.u16(doc.hashInterval);
  w.u32(0); // startTick
  w.u64(0); // startedAtUnixMs (0 keeps files reproducible)
  const turns = doc.commands.filter((t) => t.commands.length > 0);
  w.u32(turns.length);
  let prev = 0;
  for (const t of turns) {
    if (t.commands.length > 255) throw new ReplayFormatError(`turn ${t.tick} has > 255 commands`);
    w.varint(t.tick - prev);
    prev = t.tick;
    w.u8(t.commands.length);
    for (const c of t.commands) {
      w.u8(c.player);
      w.command(c);
    }
  }
  const hashes = doc.checkpoints.filter((c) => c.tick % doc.hashInterval === 0);
  w.u32(hashes.length);
  for (let k = 0; k < hashes.length; k++) {
    if (hashes[k].tick !== k * doc.hashInterval) throw new ReplayFormatError("checkpoint hashes must be contiguous");
    w.u32(hashes[k].hash);
  }
  const final = doc.checkpoints[doc.checkpoints.length - 1];
  w.u32(doc.ticks);
  w.u8(0); // result: unknown
  w.u8(0); // winnerMask
  w.u32(final && final.tick === doc.ticks ? final.hash : 0);
  const body = w.bytes();
  const out = new Writer();
  out.ensure(body.length + 4);
  out.buf.set(body);
  out.o = body.length;
  out.u32(crc32(body));
  return gzipSync(out.bytes(), { level: 9 });
}

export function decodeFlr(file: Uint8Array, name = "replay.flr"): ReplayDoc {
  let raw: Uint8Array;
  try {
    raw = gunzipSync(file);
  } catch (e) {
    throw new ReplayFormatError(`${name}: invalid gzip stream (${(e as Error).message})`);
  }
  if (raw.length < 8 || MAGIC.some((b, i) => raw[i] !== b)) throw new ReplayFormatError(`${name}: not an FLR1 file`);
  const crc = new DataView(raw.buffer, raw.byteOffset + raw.length - 4, 4).getUint32(0, true);
  const body = raw.subarray(0, raw.length - 4);
  if (crc32(body) !== crc) throw new ReplayFormatError(`${name}: crc32 mismatch (corrupt)`);
  const r = new Reader(body);
  r.o = 4;
  const fmt = r.u16();
  if (fmt !== FLR_FORMAT_VERSION) throw new ReplayFormatError(`${name}: unsupported formatVersion ${fmt}`);
  const versions = { sim: r.u16(), protocol: r.u16(), content: r.u32() };
  const seed = r.u32();
  const mapId = r.u32();
  const mapHash = r.u32();
  if (mapId !== 0) throw new ReplayFormatError(`${name}: authored maps (mapId ${mapId}) are not supported yet`);
  const mode = MODES[r.u8()] ?? "1v1";
  r.u8();
  const players = r.u8();
  for (let p = 0; p < players; p++) {
    r.u8();
    r.u8();
    r.u16();
    r.u8();
    r.u8();
    r.str();
    r.u32();
  }
  const hashInterval = r.u16();
  const startTick = r.u32();
  r.u64();
  const nTurns = r.u32();
  const commands: Turn[] = [];
  let tick = startTick;
  for (let i = 0; i < nTurns; i++) {
    tick += r.varint();
    const n = r.u8();
    const cmds: Command[] = [];
    for (let k = 0; k < n; k++) {
      r.u8();
      cmds.push(r.command());
    }
    commands.push({ tick, commands: cmds });
  }
  const nHashes = r.u32();
  const checkpoints = [];
  for (let k = 0; k < nHashes; k++) checkpoints.push({ tick: k * hashInterval, hash: r.u32() });
  const endTick = r.u32();
  r.u8();
  r.u8();
  const finalHash = r.u32();
  if (finalHash !== 0 && !checkpoints.some((c) => c.tick === endTick))
    checkpoints.push({ tick: endTick, hash: finalHash });
  return {
    format: GOLDEN_FORMAT,
    name,
    description: "",
    versions,
    seed,
    mode,
    config: { width: mapHash & 0xffff, height: mapHash >>> 16, players },
    ticks: endTick,
    hashInterval,
    commands,
    checkpoints,
  };
}
