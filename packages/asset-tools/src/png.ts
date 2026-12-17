/**
 * Minimal, dependency-free PNG encoder/decoder (8-bit, non-interlaced) built on node:zlib.
 * Used for atlases, swatch sheets and contact sheets so the pipeline never needs native image libs.
 */
import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array, start = 0, end = data.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = (CRC_TABLE[(c ^ (data[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export type PngColorType = "rgba" | "rgb" | "gray";

const CHANNELS: Record<PngColorType, number> = { rgba: 4, rgb: 3, gray: 1 };
const COLOR_TYPE_CODE: Record<PngColorType, number> = { rgba: 6, rgb: 2, gray: 0 };

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

export interface EncodeOptions {
  /** Pixel layout of `pixels`. Default "rgba". */
  colorType?: PngColorType;
  /** zlib level 0..9, default 9. */
  level?: number;
}

/**
 * Encode 8-bit pixels (row-major, top row first). Uses the standard "minimum sum of absolute
 * differences" heuristic to pick a filter per row. Output is deterministic.
 */
export function encodePng(pixels: Uint8Array, width: number, height: number, opts: EncodeOptions = {}): Uint8Array {
  const colorType = opts.colorType ?? "rgba";
  const bpp = CHANNELS[colorType];
  const stride = width * bpp;
  if (pixels.length !== stride * height) {
    throw new Error(`encodePng: expected ${stride * height} bytes, got ${pixels.length}`);
  }
  const raw = new Uint8Array((stride + 1) * height);
  const cand = [0, 1, 2, 3, 4].map(() => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    let best = 0;
    let bestSum = Number.POSITIVE_INFINITY;
    for (let f = 0; f < 5; f++) {
      const out = cand[f] as Uint8Array;
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const x = row[i] as number;
        const a = i >= bpp ? (row[i - bpp] as number) : 0;
        const b = prev ? (prev[i] as number) : 0;
        const c = prev && i >= bpp ? (prev[i - bpp] as number) : 0;
        let v: number;
        if (f === 0) v = x;
        else if (f === 1) v = x - a;
        else if (f === 2) v = x - b;
        else if (f === 3) v = x - ((a + b) >> 1);
        else v = x - paeth(a, b, c);
        v &= 255;
        out[i] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) {
        bestSum = sum;
        best = f;
      }
    }
    raw[y * (stride + 1)] = best;
    raw.set(cand[best] as Uint8Array, y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = COLOR_TYPE_CODE[colorType];
  const idat = deflateSync(raw, { level: opts.level ?? 9 });
  const parts = [SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(idat)), chunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    png.set(p, o);
    o += p.length;
  }
  return png;
}

export interface DecodedPng {
  width: number;
  height: number;
  /** Always expanded to RGBA8. */
  rgba: Uint8Array;
}

/** Decode 8-bit gray/RGB/RGBA non-interlaced PNGs (what encodePng and most exporters produce). */
export function decodePng(png: Uint8Array): DecodedPng {
  for (let i = 0; i < 8; i++) if (png[i] !== SIGNATURE[i]) throw new Error("not a PNG");
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let off = 8;
  let width = 0;
  let height = 0;
  let colorCode = 0;
  const idat: Uint8Array[] = [];
  while (off < png.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(...png.subarray(off + 4, off + 8));
    const data = png.subarray(off + 8, off + 8 + len);
    const crc = dv.getUint32(off + 8 + len);
    if (crc32(png, off + 4, off + 8 + len) !== crc) throw new Error(`bad CRC in ${type}`);
    if (type === "IHDR") {
      width = dv.getUint32(off + 8);
      height = dv.getUint32(off + 12);
      if (data[8] !== 8) throw new Error("only 8-bit PNG supported");
      colorCode = data[9] as number;
      if (data[12] !== 0) throw new Error("interlaced PNG not supported");
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  const bpp = colorCode === 6 ? 4 : colorCode === 2 ? 3 : colorCode === 0 ? 1 : colorCode === 4 ? 2 : 0;
  if (!bpp) throw new Error(`unsupported PNG color type ${colorCode}`);
  const raw = new Uint8Array(inflateSync(Buffer.concat(idat)));
  const stride = width * bpp;
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? (px[y * stride + i - bpp] as number) : 0;
      const b = y > 0 ? (px[(y - 1) * stride + i] as number) : 0;
      const c = y > 0 && i >= bpp ? (px[(y - 1) * stride + i - bpp] as number) : 0;
      const x = src[i] as number;
      let v: number;
      if (f === 0) v = x;
      else if (f === 1) v = x + a;
      else if (f === 2) v = x + b;
      else if (f === 3) v = x + ((a + b) >> 1);
      else if (f === 4) v = x + paeth(a, b, c);
      else throw new Error(`bad filter ${f}`);
      px[y * stride + i] = v & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const s = p * bpp;
    if (bpp === 4) rgba.set(px.subarray(s, s + 4), p * 4);
    else if (bpp === 3) {
      rgba[p * 4] = px[s] as number;
      rgba[p * 4 + 1] = px[s + 1] as number;
      rgba[p * 4 + 2] = px[s + 2] as number;
      rgba[p * 4 + 3] = 255;
    } else {
      const g = px[s] as number;
      rgba[p * 4] = g;
      rgba[p * 4 + 1] = g;
      rgba[p * 4 + 2] = g;
      rgba[p * 4 + 3] = bpp === 2 ? (px[s + 1] as number) : 255;
    }
  }
  return { width, height, rgba };
}
