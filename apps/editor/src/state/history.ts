/**
 * Undo/redo as changed-cell diffs (pure; unit-tested).
 *
 * A stroke (mouse down → up, possibly mirrored to several images) is recorded by a StrokeRecorder:
 * before a brush touches an area the recorder snapshots the cells it has not seen yet, and when the
 * stroke ends only cells whose (height, terrain, flags) actually changed become the CellDiff. So a whole
 * stroke is one undo step and costs 12 bytes per changed cell (u32 index + packed before + packed after).
 *
 * The History keeps entries until `budgetBytes` is exceeded, then drops the oldest ("unlimited within a
 * memory budget").
 */
import type { MapMeta, MapObject } from "@faultline/map";

export interface Grids {
  width: number;
  height: number;
  heights: Uint8Array;
  terrain: Uint8Array;
  flags: Uint8Array;
}

/** Packed per-cell value: h | t << 8 | f << 16. */
export interface CellDiff {
  idx: Uint32Array;
  before: Uint32Array;
  after: Uint32Array;
}

export interface HistoryEntry {
  label: string;
  cells?: CellDiff;
  objects?: { before: MapObject[]; after: MapObject[] };
  meta?: { before: MapMeta; after: MapMeta };
}

export function packCell(g: Grids, i: number): number {
  return g.heights[i] | (g.terrain[i] << 8) | (g.flags[i] << 16);
}

export function writeCell(g: Grids, i: number, v: number): void {
  g.heights[i] = v & 0xff;
  g.terrain[i] = (v >>> 8) & 0xff;
  g.flags[i] = (v >>> 16) & 0xff;
}

/** Applies a diff in the given direction; returns the touched indices (for dirty-chunk tracking). */
export function applyCellDiff(g: Grids, d: CellDiff, dir: "undo" | "redo"): Uint32Array {
  const src = dir === "undo" ? d.before : d.after;
  for (let i = 0; i < d.idx.length; i++) writeCell(g, d.idx[i], src[i]);
  return d.idx;
}

export function entryBytes(e: HistoryEntry): number {
  let b = 64 + e.label.length * 2;
  if (e.cells) b += e.cells.idx.byteLength + e.cells.before.byteLength + e.cells.after.byteLength;
  if (e.objects) b += (e.objects.before.length + e.objects.after.length) * 160;
  if (e.meta) b += 1024;
  return b;
}

export class StrokeRecorder {
  private readonly orig = new Map<number, number>();
  private readonly g: Grids;

  constructor(g: Grids) {
    this.g = g;
  }

  /** Snapshot originals of cells in an inclusive rect (clamped) — call BEFORE the brush runs. */
  touchRect(x0: number, y0: number, x1: number, y1: number): void {
    const { width, height } = this.g;
    const ax = Math.max(0, Math.min(x0, x1));
    const bx = Math.min(width - 1, Math.max(x0, x1));
    const ay = Math.max(0, Math.min(y0, y1));
    const by = Math.min(height - 1, Math.max(y0, y1));
    for (let y = ay; y <= by; y++) {
      const row = y * width;
      for (let x = ax; x <= bx; x++) {
        const i = row + x;
        if (!this.orig.has(i)) this.orig.set(i, packCell(this.g, i));
      }
    }
  }

  /** Snapshot originals of specific cells (BEFORE modification). */
  touch(indices: Iterable<number>): void {
    for (const i of indices) if (!this.orig.has(i)) this.orig.set(i, packCell(this.g, i));
  }

  /** Original packed value of a cell if recorded during this stroke. */
  original(i: number): number | undefined {
    return this.orig.get(i);
  }

  get touchedCount(): number {
    return this.orig.size;
  }

  /** Builds the diff of cells that really changed (sorted by index), or null if nothing changed. */
  finish(): CellDiff | null {
    const idx: number[] = [];
    for (const [i, v] of this.orig) if (packCell(this.g, i) !== v) idx.push(i);
    if (idx.length === 0) return null;
    idx.sort((a, b) => a - b);
    const d: CellDiff = {
      idx: Uint32Array.from(idx),
      before: new Uint32Array(idx.length),
      after: new Uint32Array(idx.length),
    };
    for (let k = 0; k < idx.length; k++) {
      d.before[k] = this.orig.get(idx[k]) as number;
      d.after[k] = packCell(this.g, idx[k]);
    }
    return d;
  }

  /** Reverts every touched cell to its original (used to cancel a stroke with Esc). */
  revert(): number[] {
    const out: number[] = [];
    for (const [i, v] of this.orig) {
      if (packCell(this.g, i) !== v) {
        writeCell(this.g, i, v);
        out.push(i);
      }
    }
    return out;
  }
}

export class History {
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private used = 0;
  /** Bumps on every push/undo/redo — the document compares it to know whether it is "dirty". */
  revision = 0;

  readonly budgetBytes: number;

  constructor(budgetBytes = 96 * 1024 * 1024) {
    this.budgetBytes = budgetBytes;
  }

  push(e: HistoryEntry): void {
    if (!e.cells && !e.objects && !e.meta) return;
    this.undoStack.push(e);
    this.used += entryBytes(e);
    for (const r of this.redoStack) this.used -= entryBytes(r);
    this.redoStack = [];
    // Drop oldest while over budget (keep at least the newest entry).
    while (this.used > this.budgetBytes && this.undoStack.length > 1) {
      const old = this.undoStack.shift() as HistoryEntry;
      this.used -= entryBytes(old);
    }
    this.revision++;
  }

  undo(): HistoryEntry | undefined {
    const e = this.undoStack.pop();
    if (e) {
      this.redoStack.push(e);
      this.revision++;
    }
    return e;
  }

  redo(): HistoryEntry | undefined {
    const e = this.redoStack.pop();
    if (e) {
      this.undoStack.push(e);
      this.revision++;
    }
    return e;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }
  get undoLabel(): string | undefined {
    return this.undoStack[this.undoStack.length - 1]?.label;
  }
  get redoLabel(): string | undefined {
    return this.redoStack[this.redoStack.length - 1]?.label;
  }
  get depth(): number {
    return this.undoStack.length;
  }
  get usedBytes(): number {
    return this.used;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.used = 0;
    this.revision++;
  }
}
