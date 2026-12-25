/**
 * Fresh-dirt tint (FL-026): cells whose height just changed glow dark "fresh earth" and fade
 * back to their normal colour. Pure, three-free: keeps a per-cell R8 intensity field the
 * terrain material samples (one 1-byte texel per cell, ADR-0007), and only touches cells
 * that are still fading, so the per-frame cost is proportional to recent edits.
 */

/** Seconds a freshly edited cell takes to fade back to its settled colour. */
export const FRESH_DIRT_FADE_MS = 6000;

/** Intensity 1 → 0 over `fadeMs`, ease-out (quick initial settle, long tail). */
export function freshness(ageMs: number, fadeMs = FRESH_DIRT_FADE_MS): number {
  if (ageMs <= 0) return 1;
  if (ageMs >= fadeMs) return 0;
  const t = 1 - ageMs / fadeMs;
  return t * t;
}

export class FreshDirtField {
  /** Row-major per-cell intensity, 0..255 (upload as an R8 texture). */
  readonly data: Uint8Array;
  private readonly editedAt: Float64Array;
  private readonly activeFlag: Uint8Array;
  private active: number[] = [];
  private marked = false;

  readonly width: number;
  readonly height: number;
  readonly fadeMs: number;

  constructor(width: number, height: number, fadeMs = FRESH_DIRT_FADE_MS) {
    this.width = width;
    this.height = height;
    this.fadeMs = fadeMs;
    this.data = new Uint8Array(width * height);
    this.editedAt = new Float64Array(width * height);
    this.activeFlag = new Uint8Array(width * height);
  }

  /** Number of cells still fading. */
  get activeCount(): number {
    return this.active.length;
  }

  /** Mark cells as edited at `nowMs` (restarts the fade for cells already fading). */
  mark(cells: Iterable<number>, nowMs: number): void {
    for (const c of cells) {
      if (c < 0 || c >= this.data.length) continue;
      this.editedAt[c] = nowMs;
      this.data[c] = 255;
      this.marked = true;
      if (!this.activeFlag[c]) {
        this.activeFlag[c] = 1;
        this.active.push(c);
      }
    }
  }

  /** Ends every fade at once. */
  clear(): void {
    for (const c of this.active) {
      this.data[c] = 0;
      this.activeFlag[c] = 0;
    }
    this.marked ||= this.active.length > 0;
    this.active = [];
  }

  /** Advance fades to `nowMs`. Returns true if any texel changed (re-upload needed). */
  update(nowMs: number): boolean {
    let changed = this.marked;
    this.marked = false;
    const keep: number[] = [];
    for (const c of this.active) {
      const v = Math.round(255 * freshness(nowMs - (this.editedAt[c] as number), this.fadeMs));
      if (v !== this.data[c]) {
        this.data[c] = v;
        changed = true;
      }
      if (v > 0) keep.push(c);
      else this.activeFlag[c] = 0;
    }
    this.active = keep;
    return changed;
  }
}
