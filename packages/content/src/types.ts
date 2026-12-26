/**
 * Content schema. All numbers are INTEGERS (the sim is integer/fixed-point only):
 *   distances in metres, times in ticks (20 Hz), speeds in cm/s, percentages as whole %.
 * Adding a leader, power or disaster is a data change, not a code change.
 */

export type Faction = "vanguard" | "verdant";
export type TerrainName = "grass" | "forest" | "water" | "mud" | "bedrock" | "crystal";
export type Affects = "enemy" | "ally" | "all";

/** Area an effect applies to, centred on the power's target (or along its line). */
export type Shape =
  | { kind: "circle"; radiusM: number }
  | { kind: "square"; halfSizeM: number }
  | { kind: "line"; lengthM: number; widthM: number }
  /** Whole map (ultimates such as Deluge / Blitzkrieg). */
  | { kind: "global" };

interface EffectBase {
  shape: Shape;
  /** Ticks after the power resolves before this effect applies (sequencing). Default 0. */
  delayTicks?: number;
}

export interface TerraformEffect extends EffectBase {
  kind: "terraform";
  /** Levels to add (negative digs). */
  delta: number;
  /** Spread the edit over this many ticks (0 = instant). */
  overTicks?: number;
  /** Units standing in the area ride up/down with it (Tectonic Shift). Bedrock is never edited. */
  carryUnits?: boolean;
  /** Bypasses enemy anchor zones (Undermine). Anti-wall-in still applies. */
  ignoresAnchorZones?: boolean;
  /**
   * A fault line (disasters, line shapes): the ground on one side moves by `delta`, on the other by `-delta`. In every
   * stretch of `everyCells` along the line, `gapCells` at a seeded place stay put, so that there is a way through.
   */
  fault?: { everyCells: number; gapCells: number };
}

export interface SetTerrainEffect extends EffectBase {
  kind: "setTerrain";
  terrain: TerrainName;
  /** Revert after this many ticks; 0 = permanent. */
  ticks: number;
  /** Only convert cells currently of these types. */
  onlyOn?: TerrainName[];
  /** Only cells at or below this height level, or below the map's median height. */
  onlyBelowHeight?: number | "median";
}

export interface DamageEffect extends EffectBase {
  kind: "damage";
  amount: number;
  target: "units" | "structures" | "all";
  affects: Affects;
  /** Sweep the area over this many ticks, hitting each target once as the front reaches it (0 = instant). */
  overTicks?: number;
  /** Chance to crater soft ground, in %. */
  craterPct?: number;
}

export type StatusName =
  | "slow"
  | "stun"
  | "root"
  | "haste"
  | "damageBuff"
  | "rangeBuff"
  | "heal"
  | "knockback"
  | "reveal"
  | "blind"
  | "vehicleBlock"
  | "aircraftSlow";

export interface StatusEffect extends EffectBase {
  kind: "status";
  status: StatusName;
  /** % for buffs/slows, metres for knockback, HP/s for heal. */
  magnitude: number;
  ticks: number;
  affects: Affects;
  condition?: "highGround" | "inForest";
}

export interface SpawnEffect extends EffectBase {
  kind: "spawn";
  /** UnitDef or BuildingDef id. */
  what: string;
  count: number;
  /** Despawn after this many ticks; 0 = permanent. */
  lifetimeTicks: number;
}

export type Effect = TerraformEffect | SetTerrainEffect | DamageEffect | StatusEffect | SpawnEffect;

export type Targeting = "point" | "line" | "self" | "global" | "enemyBase" | "pointWithVision";

export interface Power {
  id: string;
  leader: string;
  name: string;
  description: string;
  /** 0..2 active powers, 3 ultimate. */
  slot: 0 | 1 | 2 | 3;
  cooldownTicks: number;
  /** Command Energy cost (renamed from GDD "Power-energy" to avoid clashing with the Power resource). */
  ceCost: number;
  /** Ground warning before effects land (ultimates ≥ 3 s). */
  telegraphTicks: number;
  /** Leader points to unlock. */
  unlockLp: number;
  targeting: Targeting;
  rangeM: number;
  effects: Effect[];
  /** How the opponent can answer it (design rule: every terrain power has a counter). */
  counter: string;
}

export interface PassiveModifier {
  stat:
    | "terraformSpeedPct"
    | "explosiveStructureDamagePct"
    | "veterancyRatePct"
    | "forestHealPerSecond"
    | "waterSlowImmune"
    | "infantryBurrow";
  value: number;
}

export interface Leader {
  id: string;
  name: string;
  title: string;
  faction: Faction;
  playstyle: string;
  passive: { description: string; modifiers: PassiveModifier[] };
  /** Exactly three active power ids (slots 0..2). */
  powers: [string, string, string];
  ultimate: string;
  /** Signature VFX colour, #RRGGBB. */
  color: string;
}

export type UnitRole =
  | "starterInfantry"
  | "antiVehicleInfantry"
  | "terraformer"
  | "scout"
  | "mainTank"
  | "antiAir"
  | "aircraft"
  | "artillery"
  | "super";
export type ArmorClass = "infantry" | "vehicle" | "air" | "structure";
export type DamageType = "ballistic" | "explosive" | "energy" | "acid";
export type UnitTrait =
  | "capturer"
  | "antiAirOnly"
  | "groundOnly"
  | "flying"
  | "makesCraters"
  | "flattensForest"
  | "swimsFloods"
  | "entrench"
  | "fieldRepair"
  | "concussive"
  | "bioRegen"
  | "corrosive";

export interface UnitDef {
  id: string;
  name: string;
  faction: Faction;
  role: UnitRole;
  tier: 1 | 2 | 3;
  costSupply: number;
  /** Population weight (pop caps are per mode, see rules). */
  pop: number;
  buildTicks: number;
  producedAt: string;
  hp: number;
  armor: ArmorClass;
  damage: number;
  damageType: DamageType;
  attackTicks: number;
  rangeM: number;
  sightM: number;
  speedCmps: number;
  /** How fast this weapon's shot flies; the sim's default when left out. Artillery shells arc. */
  shotSpeedMps?: number;
  /** Radius a shot bursts over. Left out, it hits its target alone. */
  splashRadiusM?: number;
  canTerraform?: boolean;
  /** Max alive per player (super units: 1). 0 = unlimited. */
  maxAlive?: number;
  traits?: UnitTrait[];
}

export type BuildingSlot = "pad" | "socket" | "turret" | "none";

export interface BuildingDef {
  id: string;
  name: string;
  slot: BuildingSlot;
  costSupply: number;
  buildTicks: number;
  hp: number;
  role: string;
  /** False for power-spawned structures (Drop Bunker, Seed Pod, Tunnel). */
  buildable: boolean;
  supplyPerSecond?: number;
  powerTier?: number;
  popCap?: number;
  lpRatePct?: number;
  maxPerPlayer?: number;
  anchorRadiusM?: number;
  produces?: string[];
  requiresResourceNode?: boolean;
}

export interface DisasterDef {
  id: string;
  name: string;
  light: boolean;
  warningTicks: number;
  durationTicks: number;
  /** What players see/hear during the warning. */
  warning: string;
  effects: Effect[];
  /** Never within this distance of a main hub (GDD: 20 m). */
  hubSafeRadiusM: number;
  /** Relative weight in a map's disaster pool. */
  weight: number;
  biomes: string[];
}
