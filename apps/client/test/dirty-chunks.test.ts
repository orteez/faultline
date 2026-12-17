import { describe, expect, it } from "vitest";
import { DirtyChunks } from "../src/render/dirty-chunks.ts";

const W = 64;
const H = 64;
const CH = 16;
const grid = { width: W, height: H, chunk: CH, chunksX: 4, chunksY: 4 };

function setup() {
  const heights = new Uint8Array(W * H).fill(3);
  const terrain = new Uint8Array(W * H);
  return { heights, terrain, dirty: new DirtyChunks(grid, heights, terrain) };
}

describe("DirtyChunks", () => {
  it("an interior edit dirties only its own chunk and reports the changed cells", () => {
    const { heights, terrain, dirty } = setup();
    // 3×3 crater in the middle of chunk 5 (cx 1, cy 1)
    for (let y = 23; y <= 25; y++) for (let x = 23; x <= 25; x++) heights[y * W + x] = 2;
    const changed = dirty.ingest([5], heights, terrain);
    expect(changed).toHaveLength(9);
    expect(dirty.take(10)).toEqual([5]);
    expect(dirty.pending).toBe(0);
  });

  it("an edit on a chunk border also dirties the neighbour across that border only", () => {
    const { heights, terrain, dirty } = setup();
    heights[20 * W + 16] = 5; // x = 16 is the left column of chunk 5 → neighbour chunk 4
    dirty.ingest([5], heights, terrain);
    expect(dirty.take(10).sort((a, b) => a - b)).toEqual([4, 5]);
  });

  it("a corner edit dirties the two edge neighbours (walls are 4-connected, not diagonal)", () => {
    const { heights, terrain, dirty } = setup();
    heights[16 * W + 16] = 1; // top-left corner of chunk 5
    dirty.ingest([5], heights, terrain);
    expect(dirty.take(10).sort((a, b) => a - b)).toEqual([1, 4, 5]);
  });

  it("reported chunks with no actual change are not rebuilt", () => {
    const { heights, terrain, dirty } = setup();
    expect(dirty.ingest([0, 1, 2], heights, terrain)).toEqual([]);
    expect(dirty.pending).toBe(0);
  });

  it("a terrain-type change on a border recolours only its own chunk", () => {
    const { heights, terrain, dirty } = setup();
    terrain[20 * W + 16] = 3;
    dirty.ingest([5], heights, terrain);
    expect(dirty.take(10)).toEqual([5]);
  });

  it("queues each chunk once until taken, and diffs against what was meshed", () => {
    const { heights, terrain, dirty } = setup();
    heights[0] = 4;
    dirty.ingest([0], heights, terrain);
    dirty.ingest([0], heights, terrain); // same state again: nothing new
    heights[1] = 4;
    dirty.ingest([0], heights, terrain);
    expect(dirty.pending).toBe(1);
    expect(dirty.next()).toBe(0);
    expect(dirty.next()).toBe(-1);
  });

  it("map-edge chunks do not queue out-of-range neighbours", () => {
    const { heights, terrain, dirty } = setup();
    heights[0] = 0; // top-left cell of the map
    dirty.ingest([0], heights, terrain);
    expect(dirty.take(10)).toEqual([0]);
  });
});
