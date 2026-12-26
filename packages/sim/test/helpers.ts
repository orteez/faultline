import { fromInt } from "@faultline/fixed";
import { DisasterMode } from "../src/constants.ts";
import { DisasterPhase } from "../src/disasters.ts";
import { EntityType } from "../src/entities.ts";
import { edgePassable } from "../src/heightfield.ts";
import { Sim } from "../src/sim.ts";
import { World } from "../src/world.ts";

/** Flat test world with one hub per listed position (owner = index). */
export function flatWorld(width: number, height: number, hubs: [number, number][], h = 3): World {
  const w = new World({ width, height, players: Math.max(1, hubs.length) });
  w.heights.fill(h);
  w.baseHeights.fill(h);
  hubs.forEach(([x, y], p) => {
    w.entities.create(EntityType.Hub, p, fromInt(x * 2 + 1), fromInt(y * 2 + 1), 1000);
  });
  w.regions.rebuildAll();
  w.takeDirtyChunks();
  return w;
}

/** Brute-force cell-level BFS, the reference for the region graph. */
export function bfsConnected(w: World, a: number, b: number): boolean {
  const seen = new Uint8Array(w.cellCount);
  const q = [a];
  seen[a] = 1;
  while (q.length) {
    const c = q.shift() as number;
    if (c === b) return true;
    const y = (c / w.width) | 0;
    const x = c - y * w.width;
    const nbs: number[] = [];
    if (x > 0) nbs.push(c - 1);
    if (x < w.width - 1) nbs.push(c + 1);
    if (y > 0) nbs.push(c - w.width);
    if (y < w.height - 1) nbs.push(c + w.width);
    for (const n of nbs) {
      if (seen[n] || !edgePassable(w.heights, w.terrain, w.flags, c, n)) continue;
      seen[n] = 1;
      q.push(n);
    }
  }
  return false;
}

/** A match on a flat authored map at height `h`, hubs at the west and east, with every other entity removed. */
export function flatMatch(leaders: [string, string] = ["rook", "mara"], seed = 1, size = 64, h = 3): Sim {
  const n = size * size;
  const sim = new Sim({
    seed,
    players: leaders.map((leader) => ({ leader })),
    map: {
      width: size,
      height: size,
      heights: new Uint8Array(n).fill(h),
      terrain: new Uint8Array(n),
      flags: new Uint8Array(n),
      starts: [
        { x: 8, y: size >> 1 },
        { x: size - 8, y: size >> 1 },
      ],
    },
  });
  const e = sim.world.entities;
  for (let id = 0; id < e.highWater; id++) if (e.alive[id] && e.isUnit(id)) e.destroy(id);
  return sim;
}

/** Puts a unit of `unitId` for player `p` at the centre of cell (x, y). */
export function put(sim: Sim, unitId: string, p: number, x: number, y: number): number {
  const u = sim.content.unitIndex.get(unitId) as number;
  return sim.spawnUnit(u, p, fromInt(x * 2 + 1), fromInt(y * 2 + 1));
}

/** Casts player `p`'s power in `slot`, with the points and energy it needs handed over first. */
export function cast(sim: Sim, p: number, slot: number, cx: number, cy: number, cx2 = cx, cy2 = cy): void {
  sim.players.lp[p] = 99;
  sim.players.ce[p] = 100 * 65536;
  sim.players.cooldownUntil[p * 4 + slot] = 0;
  if (!sim.castPower(p, slot, cx, cy, cx2, cy2)) throw new Error("power refused");
}

/** Brings on a disaster along the given line, through the sim's own warning → strike path, on the next step. */
export function strikeNow(sim: Sim, id: string, cx: number, cy: number, cx2 = cx, cy2 = cy): void {
  const ds = sim.disasters;
  ds.mode = DisasterMode.Light;
  ds.phase = DisasterPhase.Warning;
  ds.activeIndex = sim.content.disasterIndex.get(id) as number;
  ds.phaseUntil = sim.tick;
  ds.cx = cx;
  ds.cy = cy;
  ds.cx2 = cx2;
  ds.cy2 = cy2;
}
