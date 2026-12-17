/**
 * Control groups 1–9 (FL-030): Ctrl+N assigns, Shift+N adds, N recalls, double-tap N centres the camera.
 * Groups persist through unit death: dead ids are filtered on recall rather than eagerly removed.
 */

export const GROUP_COUNT = 10; // index 0 unused so groups are addressed by their digit 1..9
/** Max interval between two presses of the same key to count as a double-tap (ms). */
export const DOUBLE_TAP_MS = 350;

export class ControlGroups {
  private readonly groups: number[][] = Array.from({ length: GROUP_COUNT }, () => []);

  /** Replace group `n` with `ids` (ascending, de-duplicated). */
  assign(n: number, ids: readonly number[]): void {
    if (!validGroup(n)) return;
    this.groups[n] = uniqueSorted(ids);
  }

  /** Append `ids` to group `n`. */
  add(n: number, ids: readonly number[]): void {
    if (!validGroup(n)) return;
    this.groups[n] = uniqueSorted([...this.groups[n], ...ids]);
  }

  /**
   * Members of group `n` that are still alive (`alive(id)`); the stored group is pruned of the dead
   * so ids that the sim later reuses don't silently rejoin.
   */
  recall(n: number, alive: (id: number) => boolean): number[] {
    if (!validGroup(n)) return [];
    const live = this.groups[n].filter(alive);
    this.groups[n] = live;
    return live.slice();
  }

  get(n: number): readonly number[] {
    return validGroup(n) ? this.groups[n] : [];
  }

  /** Drops `ids` from every group (e.g. when the sim reports deaths). */
  forget(isDead: (id: number) => boolean): void {
    for (let n = 1; n < GROUP_COUNT; n++) this.groups[n] = this.groups[n].filter((id) => !isDead(id));
  }
}

function validGroup(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n < GROUP_COUNT;
}

function uniqueSorted(ids: readonly number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

/**
 * Double-tap / double-click detector with an injected clock. `tap(key, now)` returns true when the
 * same key was tapped within `windowMs` (and, for clicks, within `maxDistPx` of the previous one).
 * A detected double-tap resets, so a triple-tap is double + single.
 */
export class DoubleTap {
  private lastKey: string | number | null = null;
  private lastTime = Number.NEGATIVE_INFINITY;
  private lastX = 0;
  private lastY = 0;
  readonly windowMs: number;
  readonly maxDistPx: number;
  constructor(windowMs = DOUBLE_TAP_MS, maxDistPx = 6) {
    this.windowMs = windowMs;
    this.maxDistPx = maxDistPx;
  }

  tap(key: string | number, now: number, x = 0, y = 0): boolean {
    const dbl =
      key === this.lastKey &&
      now - this.lastTime <= this.windowMs &&
      Math.abs(x - this.lastX) <= this.maxDistPx &&
      Math.abs(y - this.lastY) <= this.maxDistPx;
    if (dbl) {
      this.lastKey = null;
      this.lastTime = Number.NEGATIVE_INFINITY;
    } else {
      this.lastKey = key;
      this.lastTime = now;
      this.lastX = x;
      this.lastY = y;
    }
    return dbl;
  }

  reset(): void {
    this.lastKey = null;
    this.lastTime = Number.NEGATIVE_INFINITY;
  }
}
