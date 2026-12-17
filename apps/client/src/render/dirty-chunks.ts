/**
 * Dirty-chunk bookkeeping for terrain remeshing (FL-026). Pure, three-free.
 *
 * The sim worker reports which chunks it touched; we keep a mirror of the heights we last
 * meshed, diff each reported chunk against it, and queue only chunks whose geometry can
 * actually change:
 *  - the reported chunk, if any of its cells changed height or terrain type;
 *  - a 4-neighbour chunk only if a changed cell lies on the shared border (cliff walls are
 *    emitted by the higher cell, so a border edit can add/remove walls across the seam).
 *
 * The diff also yields the exact changed cells, which feed the fresh-dirt tint.
 */
export interface DirtyChunkGrid {
  width: number;
  height: number;
  chunk: number;
  chunksX: number;
  chunksY: number;
}

export class DirtyChunks {
  private readonly meshedHeights: Uint8Array;
  private readonly meshedTerrain: Uint8Array;
  /** FIFO of queued chunk ids plus a membership bitmap (no Set iteration order reliance). */
  private queue: number[] = [];
  private readonly queued: Uint8Array;

  readonly grid: DirtyChunkGrid;

  constructor(grid: DirtyChunkGrid, heights: Uint8Array, terrain: Uint8Array) {
    this.grid = grid;
    this.meshedHeights = heights.slice();
    this.meshedTerrain = terrain.slice();
    this.queued = new Uint8Array(grid.chunksX * grid.chunksY);
  }

  get pending(): number {
    return this.queue.length;
  }

  isQueued(chunk: number): boolean {
    return this.queued[chunk] === 1;
  }

  /** Queue a chunk explicitly (e.g. after a palette change). */
  mark(chunk: number): void {
    if (chunk < 0 || chunk >= this.queued.length || this.queued[chunk]) return;
    this.queued[chunk] = 1;
    this.queue.push(chunk);
  }

  /**
   * Diff `chunks` (as reported by the worker) against the meshed mirror, update the mirror,
   * queue dirty chunks, and return the changed cell indices (ascending within each chunk).
   */
  ingest(chunks: Iterable<number>, heights: Uint8Array, terrain: Uint8Array): number[] {
    const { width, height, chunk, chunksX, chunksY } = this.grid;
    const changed: number[] = [];
    for (const ch of chunks) {
      if (ch < 0 || ch >= chunksX * chunksY) continue;
      const cx = ch % chunksX;
      const cy = (ch / chunksX) | 0;
      const x0 = cx * chunk;
      const y0 = cy * chunk;
      const x1 = Math.min(width, x0 + chunk);
      const y1 = Math.min(height, y0 + chunk);
      let any = false;
      let left = false;
      let right = false;
      let top = false;
      let bottom = false;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const c = y * width + x;
          const h = heights[c] as number;
          const t = terrain[c] as number;
          const heightChanged = h !== this.meshedHeights[c];
          if (!heightChanged && t === this.meshedTerrain[c]) continue;
          this.meshedHeights[c] = h;
          this.meshedTerrain[c] = t;
          changed.push(c);
          any = true;
          if (!heightChanged) continue; // a type change only recolours this cell's top
          if (x === x0) left = true;
          if (x === x1 - 1) right = true;
          if (y === y0) top = true;
          if (y === y1 - 1) bottom = true;
        }
      }
      if (!any) continue;
      this.mark(ch);
      if (left && cx > 0) this.mark(ch - 1);
      if (right && cx < chunksX - 1) this.mark(ch + 1);
      if (top && cy > 0) this.mark(ch - chunksX);
      if (bottom && cy < chunksY - 1) this.mark(ch + chunksX);
    }
    return changed;
  }

  /** Dequeue up to `max` chunks (oldest first). */
  take(max: number): number[] {
    const n = Math.min(max, this.queue.length);
    const out = this.queue.slice(0, n);
    this.queue = this.queue.slice(n);
    for (const ch of out) this.queued[ch] = 0;
    return out;
  }

  /** Dequeue one chunk, or -1. */
  next(): number {
    const ch = this.queue.shift();
    if (ch === undefined) return -1;
    this.queued[ch] = 0;
    return ch;
  }
}
