import type { ArmorClass, DamageType } from "./types.ts";

/**
 * Global tuning knobs. Integers only. Changes here change CONTENT_VERSION.
 * Several values resolve gaps found in the GDD review (see docs/adr).
 */
export const RULES = {
  tickHz: 20,
  startingSupply: 400,
  baseIncomePerSecond: 8,
  /** Pop caps per mode (GDD's single 80 cap would allow 480 pop in 3v3). */
  popCap: { "1v1": 80, "2v2": 60, "3v3": 50, coop: 60, blitz: 80 },
  /** Reactors needed for each tech tier (index = tier - 1). */
  reactorsForTier: [0, 2, 4],
  hubUpgradeTicks: { t2: 600, t3: 900 },
  resourceNodeLifetimeTicks: 7200,
  /** Leader points: ~1 per 40 s from time, plus kills and control points. */
  lpPerTicksFromTime: 800,
  /** Player with fewer buildings earns LP this much faster (comeback lever). */
  comebackLpBonusPct: 25,
  /**
   * Ranked cap on the combined comeback effect (LP bonus + disaster lean) so the two
   * levers can't stack into a punishing swing. Expressed as max % advantage.
   */
  rankedComebackCapPct: 30,
  /** Disasters lean toward the leader's forward positions by at most this %. */
  disasterLeanPct: 15,
  /** Command Energy (CE): the per-power resource formerly called "Power-energy". */
  commandEnergy: { max: 100, regenPerSecond: 1 },
  terrain: {
    dozerActionCostSupply: 30,
    dozerActionTicks: 120,
    anchorRadiusM: 15,
    highGroundRangeBonusPct: 20,
    highGroundVisionBonusPct: 20,
    highGroundDamageReductionPct: 15,
    waterSlowPct: 40,
    mudSlowPct: 25,
    forestCoverPct: 25,
  },
  /**
   * Instant Supply for the player who breaks crystal open. Income is 8 Supply/s: a core is half a minute of it, so
   * worth a detour; a cell is about one infantry squad's small change.
   */
  crystals: { coreSupply: 250, cellSupply: 25 },
  disasters: {
    minStartTick: 3600,
    perMatch: { min: 2, max: 4 },
    hubSafeRadiusM: 20,
    settings: ["off", "light", "chaos"],
    ranked: "light",
  },
  win: { controlPointsToHold: 3, controlPointsTotal: 5, holdTicks: 1200 },
  /** Sim tuning overrides. A control victory counts from minute 11, so that matches run into the closing phase. */
  sim: { controlWinAfterTick: 13200 },
  lockstep: { inputDelayTicks: 3, hashIntervalTicks: 50, aiTakeoverAfterSilentTicks: 200, snapshotIntervalTicks: 600 },
} as const;

/** Damage multipliers in % by damage type vs armour class (counter triangle). */
export const DAMAGE_MATRIX: Readonly<Record<DamageType, Readonly<Record<ArmorClass, number>>>> = {
  ballistic: { infantry: 100, vehicle: 50, air: 125, structure: 40 },
  explosive: { infantry: 75, vehicle: 150, air: 50, structure: 150 },
  energy: { infantry: 75, vehicle: 150, air: 100, structure: 75 },
  acid: { infantry: 80, vehicle: 145, air: 100, structure: 100 },
};
