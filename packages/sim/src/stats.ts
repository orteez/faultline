/**
 * Per-match statistics in typed arrays. Written by the systems with O(1) increments (no
 * allocation, no logging). NOT part of the state hash — stats never feed back into the sim —
 * but they are deterministic, so two runs of the same match produce identical stats.
 */
export class MatchStats {
  readonly players: number;
  readonly nUnits: number;
  readonly nBuildings: number;
  readonly nPowers: number;
  /** Supply earned (Q16.16 summed in float64 — exact for any realistic match). */
  readonly supplyEarned: Float64Array;
  /** Whole Supply paid out by crystals (also part of `supplyEarned`). */
  readonly supplyFromCrystals: Float64Array;
  /** Whole Supply spent (buildings, units, upgrades, Dozer edits). */
  readonly supplySpent: Float64Array;
  readonly unitsBuilt: Uint32Array;
  readonly unitsLost: Uint32Array;
  readonly buildingsBuilt: Uint32Array;
  readonly buildingsLost: Uint32Array;
  /** Enemy entities killed. */
  readonly kills: Uint32Array;
  /** Damage dealt per player × damage type (ballistic, explosive, energy, acid). */
  readonly damageByType: Float64Array;
  /** Damage dealt per player × attacking unit def (unit cost-effectiveness). */
  readonly damageByUnit: Float64Array;
  /** Damage dealt by leader powers per player. */
  readonly damageByPowers: Float64Array;
  /** Successful terraform transactions (Dozer edits + terraform powers + craters) per player. */
  readonly terraformEdits: Uint32Array;
  readonly terraformCells: Uint32Array;
  readonly powersCast: Uint32Array;
  /** Tick each player reached tier 1/2/3 (-1 never). */
  readonly tierTick: Int32Array;
  readonly firstPowerTick: Int32Array;
  readonly controlCaptures: Uint32Array;
  /** Attack commands rejected because the target was hidden by fog (ADR-0017 / ADR-0033). */
  readonly hiddenTargetRejects: Uint32Array;
  /** First tick any damage was dealt between players (-1 never). */
  firstFightTick = -1;

  constructor(players: number, nUnits: number, nBuildings: number, nPowers: number) {
    this.players = players;
    this.nUnits = nUnits;
    this.nBuildings = nBuildings;
    this.nPowers = nPowers;
    this.supplyEarned = new Float64Array(players);
    this.supplyFromCrystals = new Float64Array(players);
    this.supplySpent = new Float64Array(players);
    this.unitsBuilt = new Uint32Array(players * nUnits);
    this.unitsLost = new Uint32Array(players * nUnits);
    this.buildingsBuilt = new Uint32Array(players * nBuildings);
    this.buildingsLost = new Uint32Array(players * nBuildings);
    this.kills = new Uint32Array(players);
    this.damageByType = new Float64Array(players * 4);
    this.damageByUnit = new Float64Array(players * nUnits);
    this.damageByPowers = new Float64Array(players);
    this.terraformEdits = new Uint32Array(players);
    this.terraformCells = new Uint32Array(players);
    this.powersCast = new Uint32Array(players * nPowers);
    this.tierTick = new Int32Array(players * 3).fill(-1);
    this.firstPowerTick = new Int32Array(players).fill(-1);
    this.controlCaptures = new Uint32Array(players);
    this.hiddenTargetRejects = new Uint32Array(players);
  }
}
