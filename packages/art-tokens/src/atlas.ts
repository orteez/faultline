/**
 * Gradient atlas layout (ADR-0016): one 512x512 atlas per faction (+ one neutral atlas for props).
 *
 * Layout: 16 horizontal strips, 32 px tall. Inside a strip, U runs a 3-stop gradient
 * (shadow tint -> base -> highlight). Models put U along the part's height (bottom = 0) and
 * V at the strip center, which gives the "gradient textures, not detailed ones" look for free.
 *
 * Alpha channel = team-color mask: 255 on team strips, 0 elsewhere. The toon shader computes
 * `albedo = mix(atlas.rgb, atlas.rgb * teamColor, atlas.a)`. Strip 15 holds the toon ramp.
 *
 * This module is pure: the asset tools rasterize it to PNG/KTX2, and the client can also
 * rasterize it at runtime into a DataTexture (zero download) while the real atlas streams.
 */
import { hexToRgb, mixHex, type Rgb, shadeHex } from "./color.ts";
import { BIOMES, FACTIONS, type FactionId, type Hex, TOON_RAMPS } from "./palettes.ts";

export const ATLAS_SIZE = 512;
export const ATLAS_STRIPS = 16;
export const STRIP_HEIGHT = ATLAS_SIZE / ATLAS_STRIPS;

export type AtlasKind = FactionId | "neutral";

/** Faction atlas slot names (same row on both factions so geometry generators are faction-agnostic). */
export type FactionSlot =
  "primary" | "secondary" | "dark" | "joint" | "accent" | "energy" | "team" | "teamDark" | "glass" | "crystal";

/** Neutral (props) atlas slot names. */
export type NeutralSlot =
  | "rock"
  | "rockDark"
  | "grass"
  | "foliage"
  | "bark"
  | "wood"
  | "crystal"
  | "concrete"
  | "metal"
  | "moss"
  | "dirt"
  | "water";

export type SlotName = FactionSlot | NeutralSlot;

export interface AtlasSlot {
  readonly name: SlotName;
  readonly row: number;
  readonly base: Hex;
  /** Team-mask (alpha = 1). */
  readonly team: boolean;
  /** Emissive strip (energy/glow); the shader adds `VFX.emissive.unitEnergy`. */
  readonly emissive: boolean;
}

const FACTION_ROWS: readonly FactionSlot[] = [
  "primary",
  "secondary",
  "dark",
  "joint",
  "accent",
  "energy",
  "team",
  "teamDark",
  "glass",
  "crystal",
];

const NEUTRAL_ROWS: readonly NeutralSlot[] = [
  "rock",
  "rockDark",
  "grass",
  "foliage",
  "bark",
  "wood",
  "crystal",
  "concrete",
  "metal",
  "moss",
  "dirt",
  "water",
];

/** Row holding the toon ramp (4 bands) in every atlas. */
export const RAMP_ROW = 15;

export function atlasSlots(kind: AtlasKind): readonly AtlasSlot[] {
  if (kind === "neutral") {
    const b = BIOMES.canyon;
    const colors: Record<NeutralSlot, Hex> = {
      rock: b.strata[4],
      rockDark: b.terrain.bedrock,
      grass: b.terrain.grass,
      foliage: b.terrain.forest,
      bark: "#6b4a2f",
      wood: "#a8743f",
      crystal: b.terrain.crystal,
      concrete: "#b9b2a6",
      metal: "#6f7680",
      moss: "#5f9a3a",
      dirt: b.dugEarth,
      water: b.terrain.water,
    };
    return NEUTRAL_ROWS.map((name, row) => ({
      name,
      row,
      base: colors[name],
      team: false,
      emissive: name === "crystal",
    }));
  }
  const f = FACTIONS[kind];
  const colors: Record<FactionSlot, Hex> = {
    primary: f.primary,
    secondary: f.secondary,
    dark: f.dark,
    joint: f.joint,
    accent: f.accent,
    energy: f.energy,
    team: "#ffffff",
    teamDark: "#9a9a9a",
    glass: kind === "vanguard" ? "#7fd8ff" : "#f0c8ff",
    crystal: kind === "vanguard" ? f.energy : f.accent,
  };
  return FACTION_ROWS.map((name, row) => ({
    name,
    row,
    base: colors[name],
    team: name === "team" || name === "teamDark",
    emissive: name === "energy" || name === "crystal",
  }));
}

export function slotRow(kind: AtlasKind, name: SlotName): number {
  const s = atlasSlots(kind).find((x) => x.name === name);
  if (!s) throw new Error(`slot ${name} not in ${kind} atlas`);
  return s.row;
}

/** UV of a point on a slot: t = gradient position 0 (shadow) .. 1 (highlight). Inset by half a texel. */
export function slotUv(row: number, t: number): [number, number] {
  const tt = Math.min(1, Math.max(0, t));
  const half = 0.5 / ATLAS_SIZE;
  const u = half + tt * (1 - 2 * half);
  const v = (row * STRIP_HEIGHT + STRIP_HEIGHT / 2) / ATLAS_SIZE;
  return [u, v];
}

/** Gradient color of a slot at t (sRGB 0..1): shadow tint -> base (t=0.65) -> highlight. */
export function slotColor(base: Hex, t: number): Rgb {
  const shadow = shadeHex(base, 0.45);
  const hi = mixHex(base, "#ffffff", 0.22);
  const k = 0.65;
  if (t <= k) {
    const s = t / k;
    const b = hexToRgb(base);
    return [shadow[0] + (b[0] - shadow[0]) * s, shadow[1] + (b[1] - shadow[1]) * s, shadow[2] + (b[2] - shadow[2]) * s];
  }
  const s = (t - k) / (1 - k);
  const b = hexToRgb(base);
  return [b[0] + (hi[0] - b[0]) * s, b[1] + (hi[1] - b[1]) * s, b[2] + (hi[2] - b[2]) * s];
}

/** Evaluate the toon ramp at x in 0..1 (light multiplier, may exceed 1). */
export function rampValue(kind: AtlasKind, x: number): number {
  const ramp = TOON_RAMPS[kind === "neutral" ? "vanguard" : kind];
  let v = ramp.stops[0].value;
  for (const s of ramp.stops) {
    const edge = s.at;
    const w = ramp.softness;
    if (x >= edge + w / 2) v = s.value;
    else if (x > edge - w / 2) {
      const k = (x - (edge - w / 2)) / w;
      v = v + (s.value - v) * k;
    }
  }
  return v;
}

/**
 * Rasterize the atlas to RGBA8 (row-major, top row first). Deterministic.
 * Unused strips are mid-gray, alpha 0. The ramp strip stores value/1.25 in RGB (headroom for >1).
 */
export function rasterizeAtlas(kind: AtlasKind, size = ATLAS_SIZE): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const slots = atlasSlots(kind);
  const stripH = size / ATLAS_STRIPS;
  for (let y = 0; y < size; y++) {
    const row = Math.floor(y / stripH);
    const slot = slots.find((s) => s.row === row);
    for (let x = 0; x < size; x++) {
      const t = (x + 0.5) / size;
      const i = (y * size + x) * 4;
      if (row === RAMP_ROW) {
        const v = Math.round(Math.min(1, rampValue(kind, t) / 1.25) * 255);
        out[i] = v;
        out[i + 1] = v;
        out[i + 2] = v;
        out[i + 3] = 0;
      } else if (slot) {
        const c = slotColor(slot.base, t);
        out[i] = Math.round(c[0] * 255);
        out[i + 1] = Math.round(c[1] * 255);
        out[i + 2] = Math.round(c[2] * 255);
        out[i + 3] = slot.team ? 255 : 0;
      } else {
        out[i] = 128;
        out[i + 1] = 128;
        out[i + 2] = 128;
        out[i + 3] = 0;
      }
    }
  }
  return out;
}
