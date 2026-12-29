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
  /**
   * Main base pads. `team` is the side of the map the pad belongs to; pads of one side are listed in
   * the same order as their mirror images on the other. Without it, pad `i` is player `i`'s.
   */
  starts: { x: number; y: number; team?: number }[];
  pads?: { x: number; y: number }[];
  nodes?: { x: number; y: number; supply: number }[];
  /** radius in cells; 0 = tuning default. */
  controlPoints?: { x: number; y: number; radius: number }[];
}

/**
 * The start pad of each player. A player gets the next free pad on their team's side, so the k-th
 * players of the two teams face each other from mirrored positions however slots map to teams. If any
 * player's team has no free pad (free-for-all, or a map without sides), pad `i` goes to player `i`.
 */
function assignStarts(starts: SimMap["starts"], teams: readonly number[]): SimMap["starts"] {
  const free = [...starts];
  const out: SimMap["starts"] = [];
  for (const team of teams) {
    const i = free.findIndex((s) => s.team === team);
    if (i < 0) return starts.slice(0, teams.length);
    out.push(...free.splice(i, 1));
  }
  return out;
}

/** Copies an authored map into `world` and stamps hub footprints and anchor zones. */
export function loadMapIntoWorld(world: World, map: SimMap, teams: readonly number[]): MapLayout {
  if (map.width !== world.width || map.height !== world.height) throw new RangeError("map size mismatch");
  const n = world.cellCount;
  if (map.heights.length !== n || map.terrain.length !== n || map.flags.length !== n)
    throw new RangeError("map grids must be width*height");
  if (map.starts.length < world.players)
    throw new RangeError(`map has ${map.starts.length} start pads but the match has ${world.players} players`);
  world.heights.set(map.heights);
  world.terrain.set(map.terrain);
  for (let c = 0; c < n; c++) world.flags[c] = map.flags[c] & ~CellFlag.Footprint;
  const starts = assignStarts(map.starts, teams);
  for (let p = 0; p < world.players; p++) {
    const { x, y } = starts[p];
    for (const c of cellsInSquare(world, x, y, 1)) world.flags[c] |= CellFlag.Footprint;
    world.addAnchorZone(x, y, ANCHOR_RADIUS_CELLS, p);
  }
  world.baseHeights.set(world.heights);
  world.regions.rebuildAll();
  return {
    starts: starts.map((s) => ({ x: s.x, y: s.y })),
    pads: (map.pads ?? []).map((s) => ({ x: s.x, y: s.y })),
    nodes: (map.nodes ?? []).map((s) => ({ x: s.x, y: s.y, supply: s.supply | 0 })),
    controlPoints: (map.controlPoints ?? []).map((s) => ({ x: s.x, y: s.y, radius: s.radius | 0 })),
  };
}
