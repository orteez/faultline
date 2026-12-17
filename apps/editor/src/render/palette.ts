/**
 * Stylized terrain palette (GDD art direction: saturated warm terrain — sunlit greens, ochre earth,
 * coral rock, bright cyan water — behind cool team colours). Colours are linear-ish RGB 0..1 triples
 * used as vertex colours; each terrain type is banded by height so levels read at a glance.
 */
import { type Biome, MAP_MAX_HEIGHT, TerrainType } from "@faultline/map";

export type RGB = [number, number, number];

export function hex(h: number): RGB {
  return [((h >> 16) & 0xff) / 255, ((h >> 8) & 0xff) / 255, (h & 0xff) / 255];
}

export function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function scale(a: RGB, s: number): RGB {
  return [Math.min(1, a[0] * s), Math.min(1, a[1] * s), Math.min(1, a[2] * s)];
}

interface BiomePalette {
  /** [low, high] colour per terrain type; bands interpolate between them by height level. */
  terrain: Record<TerrainType, [RGB, RGB]>;
  /** Cliff strata, repeating bottom → top per level. */
  strata: RGB[];
  sky: number;
  fog: number;
  sun: number;
  ambientSky: number;
  ambientGround: number;
}

const BASE: BiomePalette = {
  terrain: {
    [TerrainType.Grass]: [hex(0x4f9a3a), hex(0xa6dc5a)],
    [TerrainType.Forest]: [hex(0x1f5e34), hex(0x3f8f3e)],
    [TerrainType.Water]: [hex(0x1aa6d6), hex(0x5ee6f2)],
    [TerrainType.Mud]: [hex(0x6e4f33), hex(0x9c7448)],
    [TerrainType.Bedrock]: [hex(0x55586e), hex(0x8a8ea8)],
    [TerrainType.Crystal]: [hex(0x8f4fe0), hex(0xd19bff)],
  },
  strata: [
    hex(0xb5583d),
    hex(0xd98a4a),
    hex(0xe07a5f),
    hex(0xe8b46a),
    hex(0xc4653f),
    hex(0xeec27e),
    hex(0xd2704c),
    hex(0xf0cf95),
  ],
  sky: 0x87b7d8,
  fog: 0x9cc4dc,
  sun: 0xfff1d6,
  ambientSky: 0xbfe3ff,
  ambientGround: 0x6b4a2e,
};

const PALETTES: Record<Biome, BiomePalette> = {
  canyon: BASE,
  "crystal-marsh": {
    ...BASE,
    terrain: {
      ...BASE.terrain,
      [TerrainType.Grass]: [hex(0x3f6e5a), hex(0x77b08a)],
      [TerrainType.Forest]: [hex(0x24453f), hex(0x3d6f5c)],
      [TerrainType.Mud]: [hex(0x4c3d4f), hex(0x6f5a6e)],
    },
    strata: [
      hex(0x5b4a7a),
      hex(0x7d5ea3),
      hex(0x9c6fb8),
      hex(0x6a5a8f),
      hex(0xb487c9),
      hex(0x86699e),
      hex(0xc39dd6),
      hex(0x735f96),
    ],
    sky: 0x2f2a52,
    fog: 0x4b3f73,
    sun: 0xffc9e6,
    ambientSky: 0x9f8fe0,
    ambientGround: 0x2d2440,
  },
  "snow-ridge": {
    ...BASE,
    terrain: {
      ...BASE.terrain,
      [TerrainType.Grass]: [hex(0x8fae86), hex(0xf2f6fa)],
      [TerrainType.Forest]: [hex(0x2f5a48), hex(0x5d8a78)],
      [TerrainType.Water]: [hex(0x5fc7e8), hex(0xbdf1ff)],
      [TerrainType.Mud]: [hex(0x7a6a5e), hex(0xa59384)],
    },
    strata: [
      hex(0x6f7b8f),
      hex(0x8e9bb0),
      hex(0xa9b6c8),
      hex(0x7d889c),
      hex(0xc0cad8),
      hex(0x939fb3),
      hex(0xd6dee8),
      hex(0x8691a5),
    ],
    sky: 0xbcd6ec,
    fog: 0xdbe8f4,
    sun: 0xffffff,
    ambientSky: 0xdfeeff,
    ambientGround: 0x5d6a7a,
  },
  "overgrown-city": {
    ...BASE,
    terrain: {
      ...BASE.terrain,
      [TerrainType.Grass]: [hex(0x5a7f46), hex(0x9bc46c)],
      [TerrainType.Bedrock]: [hex(0x6a6a66), hex(0xa2a29a)],
    },
    strata: [
      hex(0x7a7468),
      hex(0x948b7a),
      hex(0x6d665c),
      hex(0xa79f8c),
      hex(0x857d6e),
      hex(0xb7ae99),
      hex(0x7f776a),
      hex(0xc4bba5),
    ],
    sky: 0xa9c2b8,
    fog: 0xbfd2c6,
    sun: 0xfff4dc,
    ambientSky: 0xd0e6d8,
    ambientGround: 0x4a5040,
  },
};

export function paletteFor(biome: Biome): BiomePalette {
  return PALETTES[biome] ?? BASE;
}

/** Top colour of a cell: terrain type banded by height level; bedrock-flagged cells get a slate tint. */
export function topColor(biome: Biome, type: number, h: number, bedrockFlag: boolean, ramp: boolean): RGB {
  const p = paletteFor(biome);
  const pair = p.terrain[type as TerrainType] ?? p.terrain[TerrainType.Grass];
  // Banded (not smooth): one discrete shade per level, alternating slight checker for readability.
  let c = mix(pair[0], pair[1], h / MAP_MAX_HEIGHT);
  if (ramp) c = mix(c, hex(0xe8d29a), 0.35);
  if (bedrockFlag && type !== TerrainType.Bedrock) c = mix(c, hex(0x6c7090), 0.45);
  return c;
}

/** Strata colour for a cliff band at a given level. Lower bands are darker (ambient occlusion feel). */
export function strataColor(biome: Biome, level: number): RGB {
  const p = paletteFor(biome);
  const c = p.strata[((level % p.strata.length) + p.strata.length) % p.strata.length];
  return scale(c, 0.72 + 0.04 * level);
}

export const SLOT_COLORS: readonly number[] = [0x2f8cff, 0xff4d4d, 0x3ddc84, 0xffc233, 0xb36bff, 0xff8a3d];

export function slotColor(slot: number): number {
  return SLOT_COLORS[((slot % SLOT_COLORS.length) + SLOT_COLORS.length) % SLOT_COLORS.length];
}
