/**
 * Authored maps. The sim does not depend on @faultline/map (which depends on the sim for
 * its tests); callers convert a FaultlineMap into this structural `SimMap` (see
 * `simMapFromFaultlineMap` in @faultline/arena) and pass it as `SimConfig.map`.
 */
import { ANCHOR_RADIUS_CELLS } from "./constants.ts";
import { cellsInSquare } from "./heightfield.ts";
import type { MapLayout } from "./mapgen.ts";
import { CellFlag } from "./terrain.ts";
import type { World } from "./world.ts";

export interface SimMap {
  width: number;
  height: number;
  heights: Uint8Array;
  terrain: Uint8Array;
  /** CellFlag bits; Footprint is recomputed from hub pads. */
  flags: Uint8Array;
  /** Main base pads, index = player slot. */
  starts: { x: number; y: number }[];
  pads?: { x: number; y: number }[];
  nodes?: { x: number; y: number; supply: number }[];
  /** radius in cells; 0 = tuning default. */
  controlPoints?: { x: number; y: number; radius: number }[];
}

/** Copies an authored map into `world` and stamps hub footprints and anchor zones. */
export function loadMapIntoWorld(world: World, map: SimMap): MapLayout {
  if (map.width !== world.width || map.height !== world.height) throw new RangeError("map size mismatch");
  const n = world.cellCount;
  if (map.heights.length !== n || map.terrain.length !== n || map.flags.length !== n)
    throw new RangeError("map grids must be width*height");
  if (map.starts.length < world.players)
    throw new RangeError(`map has ${map.starts.length} start pads but the match has ${world.players} players`);
  world.heights.set(map.heights);
  world.terrain.set(map.terrain);
  for (let c = 0; c < n; c++) world.flags[c] = map.flags[c] & ~CellFlag.Footprint;
  for (let p = 0; p < world.players; p++) {
    const { x, y } = map.starts[p];
    for (const c of cellsInSquare(world, x, y, 1)) world.flags[c] |= CellFlag.Footprint;
    world.addAnchorZone(x, y, ANCHOR_RADIUS_CELLS, p);
  }
  world.baseHeights.set(world.heights);
  world.regions.rebuildAll();
  return {
    starts: map.starts.slice(0, world.players).map((s) => ({ x: s.x, y: s.y })),
    pads: (map.pads ?? []).map((s) => ({ x: s.x, y: s.y })),
    nodes: (map.nodes ?? []).map((s) => ({ x: s.x, y: s.y, supply: s.supply | 0 })),
    controlPoints: (map.controlPoints ?? []).map((s) => ({ x: s.x, y: s.y, radius: s.radius | 0 })),
  };
}
