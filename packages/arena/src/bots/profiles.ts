/**
 * What separates the difficulties. All four run the same brain (difficulty.ts) on the same
 * information and the same economy: a harder bot only decides more often and does more.
 */
export interface Profile {
  /** Minimum ticks between decisions. */
  think: number;
  /** Build order before the second hub. */
  main: readonly string[];
  /** Built once a second hub stands. */
  expansion: readonly string[];
  maxHubs: number;
  /** Ground turrets per hub once expanded. */
  turrets: number;
  /** Highest tech tier this bot upgrades to. */
  maxTier: number;
  /** Earliest tick this bot starts upgrading to tier 3. */
  tierThreeFrom: number;
  /** Holds control points between attacks, or waits at home and leaves them to the player. */
  takesPoints: boolean;
  /** Army value it wants in the field before it saves for another hub. */
  expandAt: number;
  /** Army supply value it keeps at most (Infinity: no limit). */
  armyCap: number;
  /** Train units that counter what it has seen, rather than a fixed mix. */
  counters: boolean;
  /** Share weight for aircraft once expanded and teched up (0: never). */
  aircraft: number;
  /** How much it values artillery, the answer to massed armies and turrets. */
  artillery: number;
  dozers: number;
  /** Units detached to take free control points. */
  cappers: number;
  /** Enemy control points at which it sends units to take one back (0: never). */
  contestAt: number;
  /** Falls back when local enemy strength exceeds its own times this (0: never). */
  retreatAt: number;
  /** Attack once the army is worth this much supply. */
  attackValue: number;
  /** Never attacks before this tick. */
  attackFrom: number;
  /** Attack with whatever it has from this tick on. */
  pushTick: number;
  /** Share of an attacking army sent around the side (0: one front only). */
  flankShare: number;
  /** Ticks between power casts. */
  powerEvery: number;
  /** No powers before this tick. */
  powerFrom: number;
}

const HARD_MAIN = ["extractor", "extractor", "reactor", "reactor", "foundry"];
const HARD_EXPANSION = [...HARD_MAIN, "barracks", "extractor", "extractor", "reactor", "reactor", "foundry"];

/** Easy: one base, small telegraphed waves of infantry, no tricks. */
export const EASY: Profile = {
  think: 30,
  main: ["barracks", "extractor", "reactor", "extractor"],
  expansion: [],
  maxHubs: 1,
  turrets: 0,
  maxTier: 1,
  tierThreeFrom: 0,
  takesPoints: false,
  expandAt: 0,
  armyCap: 1600,
  counters: false,
  aircraft: 0,
  artillery: 0,
  dozers: 0,
  cappers: 0,
  contestAt: 3,
  retreatAt: 0,
  attackValue: 1100,
  attackFrom: 20 * 60 * 5,
  pushTick: 20 * 60 * 6,
  flankShare: 0,
  powerEvery: 20 * 60,
  powerFrom: 20 * 60 * 3,
};

/** Normal: expands, holds points, counters your army, pulls back from lost fights. */
export const NORMAL: Profile = {
  think: 12,
  main: ["extractor", "extractor", "reactor", "reactor", "foundry"],
  expansion: [
    "extractor",
    "extractor",
    "reactor",
    "reactor",
    "foundry",
    "barracks",
    "extractor",
    "extractor",
    "reactor",
  ],
  maxHubs: 2,
  turrets: 2,
  maxTier: 3,
  tierThreeFrom: 20 * 60 * 7,
  takesPoints: true,
  expandAt: 1100,
  armyCap: 4200,
  counters: true,
  aircraft: 0.75,
  artillery: 1,
  dozers: 1,
  cappers: 2,
  contestAt: 3,
  retreatAt: 1.6,
  attackValue: 3000,
  attackFrom: 0,
  pushTick: 20 * 60 * 8,
  flankShare: 0,
  powerEvery: 20 * 12,
  powerFrom: 0,
};

/** Hard: two fronts, gunships against an army without anti-air, two Dozers, tier 3. */
export const HARD: Profile = {
  think: 6,
  main: HARD_MAIN,
  expansion: HARD_EXPANSION,
  maxHubs: 2,
  turrets: 0,
  maxTier: 3,
  tierThreeFrom: 20 * 60 * 7,
  takesPoints: true,
  expandAt: 1100,
  armyCap: Number.POSITIVE_INFINITY,
  counters: true,
  aircraft: 1.5,
  artillery: 2.2,
  dozers: 2,
  cappers: 2,
  contestAt: 3,
  retreatAt: 1.8,
  attackValue: 3200,
  attackFrom: 0,
  pushTick: 20 * 60 * 8,
  flankShare: 0.3,
  powerEvery: 0,
  powerFrom: 0,
};

/**
 * Brutal: Hard that expands at once, masses for one push instead of splitting off cappers and
 * leans harder on artillery and aircraft.
 */
export const BRUTAL: Profile = {
  ...HARD,
  think: 4,
  // Saves for the second base as soon as the build order is done. Waiting for a big army first
  // (1500, once) left Brutal a base behind Hard and lost it most games.
  expandAt: 400,
  // Small parties sent after points die one at a time; the army takes points together.
  cappers: 0,
  aircraft: 2.5,
  retreatAt: 1.4,
  maxHubs: 3,
  attackValue: 3000,
  flankShare: 0.35,
  artillery: 3,
  // A second Foundry as soon as the second base can feed it.
  expansion: [
    "extractor",
    "extractor",
    "foundry",
    "reactor",
    "reactor",
    "barracks",
    "extractor",
    "extractor",
    "reactor",
  ],
};
