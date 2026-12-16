/** Terrain types (stored in World.terrain, Uint8). Values are part of the sim contract. */
export const TerrainType = {
  Grass: 0,
  Forest: 1,
  Water: 2,
  Mud: 3,
  Bedrock: 4,
  Crystal: 5,
} as const;
export type TerrainType = (typeof TerrainType)[keyof typeof TerrainType];

export const TERRAIN_NAMES: readonly string[] = ["grass", "forest", "water", "mud", "bedrock", "crystal"];

/** Per-cell flag bits (World.flags, Uint8). */
export const CellFlag = {
  /** Height can never change. Guarantees main lanes (GDD: bedrock lines). */
  Bedrock: 1 << 0,
  /** Cell is a ramp: allows a 2-level step to a neighbour. */
  Ramp: 1 << 1,
  /** Cell is under a building/hub footprint. Height cannot change. */
  Footprint: 1 << 2,
} as const;

/**
 * Ground units cannot stand on these terrain types. Water/mud/forest only slow
 * or hide units; crystal is a solid destructible deposit.
 */
export function isBlockingTerrain(t: number): boolean {
  return t === TerrainType.Crystal;
}
