/**
 * FMAP codecs.
 *
 * Binary .fmap v1 layout (all integers little-endian):
 *
 *   off  size  field
 *   0    4     magic "FMAP"
 *   4    2     u16 format version
 *   6    2     u16 width
 *   8    2     u16 height
 *   10   4     u32 header length N
 *   14   N     UTF-8 canonical JSON {"meta":…, "objects":[…]}
 *   …    4+L   u32 L, RLE(heights)       (see rle.ts)
 *   …    4+L   u32 L, RLE(terrain)
 *   …    4+L   u32 L, RLE(flags)          (Footprint bit stripped: derived at load)
 *   end  4     u32 FNV-1a of every preceding byte (corruption check)
 *
 * The same map always encodes to the same bytes (canonical JSON + maximal runs), so
 * `mapHash` (FNV-1a of the bytes) is a stable map identity for replays and lobbies.
 *
 * JSON form (`mapToJSON`): canonical, 2-space indented, grids as one RLE string per row.
 */
import { canonicalize, canonicalStringify, utf8Decode, utf8Encode } from "./canonical.ts";
import { fnv1a } from "./grid.ts";
import { MapFormatError, migrateRaw, type RawMap } from "./migrate.ts";
import { rleDecode, rleDecodeRows, rleEncode, rleEncodeRows } from "./rle.ts";
import { CellFlag, type FaultlineMap, MAP_FORMAT_VERSION, type MapMeta, type MapObject } from "./types.ts";

const MAGIC = [0x46, 0x4d, 0x41, 0x50]; // "FMAP"
/** Flag bits that are persisted. Footprint is derived from objects at load time. */
export const SAVED_FLAG_MASK = 0xff & ~CellFlag.Footprint;

function savedFlags(flags: Uint8Array): Uint8Array {
  const out = new Uint8Array(flags.length);
  for (let i = 0; i < flags.length; i++) out[i] = flags[i] & SAVED_FLAG_MASK;
  return out;
}

class Writer {
  private buf = new Uint8Array(1024);
  len = 0;
  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  u8(v: number): void {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }
  u16(v: number): void {
    this.u8(v);
    this.u8(v >>> 8);
  }
  u32(v: number): void {
    this.u16(v & 0xffff);
    this.u16(v >>> 16);
  }
  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }
  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

class Reader {
  pos = 0;
  private readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  need(n: number): void {
    if (this.pos + n > this.b.length) throw new MapFormatError("fmap: unexpected end of data");
  }
  u8(): number {
    this.need(1);
    return this.b[this.pos++];
  }
  u16(): number {
    return this.u8() | (this.u8() << 8);
  }
  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    const out = this.b.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

function headerOf(m: FaultlineMap): { meta: MapMeta; objects: MapObject[] } {
  return { meta: m.meta, objects: m.objects };
}

/** Encodes a map as .fmap bytes. Deterministic: equal maps give identical bytes. */
export function encodeMap(m: FaultlineMap): Uint8Array {
  const w = new Writer();
  for (const c of MAGIC) w.u8(c);
  w.u16(MAP_FORMAT_VERSION);
  w.u16(m.width);
  w.u16(m.height);
  const header = utf8Encode(canonicalStringify(headerOf(m)));
  w.u32(header.length);
  w.bytes(header);
  for (const grid of [m.heights, m.terrain, savedFlags(m.flags)]) {
    const rle = rleEncode(grid);
    w.u32(rle.length);
    w.bytes(rle);
  }
  const body = w.result();
  w.u32(fnv1a(body));
  return w.result();
}

/** Decodes .fmap bytes (any supported format version; older versions are migrated). */
export function decodeMap(bytes: Uint8Array): FaultlineMap {
  if (bytes.length < 18) throw new MapFormatError("fmap: file too short");
  for (let i = 0; i < 4; i++) if (bytes[i] !== MAGIC[i]) throw new MapFormatError("fmap: bad magic (not a .fmap file)");
  const bodyLen = bytes.length - 4;
  const r = new Reader(bytes);
  r.pos = bodyLen;
  const checksum = r.u32();
  if (checksum !== fnv1a(bytes.subarray(0, bodyLen)))
    throw new MapFormatError("fmap: checksum mismatch (corrupt file)");
  r.pos = 4;
  const format = r.u16();
  // Byte layout is shared by every version so far; future layouts branch on `format` here.
  const width = r.u16();
  const height = r.u16();
  const headerLen = r.u32();
  let header: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(utf8Decode(r.bytes(headerLen)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("header must be an object");
    }
    header = parsed as Record<string, unknown>;
  } catch (e) {
    throw new MapFormatError(`fmap: bad header JSON (${(e as Error).message})`);
  }
  const n = width * height;
  const grids: Uint8Array[] = [];
  for (let g = 0; g < 3; g++) {
    const len = r.u32();
    try {
      grids.push(rleDecode(r.bytes(len), n));
    } catch (e) {
      if (e instanceof MapFormatError) throw e;
      throw new MapFormatError(`fmap: ${(e as Error).message}`);
    }
  }
  if (r.pos !== bodyLen) throw new MapFormatError("fmap: trailing bytes before checksum");
  return rawToMap(
    migrateRaw({
      format,
      meta: header.meta as Record<string, unknown>,
      width,
      height,
      heights: grids[0],
      terrain: grids[1],
      flags: grids[2],
      objects: header.objects as unknown[],
    }),
  );
}

function rawToMap(raw: RawMap): FaultlineMap {
  if (raw.meta === null || typeof raw.meta !== "object" || Array.isArray(raw.meta)) {
    throw new MapFormatError("map: meta must be an object");
  }
  if (!Array.isArray(raw.objects)) throw new MapFormatError("map: objects must be an array");
  for (const o of raw.objects) {
    const ob = o as Partial<MapObject> | null;
    if (!ob || typeof ob !== "object" || typeof ob.kind !== "string" || typeof ob.id !== "string" || !ob.pos) {
      throw new MapFormatError("map: every object needs kind, id and pos");
    }
  }
  const meta = canonicalize(raw.meta) as MapMeta;
  if (!Array.isArray(meta.disasterPool)) meta.disasterPool = [];
  if (!Array.isArray(meta.tags)) meta.tags = [];
  const flags = raw.flags;
  for (let i = 0; i < flags.length; i++) flags[i] &= SAVED_FLAG_MASK;
  return {
    format: MAP_FORMAT_VERSION,
    meta,
    width: raw.width,
    height: raw.height,
    heights: raw.heights,
    terrain: raw.terrain,
    flags,
    objects: canonicalize(raw.objects) as MapObject[],
  };
}

/** Human-diffable JSON (canonical key order, one RLE string per grid row). Ends with a newline. */
export function mapToJSON(m: FaultlineMap): string {
  const doc = {
    format: MAP_FORMAT_VERSION,
    meta: m.meta,
    width: m.width,
    height: m.height,
    objects: m.objects,
    heights: rleEncodeRows(m.heights, m.width, m.height),
    terrain: rleEncodeRows(m.terrain, m.width, m.height),
    flags: rleEncodeRows(savedFlags(m.flags), m.width, m.height),
  };
  return `${canonicalStringify(doc, 2)}\n`;
}

export function mapFromJSON(s: string): FaultlineMap {
  let doc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(s);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new MapFormatError("map json: expected object");
    }
    doc = parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof MapFormatError) throw e;
    throw new MapFormatError(`map json: ${(e as Error).message}`);
  }
  const width = doc.width;
  const height = doc.height;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isInteger(width) ||
    !Number.isInteger(height)
  ) {
    throw new MapFormatError("map json: width/height must be integers");
  }
  if (width <= 0 || height <= 0 || width > 0xffff || height > 0xffff) {
    throw new MapFormatError("map json: width/height out of range");
  }
  const grid = (key: string): Uint8Array => {
    try {
      return rleDecodeRows(doc[key] as string[], width, height);
    } catch (e) {
      throw new MapFormatError(`map json: ${key}: ${(e as Error).message}`);
    }
  };
  return rawToMap(
    migrateRaw({
      format: doc.format as number,
      meta: doc.meta as Record<string, unknown>,
      width,
      height,
      heights: grid("heights"),
      terrain: grid("terrain"),
      flags: grid("flags"),
      objects: doc.objects as unknown[],
    }),
  );
}

/** Map identity: FNV-1a 32 over the canonical .fmap bytes. Stored in replays and lobby settings. */
export function mapHash(m: FaultlineMap): number {
  return fnv1a(encodeMap(m));
}

/** Hex form of mapHash (8 lowercase hex digits), as used in maps/index.json. */
export function mapHashHex(m: FaultlineMap): string {
  return mapHash(m).toString(16).padStart(8, "0");
}
