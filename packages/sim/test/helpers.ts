import { fromInt } from "@faultline/fixed";
import { EntityType } from "../src/entities.ts";
import { edgePassable } from "../src/heightfield.ts";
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
