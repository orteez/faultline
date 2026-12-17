/**
 * FaultlineMap → the sim's structural `SimMap` (packages/sim/src/mapload.ts).
 * Lives here, not in the sim, because the sim must not depend on @faultline/map.
 * Used by the game client (playtest handoff) and by @faultline/arena.
 */
import type { FaultlineMap } from "./types.ts";

export interface SimMapShape {
  width: number;
  height: number;
  heights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
  starts: { x: number; y: number }[];
  pads: { x: number; y: number }[];
  nodes: { x: number; y: number; supply: number }[];
  controlPoints: { x: number; y: number; radius: number }[];
}

export function toSimMap(m: FaultlineMap): SimMapShape {
  const starts: { slot: number; x: number; y: number }[] = [];
  const pads: SimMapShape["pads"] = [];
  const nodes: SimMapShape["nodes"] = [];
  const controlPoints: SimMapShape["controlPoints"] = [];
  for (const o of m.objects) {
    if (o.kind === "startHub") starts.push({ slot: o.slot, x: o.pos.x, y: o.pos.y });
    else if (o.kind === "expansionPad") pads.push({ x: o.pos.x, y: o.pos.y });
    else if (o.kind === "resourceNode") nodes.push({ x: o.pos.x, y: o.pos.y, supply: o.supply | 0 });
    else if (o.kind === "controlPoint") controlPoints.push({ x: o.pos.x, y: o.pos.y, radius: o.radius | 0 });
  }
  starts.sort((a, b) => a.slot - b.slot);
  return {
    width: m.width,
    height: m.height,
    heights: m.heights,
    terrain: m.terrain,
    flags: m.flags,
    starts: starts.map(({ x, y }) => ({ x, y })),
    pads,
    nodes,
    controlPoints,
  };
}
