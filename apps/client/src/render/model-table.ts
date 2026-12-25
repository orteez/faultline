/**
 * Which 3D model draws which content def (ADR-0016). Pure data and lookups, three-free.
 *
 * Every unit and building def has an entry for both factions; `null` means "no model yet, keep the
 * procedural shape". `model-table.test.ts` checks the table against the content data.
 */
import type { FactionId } from "@faultline/art-tokens";
import { BUILDINGS, UNITS } from "@faultline/content";
import { EntityType } from "@faultline/sim";

export interface ModelSpec {
  /** File under `assets/placeholders/`, without `_lodN.glb`. */
  readonly file: string;
  readonly faction: FactionId;
  /** Uniform scale to world metres: fits today's shapes, footprints and selection rings. */
  readonly scale: number;
  /** Height of the model's origin above the ground (m); non-zero for aircraft. */
  readonly hover: number;
}

export const LOD_COUNT = 3;
export type Lod = 0 | 1 | 2;

const AIR_HOVER = 3.2;

function unit(faction: FactionId, name: string, scale: number, hover = 0): ModelSpec {
  return { file: `units/${faction}_${name}`, faction, scale, hover };
}

export const UNIT_MODELS: Readonly<Record<string, ModelSpec | null>> = {
  vg_rifle_squad: unit("vanguard", "starter-infantry_t1", 0.85),
  vg_rocket_team: unit("vanguard", "anti-vehicle-infantry_t1", 0.85),
  vg_dozer: unit("vanguard", "terraformer_t1", 0.58),
  vg_jeep: unit("vanguard", "scout_t1", 0.65),
  vg_hammer_tank: unit("vanguard", "main-tank_t2", 0.5),
  vg_flak_walker: unit("vanguard", "anti-air_t2", 0.55),
  vg_gunship: unit("vanguard", "aircraft_t2", 0.55, AIR_HOVER),
  vg_mortar_crawler: unit("vanguard", "artillery_t2", 0.52),
  vg_titan: unit("vanguard", "super_t3", 0.52),
  vd_thorn_swarm: unit("verdant", "starter-infantry_t1", 0.75),
  vd_spitter: unit("verdant", "anti-vehicle-infantry_t1", 0.8),
  vd_burrow_beetle: unit("verdant", "terraformer_t1", 0.55),
  vd_skitter: unit("verdant", "scout_t1", 0.62),
  vd_carapace: unit("verdant", "main-tank_t2", 0.5),
  vd_spore_walker: unit("verdant", "anti-air_t2", 0.55),
  vd_glider: unit("verdant", "aircraft_t2", 0.55, AIR_HOVER - 0.4),
  vd_acid_lobber: unit("verdant", "artillery_t2", 0.5),
  vd_leviathan: unit("verdant", "super_t3", 0.4),
};

/** Building def id → file name part and scale. Buildings are shared defs, drawn in the owner's faction. */
const BUILDING_FILES: Readonly<Record<string, readonly [name: string, scale: number] | null>> = {
  hub: ["hub", 0.7],
  extractor: ["extractor", 0.6],
  reactor: ["reactor", 0.6],
  barracks: ["barracks", 0.6],
  foundry: ["foundry", 0.6],
  airpad: ["airpad", 0.6],
  leader_shrine: ["leader-shrine", 0.6],
  turret_ground: ["turret-ground", 0.7],
  turret_air: ["turret-air", 0.7],
  turret_anchor: ["turret-anchor", 0.7],
  drop_bunker: null,
  seed_pod: null,
  crystal_core: null,
  tunnel: null,
};

function buildingsOf(faction: FactionId): Readonly<Record<string, ModelSpec | null>> {
  return Object.fromEntries(
    Object.entries(BUILDING_FILES).map(([id, f]) => [
      id,
      f && {
        file: `buildings/${faction}_${f[0]}_t1`,
        faction,
        // The verdant hub's spikes spread wider than its plinth.
        scale: faction === "verdant" && id === "hub" ? 0.62 : f[1],
        hover: 0,
      },
    ]),
  );
}

export const BUILDING_MODELS: Readonly<Record<FactionId, Readonly<Record<string, ModelSpec | null>>>> = {
  vanguard: buildingsOf("vanguard"),
  verdant: buildingsOf("verdant"),
};

/** Sim faction index (`MatchStatePlayer.faction`) → faction id. */
export const FACTION_BY_INDEX: readonly FactionId[] = ["vanguard", "verdant"];

const UNIT_BY_DEF = UNITS.map((u) => UNIT_MODELS[u.id] ?? null);
const BUILDING_BY_DEF = FACTION_BY_INDEX.map((f) => BUILDINGS.map((b) => BUILDING_MODELS[f][b.id] ?? null));

/** The model for a snapshot record, or null to draw the procedural shape. `faction` is the owner's index, or -1. */
export function modelFor(type: number, def: number, faction: number): ModelSpec | null {
  if (type === EntityType.Unit || type === EntityType.Dozer) return UNIT_BY_DEF[def] ?? null;
  if (type === EntityType.Hub || type === EntityType.Building) return BUILDING_BY_DEF[faction]?.[def] ?? null;
  return null;
}

/** Camera distances (m) at which the next coarser LOD starts: between the three zoom snap levels. */
export const LOD_DISTANCES = [65, 140] as const;
/** Instances are not culled one by one, so crowds start at a coarser LOD (ADR-0007 triangle budget). */
export const CROWD_LOD1 = 200;
export const CROWD_LOD2 = 700;

export function lodFor(cameraDistance: number, entities: number): Lod {
  const byZoom = cameraDistance < LOD_DISTANCES[0] ? 0 : cameraDistance < LOD_DISTANCES[1] ? 1 : 2;
  const byCrowd = entities > CROWD_LOD2 ? 2 : entities > CROWD_LOD1 ? 1 : 0;
  return Math.max(byZoom, byCrowd) as Lod;
}
