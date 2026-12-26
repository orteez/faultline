/**
 * Content → flat typed tables the systems read every tick.
 *
 * The Sim never reads the global CONTENT directly: it is injected through
 * `SimConfig.content` (defaulting to @faultline/content's CONTENT), compiled once here,
 * and every number is converted to the sim's integer units (ticks, Q16.16 metres).
 * Arena runs pass a patched copy (balance overrides) without touching globals.
 *
 * Knobs the GDD implies but `RULES` does not (yet) define live in `SimTuning`;
 * content may override any of them through `rules.sim` (deep partial), so they are
 * still data-driven and part of CONTENT_VERSION when present.
 */
import {
  CONTENT,
  type ContentBundle,
  type DisasterDef,
  type Effect,
  type Leader,
  type Power,
  type UnitDef,
} from "@faultline/content";

const ARMORS = ["infantry", "vehicle", "air", "structure"] as const;
const DAMAGE_TYPES = ["ballistic", "explosive", "energy", "acid"] as const;
const FACTIONS = ["vanguard", "verdant"] as const;
const SLOTS = ["pad", "socket", "turret", "none"] as const;
const TERRAINS = ["grass", "forest", "water", "mud", "bedrock", "crystal"] as const;

export const ARMOR_NAMES: readonly string[] = ARMORS;
export const DAMAGE_TYPE_NAMES: readonly string[] = DAMAGE_TYPES;
export const ArmorClass = { Infantry: 0, Vehicle: 1, Air: 2, Structure: 3 } as const;
export const BuildingSlotKind = { Pad: 0, Socket: 1, Turret: 2, None: 3 } as const;

/** Unit flag bits (CompiledContent.uFlags). */
export const UnitFlag = {
  CanTerraform: 1,
  Flying: 2,
  AntiAirOnly: 4,
  NoAir: 8,
  Capturer: 16,
  MakesCraters: 32,
  FlattensForest: 64,
  SwimsFloods: 128,
  /** Artillery: shells are aimed at the ground and can be dodged. */
  Lobbed: 256,
  Entrench: 512,
  FieldRepair: 1024,
  Concussive: 2048,
  BioRegen: 4096,
  Corrosive: 8192,
} as const;

/** Weapon target mask. */
export const TargetMask = { Ground: 1, Air: 2, Both: 3 } as const;

export interface StructureWeapon {
  damage: number;
  damageType: (typeof DAMAGE_TYPES)[number];
  attackTicks: number;
  rangeM: number;
  targets: "ground" | "air" | "both";
  /** Metres per second; 100 when left out. */
  shotSpeedMps?: number;
}

export interface SimTuning {
  /** Pop cap before any reactor (reactors add BuildingDef.popCap each; mode cap is the ceiling). */
  basePopCap: number;
  /** Starting squad (GDD: base + 6 units) by unit role, resolved per faction. */
  startingSquad: { role: UnitDef["role"]; count: number }[];
  /** Supply cost to upgrade to tier 2 / tier 3 (time comes from rules.hubUpgradeTicks). */
  tierUpgradeCostSupply: [number, number];
  /** Extractors bind to a free resource node within this many metres of their hub. */
  nodeRadiusM: number;
  /** Supply in a resource node when the map does not say (≈ 4 Supply/s × 6 min). */
  nodeSupply: number;
  /** Procedural maps: resource nodes per base pad. */
  nodesPerPad: number;
  /** A friendly unit must be this close to claim an expansion pad. */
  claimRangeM: number;
  /** Ticks of uncontested presence to capture a control point. */
  captureTicks: number;
  /**
   * Earliest tick a control-point victory can be awarded (GDD: the control win belongs to the
   * "Closer" phase, 10:00–15:00). The hold clock may start earlier.
   */
  controlWinAfterTick: number;
  /** Default control-point radius when the map does not give one. */
  controlRadiusM: number;
  /** 1 LP per this much Supply value of enemy units/buildings killed. */
  lpPerKillSupply: number;
  /** Each held control point adds 1 LP per this many ticks. */
  lpPerControlPointTicks: number;
  /** Dozer works when within this distance of the edit centre. */
  dozerReachM: number;
  /** Units on cells at or above this level count as "high ground" (status conditions). */
  highGroundLevel: number;
  /** Fog of war: sight of structures (content has none; a longer weapon range wins). */
  structureSightM: number;
  /** Fog of war: sight a captured control point gives its team. */
  controlPointSightM: number;
  /** Weapons for structures (BuildingDef has no weapon fields yet). */
  structureWeapons: Record<string, StructureWeapon>;
}

export const DEFAULT_TUNING: SimTuning = {
  basePopCap: 40,
  startingSquad: [
    { role: "starterInfantry", count: 4 },
    { role: "scout", count: 1 },
    { role: "terraformer", count: 1 },
  ],
  tierUpgradeCostSupply: [150, 250],
  nodeRadiusM: 48,
  nodeSupply: 1440,
  nodesPerPad: 2,
  claimRangeM: 30,
  captureTicks: 200,
  controlWinAfterTick: 20 * 60 * 10,
  controlRadiusM: 12,
  lpPerKillSupply: 600,
  lpPerControlPointTicks: 1200,
  dozerReachM: 8,
  highGroundLevel: 4,
  structureSightM: 24,
  controlPointSightM: 24,
  structureWeapons: {
    turret_ground: {
      damage: 30,
      damageType: "ballistic",
      attackTicks: 10,
      rangeM: 28,
      targets: "ground",
      shotSpeedMps: 120,
    },
    turret_air: { damage: 40, damageType: "ballistic", attackTicks: 10, rangeM: 30, targets: "air", shotSpeedMps: 160 },
    seed_pod: { damage: 20, damageType: "acid", attackTicks: 10, rangeM: 24, targets: "both", shotSpeedMps: 60 },
    drop_bunker: {
      damage: 25,
      damageType: "ballistic",
      attackTicks: 10,
      rangeM: 24,
      targets: "both",
      shotSpeedMps: 120,
    },
    hub: { damage: 20, damageType: "ballistic", attackTicks: 10, rangeM: 22, targets: "both", shotSpeedMps: 120 },
  },
};

/** Loose structural view of RULES so patched copies (numbers, not literals) are accepted. */
export interface ContentRules {
  startingSupply: number;
  baseIncomePerSecond: number;
  popCap: Readonly<Record<string, number>>;
  reactorsForTier: readonly number[];
  hubUpgradeTicks: { readonly t2: number; readonly t3: number };
  resourceNodeLifetimeTicks: number;
  lpPerTicksFromTime: number;
  comebackLpBonusPct: number;
  commandEnergy: { readonly max: number; readonly regenPerSecond: number };
  terrain: {
    readonly dozerActionCostSupply: number;
    readonly dozerActionTicks: number;
    readonly anchorRadiusM: number;
    readonly highGroundRangeBonusPct: number;
    readonly highGroundDamageReductionPct: number;
    readonly highGroundVisionBonusPct: number;
    readonly waterSlowPct: number;
    readonly mudSlowPct: number;
    readonly forestCoverPct: number;
  };
  readonly crystals: { readonly coreSupply: number; readonly cellSupply: number };
  win: { readonly controlPointsToHold: number; readonly controlPointsTotal: number; readonly holdTicks: number };
  /** Optional sim tuning overrides (see SimTuning). */
  sim?: Partial<SimTuning>;
}

export interface GameContent extends ContentBundle {
  rules: ContentRules;
  damageMatrix: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export const DEFAULT_CONTENT: GameContent = CONTENT;

const q16 = (metres: number) => (metres * 65536) | 0;
/** Metres per second to Q16.16 metres per tick. */
const perTick = (mps: number) => Math.trunc((mps * 65536) / 20);
const DEFAULT_SHOT_SPEED_MPS = 100;

function indexOf<T extends string>(list: readonly T[], v: string, what: string): number {
  const i = (list as readonly string[]).indexOf(v);
  if (i < 0) throw new Error(`content: unknown ${what} "${v}"`);
  return i;
}

/** A power's effects, flattened. */
export interface CompiledPower {
  def: Power;
  index: number;
  leader: number;
  slot: number;
  cooldown: number;
  ceCost: number;
  telegraph: number;
  unlockLp: number;
  range: number;
  targeting: Power["targeting"];
  effects: readonly Effect[];
  /** Pre-resolved spawn targets per effect (unit index, building index or -1). */
  spawnUnit: Int32Array;
  spawnBuilding: Int32Array;
  terrainOf: Int32Array;
}

/** A dynamic disaster's effects, flattened. */
export interface CompiledDisaster {
  def: DisasterDef;
  index: number;
  light: boolean;
  warningTicks: number;
  durationTicks: number;
  hubSafeRadiusCells: number;
  weight: number;
  biomes: readonly string[];
  effects: readonly Effect[];
  spawnUnit: Int32Array;
  spawnBuilding: Int32Array;
  terrainOf: Int32Array;
}

export class CompiledContent {
  readonly source: GameContent;
  readonly tuning: SimTuning;
  readonly units: readonly UnitDef[];
  readonly unitIndex: ReadonlyMap<string, number>;
  readonly buildingIndex: ReadonlyMap<string, number>;
  readonly leaderIndex: ReadonlyMap<string, number>;
  readonly powerIndex: ReadonlyMap<string, number>;
  readonly disasterIndex: ReadonlyMap<string, number>;
  readonly leaders: readonly Leader[];
  readonly powers: readonly CompiledPower[];
  readonly disasters: readonly CompiledDisaster[];

  // units
  readonly uCost: Int32Array;
  readonly uPop: Int32Array;
  readonly uBuildTicks: Int32Array;
  readonly uProducer: Int32Array;
  readonly uHp: Int32Array;
  readonly uArmor: Uint8Array;
  readonly uDamage: Int32Array;
  readonly uDamageType: Uint8Array;
  readonly uAttackTicks: Int32Array;
  /** Q16.16 metres. */
  readonly uRange: Int32Array;
  readonly uSight: Int32Array;
  /** Vision radius in whole metres (fog of war); uSight is the targeting radius. */
  readonly uSightM: Int32Array;
  /** Q16.16 metres per tick. */
  readonly uSpeed: Int32Array;
  readonly uTier: Uint8Array;
  readonly uFaction: Uint8Array;
  readonly uFlags: Uint16Array;
  /** Shot speed, Q16.16 metres per tick. */
  readonly uShotSpeed: Int32Array;
  /** Splash radius, Q16.16 metres. */
  readonly uSplash: Int32Array;
  readonly uMaxAlive: Int32Array;

  // buildings
  readonly bCost: Int32Array;
  readonly bBuildTicks: Int32Array;
  readonly bHp: Int32Array;
  readonly bSlot: Uint8Array;
  readonly bBuildable: Uint8Array;
  /** Q16.16 Supply per tick. */
  readonly bIncome: Int32Array;
  readonly bPowerTier: Int32Array;
  readonly bPopCap: Int32Array;
  readonly bLpRatePct: Int32Array;
  readonly bMaxPerPlayer: Int32Array;
  readonly bAnchorCells: Int32Array;
  readonly bRequiresNode: Uint8Array;
  readonly bProduces: Uint8Array;
  readonly bDamage: Int32Array;
  readonly bDamageType: Uint8Array;
  readonly bAttackTicks: Int32Array;
  readonly bRange: Int32Array;
  readonly bShotSpeed: Int32Array;
  /** A lobbed shell is in the air at least this long, however short the range. */
  readonly lobbedMinTicks = 16;
  readonly bTargets: Uint8Array;

  /** damageMatrix[type * 4 + armor] in %. */
  readonly matrix: Int32Array;

  // leaders
  readonly lFaction: Uint8Array;
  /** Power index per leader slot 0..3 (leader * 4 + slot). */
  readonly lPowers: Int32Array;
  readonly lTerraformSpeedPct: Int32Array;
  readonly lExplosiveStructurePct: Int32Array;
  readonly lForestHealPerSec: Int32Array;
  readonly lWaterImmune: Uint8Array;
  readonly lVeterancyRatePct: Int32Array;
  readonly lInfantryBurrow: Uint8Array;

  // rules
  readonly startingSupply: number;
  /** Q16.16 per tick. */
  readonly baseIncome: number;
  readonly popCaps: Readonly<Record<string, number>>;
  readonly reactorsForTier: readonly number[];
  readonly tierUpgradeTicks: readonly [number, number];
  readonly lpPerTicks: number;
  readonly comebackPct: number;
  /** Q16.16. */
  readonly ceMax: number;
  readonly ceRegen: number;
  readonly dozerCost: number;
  readonly dozerTicks: number;
  readonly hgRangePct: number;
  readonly hgVisionPct: number;
  readonly hgDamageReductionPct: number;
  readonly waterSlowPct: number;
  readonly mudSlowPct: number;
  readonly forestCoverPct: number;
  readonly cpToHold: number;
  readonly holdTicks: number;
  readonly hubDef: number;
  readonly tunnelDef: number;
  /** The neutral building that pays out when destroyed, -1 if the content has none. */
  readonly crystalCoreDef: number;
  readonly crystalCoreSupply: number;
  readonly crystalCellSupply: number;
  readonly seedPodDef: number;
  readonly anchorCells: number;

  constructor(src: GameContent) {
    this.source = src;
    const t = { ...DEFAULT_TUNING, ...(src.rules.sim ?? {}) } as SimTuning;
    t.structureWeapons = { ...DEFAULT_TUNING.structureWeapons, ...(src.rules.sim?.structureWeapons ?? {}) };
    this.tuning = t;
    const U = src.units;
    const B = src.buildings;
    this.units = U;
    this.unitIndex = new Map(U.map((u, i) => [u.id, i]));
    this.buildingIndex = new Map(B.map((b, i) => [b.id, i]));
    this.leaders = src.leaders;
    this.leaderIndex = new Map(src.leaders.map((l, i) => [l.id, i]));
    this.powerIndex = new Map(src.powers.map((p, i) => [p.id, i]));
    this.disasterIndex = new Map(src.disasters.map((d, i) => [d.id, i]));

    const nu = U.length;
    this.uCost = new Int32Array(nu);
    this.uPop = new Int32Array(nu);
    this.uBuildTicks = new Int32Array(nu);
    this.uProducer = new Int32Array(nu);
    this.uHp = new Int32Array(nu);
    this.uArmor = new Uint8Array(nu);
    this.uDamage = new Int32Array(nu);
    this.uDamageType = new Uint8Array(nu);
    this.uAttackTicks = new Int32Array(nu);
    this.uRange = new Int32Array(nu);
    this.uSight = new Int32Array(nu);
    this.uSightM = new Int32Array(nu);
    this.uSpeed = new Int32Array(nu);
    this.uTier = new Uint8Array(nu);
    this.uFaction = new Uint8Array(nu);
    this.uFlags = new Uint16Array(nu);
    this.uShotSpeed = new Int32Array(nu);
    this.uSplash = new Int32Array(nu);
    this.uMaxAlive = new Int32Array(nu);
    for (let i = 0; i < nu; i++) {
      const u = U[i];
      this.uCost[i] = u.costSupply;
      this.uPop[i] = u.pop;
      this.uBuildTicks[i] = Math.max(1, u.buildTicks);
      const prod = this.buildingIndex.get(u.producedAt);
      if (prod === undefined) throw new Error(`content: unit ${u.id} produced at unknown ${u.producedAt}`);
      this.uProducer[i] = prod;
      this.uHp[i] = Math.max(1, u.hp);
      this.uArmor[i] = indexOf(ARMORS, u.armor, "armor");
      this.uDamage[i] = u.damage;
      this.uDamageType[i] = indexOf(DAMAGE_TYPES, u.damageType, "damage type");
      this.uAttackTicks[i] = Math.max(1, u.attackTicks);
      this.uRange[i] = q16(u.rangeM);
      this.uSight[i] = q16(Math.max(u.sightM, u.rangeM));
      this.uSightM[i] = Math.trunc(u.sightM);
      this.uSpeed[i] = Math.trunc((u.speedCmps * 65536) / 2000);
      this.uTier[i] = u.tier;
      this.uFaction[i] = indexOf(FACTIONS, u.faction, "faction");
      const traits = u.traits ?? [];
      let f = 0;
      if (u.canTerraform) f |= UnitFlag.CanTerraform;
      if (traits.includes("flying")) f |= UnitFlag.Flying;
      if (traits.includes("antiAirOnly")) f |= UnitFlag.AntiAirOnly;
      if (u.role === "artillery" || traits.includes("groundOnly")) f |= UnitFlag.NoAir;
      if (u.role !== "terraformer" && !traits.includes("flying")) f |= UnitFlag.Capturer;
      if (traits.includes("makesCraters")) f |= UnitFlag.MakesCraters;
      if (traits.includes("flattensForest")) f |= UnitFlag.FlattensForest;
      if (traits.includes("swimsFloods")) f |= UnitFlag.SwimsFloods;
      if (u.role === "artillery") f |= UnitFlag.Lobbed;
      if (traits.includes("entrench")) f |= UnitFlag.Entrench;
      if (traits.includes("fieldRepair")) f |= UnitFlag.FieldRepair;
      if (traits.includes("concussive")) f |= UnitFlag.Concussive;
      if (traits.includes("bioRegen")) f |= UnitFlag.BioRegen;
      if (traits.includes("corrosive")) f |= UnitFlag.Corrosive;
      this.uShotSpeed[i] = perTick(u.shotSpeedMps ?? DEFAULT_SHOT_SPEED_MPS);
      this.uSplash[i] = q16(u.splashRadiusM ?? 0);
      this.uFlags[i] = f;
      this.uMaxAlive[i] = u.maxAlive ?? 0;
    }

    const nb = B.length;
    this.bCost = new Int32Array(nb);
    this.bBuildTicks = new Int32Array(nb);
    this.bHp = new Int32Array(nb);
    this.bSlot = new Uint8Array(nb);
    this.bBuildable = new Uint8Array(nb);
    this.bIncome = new Int32Array(nb);
    this.bPowerTier = new Int32Array(nb);
    this.bPopCap = new Int32Array(nb);
    this.bLpRatePct = new Int32Array(nb);
    this.bMaxPerPlayer = new Int32Array(nb);
    this.bAnchorCells = new Int32Array(nb);
    this.bRequiresNode = new Uint8Array(nb);
    this.bProduces = new Uint8Array(nb);
    this.bDamage = new Int32Array(nb);
    this.bDamageType = new Uint8Array(nb);
    this.bAttackTicks = new Int32Array(nb);
    this.bRange = new Int32Array(nb);
    this.bShotSpeed = new Int32Array(nb);
    this.bTargets = new Uint8Array(nb);
    for (let i = 0; i < nb; i++) {
      const b = B[i];
      this.bCost[i] = b.costSupply;
      this.bBuildTicks[i] = Math.max(1, b.buildTicks);
      this.bHp[i] = Math.max(1, b.hp);
      this.bSlot[i] = indexOf(SLOTS, b.slot, "building slot");
      this.bBuildable[i] = b.buildable ? 1 : 0;
      this.bIncome[i] = Math.trunc(((b.supplyPerSecond ?? 0) * 65536) / 20);
      this.bPowerTier[i] = b.powerTier ?? 0;
      this.bPopCap[i] = b.popCap ?? 0;
      this.bLpRatePct[i] = b.lpRatePct ?? 0;
      this.bMaxPerPlayer[i] = b.maxPerPlayer ?? 0;
      this.bAnchorCells[i] = b.anchorRadiusM ? Math.ceil(b.anchorRadiusM / 2) : 0;
      this.bRequiresNode[i] = b.requiresResourceNode ? 1 : 0;
      this.bProduces[i] = (b.produces?.length ?? 0) > 0 ? 1 : 0;
      const w = t.structureWeapons[b.id];
      if (w) {
        this.bDamage[i] = w.damage;
        this.bDamageType[i] = indexOf(DAMAGE_TYPES, w.damageType, "damage type");
        this.bAttackTicks[i] = Math.max(1, w.attackTicks);
        this.bRange[i] = q16(w.rangeM);
        this.bShotSpeed[i] = perTick(w.shotSpeedMps ?? DEFAULT_SHOT_SPEED_MPS);
        this.bTargets[i] = w.targets === "ground" ? 1 : w.targets === "air" ? 2 : 3;
      }
    }

    this.matrix = new Int32Array(16);
    for (let d = 0; d < 4; d++)
      for (let a = 0; a < 4; a++) this.matrix[d * 4 + a] = src.damageMatrix[DAMAGE_TYPES[d]]?.[ARMORS[a]] ?? 100;

    const nl = src.leaders.length;
    this.lFaction = new Uint8Array(nl);
    this.lPowers = new Int32Array(nl * 4).fill(-1);
    this.lTerraformSpeedPct = new Int32Array(nl);
    this.lExplosiveStructurePct = new Int32Array(nl);
    this.lForestHealPerSec = new Int32Array(nl);
    this.lWaterImmune = new Uint8Array(nl);
    this.lVeterancyRatePct = new Int32Array(nl);
    this.lInfantryBurrow = new Uint8Array(nl);
    for (let i = 0; i < nl; i++) {
      const l = src.leaders[i];
      this.lFaction[i] = indexOf(FACTIONS, l.faction, "faction");
      const slots = [...l.powers, l.ultimate];
      for (let s = 0; s < 4; s++) this.lPowers[i * 4 + s] = this.powerIndex.get(slots[s]) ?? -1;
      for (const m of l.passive.modifiers) {
        if (m.stat === "terraformSpeedPct") this.lTerraformSpeedPct[i] = m.value;
        else if (m.stat === "explosiveStructureDamagePct") this.lExplosiveStructurePct[i] = m.value;
        else if (m.stat === "forestHealPerSecond") this.lForestHealPerSec[i] = m.value;
        else if (m.stat === "waterSlowImmune") this.lWaterImmune[i] = m.value ? 1 : 0;
        else if (m.stat === "veterancyRatePct") this.lVeterancyRatePct[i] = m.value;
        else if (m.stat === "infantryBurrow") this.lInfantryBurrow[i] = m.value ? 1 : 0;
      }
    }

    this.powers = src.powers.map((p, index): CompiledPower => {
      const n = p.effects.length;
      const spawnUnit = new Int32Array(n).fill(-1);
      const spawnBuilding = new Int32Array(n).fill(-1);
      const terrainOf = new Int32Array(n).fill(-1);
      p.effects.forEach((e, k) => {
        if (e.kind === "spawn") {
          spawnUnit[k] = this.unitIndex.get(e.what) ?? -1;
          spawnBuilding[k] = this.buildingIndex.get(e.what) ?? -1;
        } else if (e.kind === "setTerrain") terrainOf[k] = indexOf(TERRAINS, e.terrain, "terrain");
      });
      return {
        def: p,
        index,
        leader: this.leaderIndex.get(p.leader) ?? -1,
        slot: p.slot,
        cooldown: p.cooldownTicks,
        ceCost: p.ceCost,
        telegraph: p.telegraphTicks,
        unlockLp: p.unlockLp,
        range: q16(p.rangeM),
        targeting: p.targeting,
        effects: p.effects,
        spawnUnit,
        spawnBuilding,
        terrainOf,
      };
    });

    this.disasters = src.disasters.map((d, index): CompiledDisaster => {
      const n = d.effects.length;
      const spawnUnit = new Int32Array(n).fill(-1);
      const spawnBuilding = new Int32Array(n).fill(-1);
      const terrainOf = new Int32Array(n).fill(-1);
      d.effects.forEach((e, k) => {
        if (e.kind === "spawn") {
          spawnUnit[k] = this.unitIndex.get(e.what) ?? -1;
          spawnBuilding[k] = this.buildingIndex.get(e.what) ?? -1;
        } else if (e.kind === "setTerrain") terrainOf[k] = indexOf(TERRAINS, e.terrain, "terrain");
      });
      return {
        def: d,
        index,
        light: d.light,
        warningTicks: d.warningTicks,
        durationTicks: d.durationTicks,
        hubSafeRadiusCells: Math.ceil(d.hubSafeRadiusM / 2),
        weight: Math.max(1, d.weight),
        biomes: d.biomes,
        effects: d.effects,
        spawnUnit,
        spawnBuilding,
        terrainOf,
      };
    });

    const r = src.rules;
    this.startingSupply = r.startingSupply;
    this.baseIncome = Math.trunc((r.baseIncomePerSecond * 65536) / 20);
    this.popCaps = r.popCap;
    this.reactorsForTier = r.reactorsForTier;
    this.tierUpgradeTicks = [r.hubUpgradeTicks.t2, r.hubUpgradeTicks.t3];
    this.lpPerTicks = Math.max(1, r.lpPerTicksFromTime);
    this.comebackPct = r.comebackLpBonusPct;
    this.ceMax = r.commandEnergy.max * 65536;
    this.ceRegen = Math.trunc((r.commandEnergy.regenPerSecond * 65536) / 20);
    this.dozerCost = r.terrain.dozerActionCostSupply;
    this.dozerTicks = Math.max(1, r.terrain.dozerActionTicks);
    this.hgRangePct = r.terrain.highGroundRangeBonusPct;
    this.hgVisionPct = r.terrain.highGroundVisionBonusPct;
    this.hgDamageReductionPct = r.terrain.highGroundDamageReductionPct;
    this.waterSlowPct = r.terrain.waterSlowPct;
    this.mudSlowPct = r.terrain.mudSlowPct;
    this.forestCoverPct = r.terrain.forestCoverPct;
    this.cpToHold = r.win.controlPointsToHold;
    this.holdTicks = r.win.holdTicks;
    this.anchorCells = Math.ceil(r.terrain.anchorRadiusM / 2);
    const hub = this.buildingIndex.get("hub");
    if (hub === undefined) throw new Error('content: needs a building with id "hub"');
    this.hubDef = hub;
    this.tunnelDef = this.buildingIndex.get("tunnel") ?? -1;
    this.crystalCoreDef = this.buildingIndex.get("crystal_core") ?? -1;
    this.crystalCoreSupply = r.crystals.coreSupply;
    this.crystalCellSupply = r.crystals.cellSupply;
    this.seedPodDef = this.buildingIndex.get("seed_pod") ?? -1;
  }

  /** First unit of `faction` with `role`, or -1. */
  unitForRole(faction: number, role: string): number {
    for (let i = 0; i < this.units.length; i++)
      if (this.uFaction[i] === faction && this.units[i].role === role) return i;
    return -1;
  }

  /** Does building def `b` produce unit def `u`? */
  produces(b: number, u: number): boolean {
    return this.uProducer[u] === b && (this.source.buildings[b].produces ?? []).includes(this.units[u].id);
  }
}
