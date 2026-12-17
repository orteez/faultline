/**
 * @faultline/map — the map format contract (FMAP v1).
 *
 * CONTRACT FILE: written first so the editor, the sim loader and the asset/devkit tools can be built
 * in parallel. Changing a field here is a breaking change: bump MAP_FORMAT_VERSION and add a migration
 * in migrate.ts. Values of TerrainType / CellFlag MUST equal @faultline/sim's (packages/sim/src/terrain.ts);
 * a test asserts that.
 *
 * Coordinates: integer cells, origin top-left, x → right, y → down. 1 cell = 2 m (CELL_M).
 * Width/height must be multiples of 16 (CHUNK). Heights are 0..7 (MAX_HEIGHT).
 */

export const MAP_FORMAT_VERSION = 1;
export const MAP_CHUNK = 16;
export const MAP_MAX_HEIGHT = 7;
export const MAP_MIN_SIZE = 64;
export const MAP_MAX_SIZE = 512;

/** Same numeric values as @faultline/sim TerrainType. */
export const TerrainType = { Grass: 0, Forest: 1, Water: 2, Mud: 3, Bedrock: 4, Crystal: 5 } as const;
export type TerrainType = (typeof TerrainType)[keyof typeof TerrainType];

/** Same bit values as @faultline/sim CellFlag. */
export const CellFlag = { Bedrock: 1 << 0, Ramp: 1 << 1, Footprint: 1 << 2 } as const;

export type Biome = "canyon" | "crystal-marsh" | "snow-ridge" | "overgrown-city";
export type DisasterId = "flash_flood" | "earthquake" | "volcano" | "meteor_shower" | "storm";
export type Symmetry = "none" | "mirror-x" | "mirror-y" | "mirror-diag" | "rot-180" | "rot-90";

export interface CellPos {
  x: number;
  y: number;
}

/** Placed things. `id` is unique within the map and stable across edits (editor selection, scripts). */
export type MapObject =
  | { kind: "startHub"; id: string; pos: CellPos; slot: number; team: number } // main base pad, one per slot
  | { kind: "expansionPad"; id: string; pos: CellPos } // claimable base pad (5 sockets)
  | { kind: "resourceNode"; id: string; pos: CellPos; supply: number } // extractor site; depletes (~6 min)
  | { kind: "controlPoint"; id: string; pos: CellPos; radius: number } // win condition: hold 3 of 5
  | {
      kind: "prop";
      id: string;
      pos: CellPos;
      prop: PropKind;
      hp: number;
      dropsSupply?: number;
      rotation?: 0 | 1 | 2 | 3;
    }
  | { kind: "disasterZone"; id: string; pos: CellPos; radius: number; disasters: DisasterId[] }; // where events may land

export type PropKind = "rock" | "tree" | "bridge" | "ruin" | "wall" | "crystal_rock";

export interface MapMeta {
  id: string; // kebab-case, unique, e.g. "sunlit-canyon"
  name: string; // display name
  author: string;
  description: string;
  biome: Biome;
  players: 2 | 4 | 6; // slots
  teams: number; // usually 2
  symmetry: Symmetry; // declared symmetry; validator checks it
  disasterPool: DisasterId[];
  tags: string[]; // "ranked", "blitz", "tutorial"...
}

/** In-memory map. Grids are row-major, length width*height. */
export interface FaultlineMap {
  format: typeof MAP_FORMAT_VERSION;
  meta: MapMeta;
  width: number;
  height: number;
  heights: Uint8Array; // 0..7
  terrain: Uint8Array; // TerrainType
  flags: Uint8Array; // CellFlag bits (Bedrock, Ramp; Footprint is derived at load, never saved)
  objects: MapObject[];
}

/** Validation severity: errors block saving as "ranked" and block publish; warnings are advisory. */
export interface MapIssue {
  severity: "error" | "warning";
  code: string; // e.g. "HUB_UNREACHABLE", "ASYMMETRIC_RESOURCES"
  message: string;
  at?: CellPos;
  objectId?: string;
}

export interface FairnessReport {
  /** Per slot: path length (cells) to nearest enemy hub, supply within 40 cells, high-ground cells near base. */
  perSlot: {
    slot: number;
    pathToEnemy: number;
    nearbySupply: number;
    nearbyHighGround: number;
    expansionsWithin60: number;
  }[];
  /** 0..1, 1 = perfectly even. Ranked requires >= 0.95. */
  score: number;
}

/**
 * Public API the package exports (implementations in sibling files):
 *
 *   createMap(meta: MapMeta, width: number, height: number): FaultlineMap
 *   cloneMap(m): FaultlineMap
 *   encodeMap(m): Uint8Array            // binary .fmap: "FMAP" magic, u16 format, JSON meta+objects (len-prefixed),
 *                                       //   then RLE-compressed heights/terrain/flags; deterministic bytes
 *   decodeMap(bytes): FaultlineMap      // runs migrations
 *   mapToJSON(m): string / mapFromJSON(s): FaultlineMap   // human-diffable form (grids as RLE strings)
 *   validateMap(m): MapIssue[]          // bounds, sizes, one startHub per slot, hubs connected (same passability
 *                                       //   rule as sim: |dh| <= 1, or <= 2 into/out of a Ramp; Crystal blocks),
 *                                       //   bedrock lane exists hub→hub, no objects on water, symmetry check
 *   fairness(m): FairnessReport
 *   applySymmetry(m, sourceRegion?): void   // mirrors cells+objects per meta.symmetry
 *   generateMap(opts: { seed: number; width: number; height: number; biome: Biome; players: 2|4|6;
 *                       symmetry: Symmetry; roughness?: number; water?: number }): FaultlineMap  // integer-only
 *   mapHash(m): number                  // xxhash32/FNV over encodeMap bytes; goes into replays (map identity)
 *
 *   Brushes (pure, used by the editor and tests; all return the list of changed cell indices):
 *   brushRaise / brushLower / brushFlatten / brushSmooth / brushRamp(from,to) / brushPaintTerrain / brushFlag
 *     (m, center: CellPos, radius: number, opts) => number[]
 */
