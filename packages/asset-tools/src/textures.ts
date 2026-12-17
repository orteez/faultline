/**
 * Procedural textures from art tokens, rasterized with the pure PNG encoder (no native deps):
 *  - per-faction gradient atlas (512², alpha = team mask, row 15 = toon ramp) — `fl-assets atlas`
 *  - terrain strata strip per biome (8 height levels, wavy band edges, dug-earth + terrain swatches)
 *  - leader VFX swatch sheet (signature / core / residue + an emissive falloff per leader)
 * All outputs are deterministic (same tokens -> same bytes), so they can be content-hashed.
 */
import {
  ATLAS_SIZE,
  type AtlasKind,
  type BIOME_IDS,
  BIOMES,
  hexToRgb,
  LEADER_IDS,
  LEADERS,
  mixHex,
  type Rgb,
  rasterizeAtlas,
  TEAM_COLORS,
  VFX,
} from "@faultline/art-tokens";
import { hash3 } from "./mesh/geometry.ts";
import { encodePng } from "./png.ts";

export const ATLAS_KINDS: readonly AtlasKind[] = ["vanguard", "verdant", "neutral"];

export function atlasPng(kind: AtlasKind, size = ATLAS_SIZE): Uint8Array {
  return encodePng(rasterizeAtlas(kind, size), size, size);
}

function put(px: Uint8Array, w: number, x: number, y: number, c: Rgb, a = 1): void {
  const i = (y * w + x) * 4;
  px[i] = Math.round(Math.min(1, Math.max(0, c[0])) * 255);
  px[i + 1] = Math.round(Math.min(1, Math.max(0, c[1])) * 255);
  px[i + 2] = Math.round(Math.min(1, Math.max(0, c[2])) * 255);
  px[i + 3] = Math.round(Math.min(1, Math.max(0, a)) * 255);
}

function fillRect(px: Uint8Array, w: number, x0: number, y0: number, rw: number, rh: number, c: Rgb, a = 1): void {
  for (let y = y0; y < y0 + rh; y++) for (let x = x0; x < x0 + rw; x++) put(px, w, x, y, c, a);
}

export const STRATA_WIDTH = 256;
export const STRATA_BAND = 32;

/**
 * Terrain strata texture: one 256 x 288 image per biome. Rows 0..255 are the 8 strata bands,
 * TOP of the image = height level 7 (V grows downward; the cliff shader samples
 * v = 1 - (worldY / (8 * levelHeight))). Band edges wobble with a deterministic hash so cliffs read
 * as layered rock, not stripes. The bottom 32 px hold swatches: dug earth + the 6 terrain types.
 */
export function strataPixels(biome: (typeof BIOME_IDS)[number]): { width: number; height: number; rgba: Uint8Array } {
  const b = BIOMES[biome];
  const w = STRATA_WIDTH;
  const h = STRATA_BAND * 9;
  const px = new Uint8Array(w * h * 4);
  const levels = b.strata.length;
  for (let y = 0; y < STRATA_BAND * levels; y++) {
    for (let x = 0; x < w; x++) {
      // wavy boundary: offset y by a smooth-ish hashed value per 16 px column block
      const block = Math.floor(x / 16);
      const t = (x % 16) / 16;
      const n0 = hash3([block, 0, 0], 7) * 2 - 1;
      const n1 = hash3([block + 1, 0, 0], 7) * 2 - 1;
      const wobble = (n0 + (n1 - n0) * (t * t * (3 - 2 * t))) * 4;
      const yy = Math.min(STRATA_BAND * levels - 1, Math.max(0, y + wobble));
      const levelFromTop = Math.floor(yy / STRATA_BAND);
      const level = levels - 1 - levelFromTop;
      const base = hexToRgb(b.strata[level] as string);
      // subtle grain + darker lower lip on each band
      const inBand = (yy % STRATA_BAND) / STRATA_BAND;
      const grain = 1 + (hash3([x, y, level], 3) - 0.5) * 0.06;
      const lip = inBand > 0.85 ? 0.82 : 1;
      put(px, w, x, y, [base[0] * grain * lip, base[1] * grain * lip, base[2] * grain * lip]);
    }
  }
  const swatches = [b.dugEarth, ...Object.values(b.terrain)];
  const sw = Math.floor(w / swatches.length);
  swatches.forEach((hex, i) => {
    fillRect(
      px,
      w,
      i * sw,
      STRATA_BAND * levels,
      i === swatches.length - 1 ? w - i * sw : sw,
      STRATA_BAND,
      hexToRgb(hex),
    );
  });
  return { width: w, height: h, rgba: px };
}

export function strataPng(biome: (typeof BIOME_IDS)[number]): Uint8Array {
  const p = strataPixels(biome);
  return encodePng(p.rgba, p.width, p.height);
}

/**
 * Leader VFX swatch sheet, 512 x 384: one 64 px row per leader (6 leaders). Per row:
 * [signature | core | residue] blocks (128 px each), then a 128 px radial glow sprite tinted
 * core -> signature -> transparent, brightness scaled by VFX.emissive.leaderPower for preview.
 * Doubles as the placeholder particle sprite sheet until real VFX textures exist.
 */
export function vfxSwatchPixels(): { width: number; height: number; rgba: Uint8Array } {
  const w = 512;
  const row = 64;
  const h = row * LEADER_IDS.length;
  const px = new Uint8Array(w * h * 4);
  LEADER_IDS.forEach((id, r) => {
    const l = LEADERS[id];
    const y0 = r * row;
    fillRect(px, w, 0, y0, 128, row, hexToRgb(l.signature));
    fillRect(px, w, 128, y0, 128, row, hexToRgb(l.core));
    fillRect(px, w, 256, y0, 128, row, hexToRgb(l.residue));
    const boost = Math.min(1.25, VFX.emissive.leaderPower / 2);
    for (let y = 0; y < row; y++) {
      for (let x = 0; x < 128; x++) {
        const dx = (x + 0.5 - 64) / 64;
        const dy = (y + 0.5 - 32) / 32;
        const d = Math.min(1, Math.hypot(dx, dy));
        const c = d < 0.35 ? mixHex(l.core, l.signature, d / 0.35) : hexToRgb(l.signature);
        const a = (1 - d) ** 1.5;
        put(px, w, 384 + x, y0 + y, [c[0] * boost, c[1] * boost, c[2] * boost], a);
      }
    }
  });
  return { width: w, height: h, rgba: px };
}

export function vfxSwatchPng(): Uint8Array {
  const p = vfxSwatchPixels();
  return encodePng(p.rgba, p.width, p.height);
}

/** Team palette preview strip (4 palettes x 6 slots, 32 px cells) for the accessibility settings UI. */
export function teamPalettePng(): Uint8Array {
  const ids = Object.keys(TEAM_COLORS) as (keyof typeof TEAM_COLORS)[];
  const cell = 32;
  const w = cell * 6;
  const h = cell * ids.length;
  const px = new Uint8Array(w * h * 4);
  ids.forEach((id, r) => {
    for (const [i, hex] of TEAM_COLORS[id].entries()) fillRect(px, w, i * cell, r * cell, cell, cell, hexToRgb(hex));
  });
  return encodePng(px, w, h);
}
