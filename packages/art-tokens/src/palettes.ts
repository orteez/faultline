/**
 * Faultline art direction as data. "Color for meaning, shape for identity, light for mood."
 * Source: docs/design/gdd-source.md (Art direction). Every value here is consumed by the
 * renderer (uniforms), the UI (CSS variables) and the asset tools (atlases, placeholders).
 *
 * Changing a value here is an art-direction change: regenerate with `pnpm --filter @faultline/art-tokens gen`
 * and review the contact sheet (`fl-assets placeholders`).
 */

export type Hex = `#${string}`;

// ---------------------------------------------------------------- factions

export type FactionId = "vanguard" | "verdant";

export interface FactionPalette {
  readonly id: FactionId;
  readonly name: string;
  /** One-line style rule the art team checks against. */
  readonly shapeLanguage: string;
  /** Main armor / carapace. */
  readonly primary: Hex;
  /** Secondary armor panels. */
  readonly secondary: Hex;
  /** Energy / glow (emissive). */
  readonly energy: Hex;
  /** Dark structural material (metal, chitin). */
  readonly dark: Hex;
  /** Accent details (lights, eyes, crystals). */
  readonly accent: Hex;
  /** Treads, rubber, joints. */
  readonly joint: Hex;
}

export const FACTIONS: Readonly<Record<FactionId, FactionPalette>> = {
  vanguard: {
    id: "vanguard",
    name: "Vanguard",
    shapeLanguage: "Human, mechanical, rugged. Blocky with hard edges, chamfered plates, exaggerated barrels.",
    primary: "#f28c28",
    secondary: "#f4f1ea",
    energy: "#22d3c5",
    dark: "#3a3f47",
    accent: "#ffd166",
    joint: "#24272c",
  },
  verdant: {
    id: "verdant",
    name: "Verdant",
    shapeLanguage: "Bio-crystal, organic curves, spikes and crystals. Rounded masses, tapered limbs.",
    primary: "#7b3fbf",
    secondary: "#b6f24a",
    energy: "#c6ff3d",
    dark: "#2b1d3d",
    accent: "#e2a7ff",
    joint: "#1d1428",
  },
};

export const FACTION_IDS: readonly FactionId[] = ["vanguard", "verdant"];

// ---------------------------------------------------------------- leaders

export type LeaderId = "terra" | "rook" | "kade" | "sylva" | "mara" | "vex";

export interface LeaderColors {
  readonly id: LeaderId;
  readonly faction: FactionId;
  /** Signature VFX color (GDD). */
  readonly signature: Hex;
  /** Hot core (bloom source), lighter than signature. */
  readonly core: Hex;
  /** Smoke / residue, darker than signature. */
  readonly residue: Hex;
}

export const LEADERS: Readonly<Record<LeaderId, LeaderColors>> = {
  terra: { id: "terra", faction: "vanguard", signature: "#ffb020", core: "#ffe7a3", residue: "#7a4a12" },
  rook: { id: "rook", faction: "vanguard", signature: "#ff3b2f", core: "#ffc2a8", residue: "#5c1a14" },
  kade: { id: "kade", faction: "vanguard", signature: "#ffd700", core: "#fff6c2", residue: "#6b5a0f" },
  sylva: { id: "sylva", faction: "verdant", signature: "#3ddc5a", core: "#c8ffcf", residue: "#1d5a2a" },
  mara: { id: "mara", faction: "verdant", signature: "#1fd6ff", core: "#c4f6ff", residue: "#0f5266" },
  vex: { id: "vex", faction: "verdant", signature: "#9b4dff", core: "#e0c8ff", residue: "#3d1a6b" },
};

export const LEADER_IDS: readonly LeaderId[] = ["terra", "rook", "kade", "sylva", "mara", "vex"];

// ---------------------------------------------------------------- team colors

export type TeamPaletteId = "default" | "deuteranopia" | "protanopia" | "tritanopia";

/**
 * Player colors (index = player slot 0..5, enough for 3v3). Team color covers >= 30% of every
 * unit (GDD) and is applied as a per-instance tint masked by the atlas alpha channel, so switching
 * palettes is a uniform change, never an asset swap (ADR-0007).
 *
 * Each colorblind set is verified by test: min pairwise CIEDE2000 >= TEAM_MIN_DELTA_E both for
 * normal vision and under a Machado 2009 simulation of the deficiency it targets.
 */
export const TEAM_COLORS: Readonly<Record<TeamPaletteId, readonly Hex[]>> = {
  default: ["#2f6bff", "#ff3b30", "#ffd21f", "#14a84a", "#c23cf0", "#40e0f0"],
  deuteranopia: ["#0033cc", "#ffcc00", "#1affe6", "#e63380", "#4d99ff", "#803300"],
  protanopia: ["#0080e6", "#ffcc33", "#00ffff", "#ff6680", "#800080", "#803300"],
  tritanopia: ["#33e6e6", "#990000", "#e6e633", "#00801a", "#661ab3", "#ff66b3"],
};

export const TEAM_PALETTE_IDS: readonly TeamPaletteId[] = ["default", "deuteranopia", "protanopia", "tritanopia"];

/** Minimum CIEDE2000 between any two player colors in a set (normal + targeted deficiency). */
export const TEAM_MIN_DELTA_E = 20;

/**
 * "Relation" mode (self / ally / enemy / neutral) — an optional simplified scheme that is
 * readable under every vision type at once. Verified >= TEAM_MIN_DELTA_E for all vision types.
 */
export const RELATION_COLORS = {
  self: "#f2f2f2",
  ally: "#2f8cff",
  enemy: "#ff8a1f",
  neutral: "#7a7a7a",
} as const satisfies Record<string, Hex>;

// ---------------------------------------------------------------- terrain / biomes

export type BiomeId = "canyon" | "marsh" | "snow" | "ruins";

export type TerrainType = "grass" | "forest" | "water" | "mud" | "bedrock" | "crystal";

export interface BiomePalette {
  readonly id: BiomeId;
  readonly name: string;
  readonly mood: string;
  readonly terrain: Readonly<Record<TerrainType, Hex>>;
  /** Freshly dug earth: darker, richer tone so players see where the map changed. */
  readonly dugEarth: Hex;
  /** Cliff strata, index 0 = height level 0 (bottom) .. 7 = top. Sampled by world height. */
  readonly strata: readonly [Hex, Hex, Hex, Hex, Hex, Hex, Hex, Hex];
  readonly sky: Hex;
  readonly ambient: Hex;
  readonly sun: Hex;
  /** Sun intensity (renderer units, physically-based lights off). */
  readonly sunIntensity: number;
  readonly fog: Hex;
  /** Light on sunlit flat ground; 1 shows albedo unchanged. Pale biomes stay below it so height bands do not clip. */
  readonly exposure: number;
  /** Overrides `LIGHT_RIG.shadeTint` where its blue shadows would swamp the biome. */
  readonly shadeTint?: number;
}

export const BIOMES: Readonly<Record<BiomeId, BiomePalette>> = {
  canyon: {
    id: "canyon",
    name: "Sunlit canyon",
    mood: "Warm noon, saturated ochre and coral rock, sunlit greens.",
    terrain: {
      grass: "#7cc14a",
      forest: "#2f8a3a",
      water: "#2fd5f0",
      mud: "#7a5534",
      bedrock: "#6b6370",
      crystal: "#7fe7ff",
    },
    dugEarth: "#5a3520",
    strata: ["#5e3a2b", "#8c4a32", "#b8613d", "#d9824f", "#e8a35c", "#f0c27a", "#e07a5f", "#f4d6a0"],
    sky: "#9fd8ff",
    ambient: "#bcd6ff",
    sun: "#fff1d6",
    sunIntensity: 3.0,
    fog: "#f6dcc0",
    exposure: 0.94,
  },
  marsh: {
    id: "marsh",
    name: "Twilight crystal marsh",
    mood: "Dusky violet sky, teal water, crystals glowing in the reeds.",
    terrain: {
      grass: "#4f9a6a",
      forest: "#22604a",
      water: "#25c9d9",
      mud: "#4a3b3a",
      bedrock: "#4b4660",
      crystal: "#c38bff",
    },
    dugEarth: "#2f2230",
    strata: ["#6b5482", "#7d6296", "#9274ac", "#a48fc0", "#6a9c9a", "#7fbba8", "#ab9ac8", "#cdbde8"],
    sky: "#6a5a9e",
    ambient: "#7f8fd0",
    sun: "#ffc59e",
    sunIntensity: 2.2,
    fog: "#7d6aa0",
    exposure: 0.86,
    shadeTint: 0.55,
  },
  snow: {
    id: "snow",
    name: "Snowy ridge line",
    mood: "Crisp cold light, blue shadows, white tops over slate.",
    terrain: {
      grass: "#e8f1f7",
      forest: "#2f6b5a",
      water: "#4fd8ff",
      mud: "#6d6a72",
      bedrock: "#4e5866",
      crystal: "#9fe8ff",
    },
    dugEarth: "#3b3540",
    strata: ["#3a4150", "#4e5868", "#67768a", "#8496ab", "#a7b7c8", "#c9d6e2", "#7f8fa6", "#f2f7fb"],
    sky: "#cfe8ff",
    ambient: "#a9c8ff",
    sun: "#ffffff",
    sunIntensity: 3.2,
    fog: "#e3eef8",
    exposure: 0.82,
    shadeTint: 0.55,
  },
  ruins: {
    id: "ruins",
    name: "Overgrown ruined city",
    mood: "Golden hour on cracked concrete, vines and moss reclaiming everything.",
    terrain: {
      grass: "#8cc63f",
      forest: "#3f8f3a",
      water: "#33d1e0",
      mud: "#6b5a44",
      bedrock: "#7d7a78",
      crystal: "#8ff0d0",
    },
    dugEarth: "#4a3826",
    strata: ["#4f4a46", "#66605a", "#8a8178", "#a69c8e", "#c2b6a2", "#9a8a6e", "#bfae8a", "#dcd2bd"],
    sky: "#ffd9a8",
    ambient: "#d0c8ff",
    sun: "#ffd08a",
    sunIntensity: 2.6,
    fog: "#f0d8b4",
    exposure: 0.93,
  },
};

export const BIOME_IDS: readonly BiomeId[] = ["canyon", "marsh", "snow", "ruins"];

// ---------------------------------------------------------------- shading

export interface RampStop {
  /** N·L remapped to 0..1 */
  readonly at: number;
  /** Light multiplier applied to albedo. */
  readonly value: number;
}

/** Soft toon ramp: 4 bands (ADR-0007), soft edges are the ramp texture's job (2px blend in atlas). */
export interface ToonRamp {
  readonly stops: readonly [RampStop, RampStop, RampStop, RampStop];
  /** Width (0..1 of N·L) of the soft transition between bands. */
  readonly softness: number;
  readonly rim: { readonly power: number; readonly strength: number; readonly color: Hex };
  /** Selected-unit outline width in px at 1080p (team colored). */
  readonly outlinePx: number;
}

export const TOON_RAMPS: Readonly<Record<FactionId, ToonRamp>> = {
  vanguard: {
    stops: [
      { at: 0, value: 0.38 },
      { at: 0.3, value: 0.62 },
      { at: 0.58, value: 0.86 },
      { at: 0.85, value: 1.08 },
    ],
    softness: 0.04,
    rim: { power: 3.0, strength: 0.35, color: "#fff4e0" },
    outlinePx: 2,
  },
  verdant: {
    stops: [
      { at: 0, value: 0.42 },
      { at: 0.25, value: 0.66 },
      { at: 0.55, value: 0.9 },
      { at: 0.82, value: 1.1 },
    ],
    softness: 0.08,
    rim: { power: 2.2, strength: 0.5, color: "#e9d6ff" },
    outlinePx: 2,
  },
};

// ---------------------------------------------------------------- light rig

/** One warm sun and a cool fill, shared by every biome; the colours come from `BIOMES`. */
export interface LightRig {
  /** Compass angle of the sun, degrees from north (-Z) clockwise; the default camera looks north. */
  readonly sunAzimuthDeg: number;
  readonly sunElevationDeg: number;
  /** Light left in shadow, as a share of sunlit flat ground. Units keep more so team colours still read. */
  readonly terrainShadowFill: number;
  readonly unitShadowFill: number;
  /** How far (0..1) sunlight takes on the biome's `sun`, and shade its `ambient`. More sun tint shifts identifying colours. */
  readonly sunTint: number;
  readonly shadeTint: number;
  /** Share of the toon ramp's rim strength applied to units. */
  readonly rimScale: number;
}

export const LIGHT_RIG: LightRig = {
  sunAzimuthDeg: 250,
  sunElevationDeg: 40,
  terrainShadowFill: 0.5,
  unitShadowFill: 0.6,
  sunTint: 0.4,
  shadeTint: 0.85,
  rimScale: 0.6,
};

// ---------------------------------------------------------------- VFX

export type QualityTier = "low" | "med" | "high" | "ultra";

export interface VfxTokens {
  /** Emissive multiplier for energy surfaces (bloom picks up > 1). */
  readonly emissive: { readonly unitEnergy: number; readonly leaderPower: number; readonly ultimate: number };
  /** Bloom threshold/strength per tier (null = bloom off on that tier). */
  readonly bloom: Readonly<Record<QualityTier, { readonly threshold: number; readonly strength: number } | null>>;
  /** Max particle alpha over unit silhouettes: ultimates never hide units or health bars (GDD). */
  readonly maxAlphaOverUnits: number;
  /** Telegraph (ultimate 3 s warning) ground glow. */
  readonly telegraph: { readonly pulseHz: number; readonly minAlpha: number; readonly maxAlpha: number };
  /** Terrain edit feedback. */
  readonly terraform: { readonly dustSeconds: number; readonly chunkCount: Readonly<Record<QualityTier, number>> };
  /** Rejected edit (anti wall-in): ground flashes this color. */
  readonly rejectFlash: Hex;
  /** Particle budget multiplier per tier (ADR-0015 caps). */
  readonly particleScale: Readonly<Record<QualityTier, number>>;
  /** Camera shake amplitude scale; 0 when the user enables reduced motion. */
  readonly shake: { readonly terraform: number; readonly ultimate: number; readonly disaster: number };
  /** Disaster markings (ADR-0041): bone and ink. No hue, so that they never read as a team. */
  readonly hazard: { readonly light: Hex; readonly dark: Hex };
}

export const VFX: VfxTokens = {
  emissive: { unitEnergy: 1.6, leaderPower: 2.4, ultimate: 3.2 },
  bloom: {
    low: null,
    med: { threshold: 1.0, strength: 0.45 },
    high: { threshold: 0.95, strength: 0.6 },
    ultra: { threshold: 0.9, strength: 0.7 },
  },
  maxAlphaOverUnits: 0.55,
  telegraph: { pulseHz: 1.5, minAlpha: 0.25, maxAlpha: 0.7 },
  terraform: { dustSeconds: 1.2, chunkCount: { low: 4, med: 10, high: 18, ultra: 28 } },
  rejectFlash: "#ff2a2a",
  particleScale: { low: 0.15, med: 0.4, high: 1, ultra: 2 },
  shake: { terraform: 0.15, ultimate: 0.6, disaster: 0.45 },
  hazard: { light: "#f4f1ea", dark: "#17130f" },
};

// ---------------------------------------------------------------- UI

export const UI = {
  bg: "#0f1420",
  panel: "#1a2133",
  panelBorder: "#2c3650",
  text: "#eef2ff",
  textDim: "#9aa6c4",
  accent: "#ffb020",
  danger: "#ff4d4d",
  ok: "#3ddc84",
  supply: "#ffd166",
  power: "#4dd2ff",
  leaderPoints: "#c38bff",
  commandEnergy: "#7cf2c8",
  healthHigh: "#3ddc84",
  healthMid: "#ffd166",
  healthLow: "#ff4d4d",
} as const satisfies Record<string, Hex>;
