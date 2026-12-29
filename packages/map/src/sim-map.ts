/**
 * FaultlineMap → the sim's structural `SimMap` (packages/sim/src/mapload.ts).
 * Lives here, not in the sim, because the sim must not depend on @faultline/map.
 * Used by the game client (playtest handoff) and by @faultline/arena.
 */
import { isSelfSymmetric, symmetryOrder, transformPos } from "./symmetry.ts";
import type { CellPos, FaultlineMap } from "./types.ts";

export interface SimMapShape {
  width: number;
  height: number;
  heights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
  starts: { x: number; y: number; team: number }[];
  pads: { x: number; y: number }[];
  nodes: { x: number; y: number; supply: number }[];
  controlPoints: { x: number; y: number; radius: number }[];
}

/**
 * Where an object that is its own mirror image really belongs: midway between it and its images.
 * A map of even width has no middle cell, so the stored cell is half a cell nearer one side.
 */
function centred(m: FaultlineMap, p: CellPos): CellPos {
  const s = m.meta.symmetry;
  if (!isSelfSymmetric(m, s, p)) return { x: p.x, y: p.y };
  const k = symmetryOrder(s);
  let x = 0;
  let y = 0;
  for (let j = 0; j < k; j++) {
    const t = transformPos(m, s, p, j);
    x += t.x;
    y += t.y;
  }
  return { x: x / k, y: y / k };
}

export function toSimMap(m: FaultlineMap): SimMapShape {
  const starts: { slot: number; team: number; x: number; y: number }[] = [];
  const pads: SimMapShape["pads"] = [];
  const nodes: SimMapShape["nodes"] = [];
  const controlPoints: SimMapShape["controlPoints"] = [];
  for (const o of m.objects) {
    if (o.kind === "startHub") starts.push({ slot: o.slot, team: o.team, x: o.pos.x, y: o.pos.y });
    else if (o.kind === "expansionPad") pads.push({ x: o.pos.x, y: o.pos.y });
    else if (o.kind === "resourceNode") nodes.push({ x: o.pos.x, y: o.pos.y, supply: o.supply | 0 });
    else if (o.kind === "controlPoint") controlPoints.push({ ...centred(m, o.pos), radius: o.radius | 0 });
  }
  starts.sort((a, b) => a.slot - b.slot);
  return {
    width: m.width,
    height: m.height,
    heights: m.heights,
    terrain: m.terrain,
    flags: m.flags,
    starts: starts.map(({ x, y, team }) => ({ x, y, team })),
    pads,
    nodes,
    controlPoints,
  };
}
