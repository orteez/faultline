/**
 * Top-down map preview: terrain colour × height shading with hill-shade relief, plus object
 * markers. Pure (no DOM/Node): `renderPreview` gives RGB pixels, `encodePng` wraps them in a
 * PNG given a zlib `deflate` (node:zlib deflateSync in the CLI; CompressionStream in a browser).
 */
import { type Biome, CellFlag, type FaultlineMap, MAP_MAX_HEIGHT, TerrainType } from "./types.ts";

export interface PreviewImage {
  width: number;
  height: number;
  /** RGB, 3 bytes per pixel, row-major. */
  rgb: Uint8Array;
}

type RGB = readonly [number, number, number];

const BASE: Record<number, RGB> = {
  [TerrainType.Grass]: [112, 170, 72],
  [TerrainType.Forest]: [42, 112, 54],
  [TerrainType.Water]: [40, 190, 232],
  [TerrainType.Mud]: [128, 94, 56],
  [TerrainType.Bedrock]: [178, 150, 120],
  [TerrainType.Crystal]: [176, 92, 232],
};

const BIOME_OVERRIDES: Record<Biome, Partial<Record<number, RGB>>> = {
  canyon: { [TerrainType.Grass]: [196, 160, 92], [TerrainType.Bedrock]: [214, 128, 96] },
  "crystal-marsh": {
    [TerrainType.Grass]: [78, 132, 112],
    [TerrainType.Forest]: [44, 88, 84],
    [TerrainType.Water]: [52, 150, 200],
  },
  "snow-ridge": {
    [TerrainType.Grass]: [226, 234, 242],
    [TerrainType.Forest]: [52, 96, 80],
    [TerrainType.Bedrock]: [150, 158, 172],
  },
  "overgrown-city": { [TerrainType.Grass]: [122, 150, 92], [TerrainType.Bedrock]: [118, 116, 120] },
};

export const TEAM_COLORS: readonly RGB[] = [
  [255, 138, 36],
  [36, 214, 200],
  [232, 64, 96],
  [120, 96, 255],
];

function terrainColor(biome: Biome, t: number): RGB {
  return BIOME_OVERRIDES[biome]?.[t] ?? BASE[t] ?? [255, 0, 255];
}

export function renderPreview(m: FaultlineMap, scale = 2): PreviewImage {
  const s = Math.max(1, scale | 0);
  const W = m.width;
  const H = m.height;
  const pw = W * s;
  const ph = H * s;
  const rgb = new Uint8Array(pw * ph * 3);
  const put = (px: number, py: number, c: RGB): void => {
    if (px < 0 || py < 0 || px >= pw || py >= ph) return;
    const o = (py * pw + px) * 3;
    rgb[o] = c[0];
    rgb[o + 1] = c[1];
    rgb[o + 2] = c[2];
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = y * W + x;
      const h = m.heights[c];
      const base = terrainColor(m.meta.biome, m.terrain[c]);
      // Height brightness 60%..100%, plus relief from the north-west neighbour.
      let k = (154 + (101 * h) / MAP_MAX_HEIGHT) | 0;
      const nw = x > 0 && y > 0 ? m.heights[c - W - 1] : h;
      k += (h - nw) * 18;
      if (m.flags[c] & CellFlag.Ramp) k += 22;
      const kk = Math.max(60, Math.min(300, k));
      let col: RGB = [
        Math.min(255, (base[0] * kk) >> 8),
        Math.min(255, (base[1] * kk) >> 8),
        Math.min(255, (base[2] * kk) >> 8),
      ];
      if (m.flags[c] & CellFlag.Bedrock && m.terrain[c] !== TerrainType.Bedrock) {
        col = [(col[0] + 200) >> 1, (col[1] + 190) >> 1, (col[2] + 170) >> 1];
      }
      for (let dy = 0; dy < s; dy++) for (let dx = 0; dx < s; dx++) put(x * s + dx, y * s + dy, col);
    }
  }
  const half = s >> 1;
  const fillDisc = (cx: number, cy: number, r: number, col: RGB): void => {
    const px = cx * s + half;
    const py = cy * s + half;
    const rr = r * s;
    for (let y = -rr; y <= rr; y++)
      for (let x = -rr; x <= rr; x++) if (x * x + y * y <= rr * rr) put(px + x, py + y, col);
  };
  const ring = (cx: number, cy: number, r: number, col: RGB): void => {
    const px = cx * s + half;
    const py = cy * s + half;
    const rr = r * s;
    const inner = (rr - Math.max(1, s >> 1)) ** 2;
    for (let y = -rr; y <= rr; y++)
      for (let x = -rr; x <= rr; x++) {
        const d = x * x + y * y;
        if (d <= rr * rr && d >= inner) put(px + x, py + y, col);
      }
  };
  const PROP: Record<string, RGB> = {
    rock: [92, 86, 82],
    tree: [24, 70, 34],
    bridge: [150, 110, 70],
    ruin: [140, 128, 112],
    wall: [100, 96, 92],
    crystal_rock: [236, 120, 255],
  };
  // Draw order: zones, props, pads, nodes, control points, hubs (most important on top).
  for (const o of m.objects) if (o.kind === "disasterZone") ring(o.pos.x, o.pos.y, o.radius, [230, 50, 40]);
  for (const o of m.objects) if (o.kind === "prop") fillDisc(o.pos.x, o.pos.y, 1, PROP[o.prop] ?? [0, 0, 0]);
  for (const o of m.objects) if (o.kind === "expansionPad") ring(o.pos.x, o.pos.y, 4, [255, 255, 255]);
  for (const o of m.objects) if (o.kind === "resourceNode") fillDisc(o.pos.x, o.pos.y, 1, [255, 214, 40]);
  for (const o of m.objects) {
    if (o.kind !== "controlPoint") continue;
    ring(o.pos.x, o.pos.y, o.radius, [250, 250, 250]);
    fillDisc(o.pos.x, o.pos.y, 1, [250, 250, 250]);
  }
  for (const o of m.objects) {
    if (o.kind !== "startHub") continue;
    fillDisc(o.pos.x, o.pos.y, 4, [20, 20, 24]);
    fillDisc(o.pos.x, o.pos.y, 3, TEAM_COLORS[o.team % TEAM_COLORS.length]);
  }
  return { width: pw, height: ph, rgb };
}

let CRC_TABLE: Uint32Array | null = null;
function crc32(bytes: Uint8Array, start: number, end: number): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Encodes 8-bit RGB pixels as a PNG. `deflate` must produce a zlib stream (RFC 1950). */
export function encodePng(img: PreviewImage, deflate: (raw: Uint8Array) => Uint8Array): Uint8Array {
  const { width: w, height: h, rgb } = img;
  const raw = new Uint8Array((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0; // filter: none
    raw.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), y * (w * 3 + 1) + 1);
  }
  const idat = deflate(raw);
  const chunks: [string, Uint8Array][] = [
    ["IHDR", ihdr(w, h)],
    ["IDAT", idat],
    ["IEND", new Uint8Array(0)],
  ];
  let total = 8;
  for (const [, d] of chunks) total += 12 + d.length;
  const out = new Uint8Array(total);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  let o = 8;
  const u32 = (v: number): void => {
    out[o++] = (v >>> 24) & 0xff;
    out[o++] = (v >>> 16) & 0xff;
    out[o++] = (v >>> 8) & 0xff;
    out[o++] = v & 0xff;
  };
  for (const [type, d] of chunks) {
    u32(d.length);
    const typeStart = o;
    for (let i = 0; i < 4; i++) out[o++] = type.charCodeAt(i);
    out.set(d, o);
    o += d.length;
    u32(crc32(out, typeStart, o));
  }
  return out;
}

function ihdr(w: number, h: number): Uint8Array {
  const b = new Uint8Array(13);
  b[0] = w >>> 24;
  b[1] = (w >>> 16) & 0xff;
  b[2] = (w >>> 8) & 0xff;
  b[3] = w & 0xff;
  b[4] = h >>> 24;
  b[5] = (h >>> 16) & 0xff;
  b[6] = (h >>> 8) & 0xff;
  b[7] = h & 0xff;
  b[8] = 8; // bit depth
  b[9] = 2; // colour type: RGB
  return b;
}
