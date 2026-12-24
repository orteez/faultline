/**
 * Render interpolation between sim ticks (FL-025, ADR-0006). Pure, three-free.
 *
 * Snapshot messages arrive every 50 ms with a few ms of jitter (worker scheduling,
 * postMessage latency). Lerping from the raw arrival time of the newest snapshot turns
 * every early/late arrival into a visible hitch at high refresh rates, and with only two
 * snapshots an early arrival also cuts the previous lerp short. So:
 *
 * - `TickClock` fits a steady schedule `arrival ≈ offset + tick * tickMs` (EWMA on the
 *   offset, re-anchored after pauses) and maps wall time to a fractional *render tick*
 *   drawn `delayMs` behind it (default 1.2 ticks: one tick of interpolation plus a 10 ms
 *   jitter margin).
 * - `SnapshotHistory` keeps copies of the last few snapshots and returns the pair that
 *   brackets the render tick. Past the newest snapshot it holds (no extrapolation: a
 *   lockstep stall looks like a pause, not rubber-banding).
 * - `EntityInterpolator` lerps entity positions between that pair by entity id.
 */
import { MAX_ENTITIES, SNAPSHOT_HEADER, SNAPSHOT_INTS, SNAPSHOT_STRIDE, SnapField, TICK_MS } from "@faultline/sim";

const Q16 = 1 / 65536;

export interface TickClockOptions {
  /** Sim tick length (ms). */
  tickMs?: number;
  /** EWMA gain applied to each arrival's schedule error (0..1). */
  smoothing?: number;
  /** Render this far behind the fitted arrival schedule (ms). ≥ 1 tick to have a pair to lerp. */
  delayMs?: number;
  /** Re-anchor the schedule when an arrival is this far off (pause, hitch, catch-up) (ms). */
  resetMs?: number;
}

export class TickClock {
  readonly tickMs: number;
  readonly smoothing: number;
  readonly delayMs: number;
  readonly resetMs: number;
  /** Fitted `arrival - tick * tickMs` (ms); NaN until the first snapshot. */
  private offset = Number.NaN;
  private lastTick = -1;

  constructor(opts: TickClockOptions = {}) {
    this.tickMs = opts.tickMs ?? TICK_MS;
    this.smoothing = opts.smoothing ?? 0.1;
    this.delayMs = opts.delayMs ?? this.tickMs * 1.2;
    this.resetMs = opts.resetMs ?? this.tickMs * 2;
  }

  /** Forget the fitted schedule: the next snapshot anchors it anew. */
  reset(): void {
    this.offset = Number.NaN;
    this.lastTick = -1;
  }

  /** The newest tick seen by `onSnapshot`. */
  get tick(): number {
    return this.lastTick;
  }

  /** Feed a snapshot arrival. Repeated calls for the same tick are ignored. */
  onSnapshot(tick: number, arrivalMs: number): void {
    if (tick === this.lastTick) return;
    const sample = arrivalMs - tick * this.tickMs;
    if (Number.isNaN(this.offset) || tick < this.lastTick || Math.abs(sample - this.offset) > this.resetMs) {
      this.offset = sample;
    } else {
      this.offset += (sample - this.offset) * this.smoothing;
    }
    this.lastTick = tick;
  }

  /** Fractional sim tick to display at `nowMs`. */
  renderTick(nowMs: number): number {
    if (Number.isNaN(this.offset)) return this.lastTick;
    return (nowMs - this.offset - this.delayMs) / this.tickMs;
  }

  /** Lerp factor in [0, 1] between snapshots at `prevTick` and `curTick`. */
  alpha(nowMs: number, prevTick: number, curTick: number): number {
    const span = curTick - prevTick;
    if (span <= 0) return 1;
    const a = (this.renderTick(nowMs) - prevTick) / span;
    return Math.min(1, Math.max(0, a));
  }
}

export interface SnapshotPair {
  from: Int32Array;
  to: Int32Array;
  /** Lerp factor in [0, 1] from `from` to `to`. */
  alpha: number;
}

/** Ring of the last `capacity` snapshots (copied), ordered by tick. */
export class SnapshotHistory {
  private readonly slots: Int32Array[];
  private readonly ticks: number[];
  /** Valid slot indices, oldest → newest. */
  private order: number[] = [];
  private readonly pair: SnapshotPair;

  constructor(capacity = 4, snapshotInts = SNAPSHOT_INTS) {
    if (capacity < 2) throw new Error("SnapshotHistory needs capacity >= 2");
    this.slots = Array.from({ length: capacity }, () => new Int32Array(snapshotInts));
    this.ticks = new Array<number>(capacity).fill(-1);
    const empty = this.slots[0] as Int32Array;
    this.pair = { from: empty, to: empty, alpha: 1 };
  }

  /** Forget every snapshot, so that nothing is interpolated from before a jump. */
  reset(): void {
    this.order = [];
  }

  get size(): number {
    return this.order.length;
  }

  /** Newest tick held, or -1. */
  get newestTick(): number {
    const n = this.order[this.order.length - 1];
    return n === undefined ? -1 : (this.ticks[n] as number);
  }

  /**
   * Copy `snapshot` in if its tick is new. A tick older than the newest (sim restart)
   * clears the history. Returns true if the snapshot was added.
   */
  push(snapshot: Int32Array): boolean {
    const tick = snapshot[0] as number;
    const newest = this.newestTick;
    if (tick === newest) return false;
    if (tick < newest) this.order = [];
    let slot: number;
    if (this.order.length < this.slots.length) {
      slot = this.firstFreeSlot();
    } else {
      slot = this.order.shift() as number;
    }
    const words = SNAPSHOT_HEADER + (snapshot[1] as number) * SNAPSHOT_STRIDE;
    (this.slots[slot] as Int32Array).set(snapshot.subarray(0, words));
    this.ticks[slot] = tick;
    this.order.push(slot);
    return true;
  }

  private firstFreeSlot(): number {
    for (let s = 0; s < this.slots.length; s++) if (!this.order.includes(s)) return s;
    return 0;
  }

  /** The pair bracketing `renderTick` (reused object: read it before the next call). */
  sample(renderTick: number): SnapshotPair {
    const p = this.pair;
    const o = this.order;
    if (o.length === 0) {
      p.from = p.to = this.slots[0] as Int32Array;
      p.alpha = 1;
      return p;
    }
    const oldest = o[0] as number;
    const newest = o[o.length - 1] as number;
    if (renderTick >= (this.ticks[newest] as number) || o.length === 1) {
      p.from = p.to = this.slots[newest] as Int32Array;
      p.alpha = 1;
      return p;
    }
    if (renderTick <= (this.ticks[oldest] as number)) {
      p.from = p.to = this.slots[oldest] as Int32Array;
      p.alpha = 0;
      return p;
    }
    for (let i = o.length - 2; i >= 0; i--) {
      const a = o[i] as number;
      const ta = this.ticks[a] as number;
      if (ta <= renderTick) {
        const b = o[i + 1] as number;
        const tb = this.ticks[b] as number;
        p.from = this.slots[a] as Int32Array;
        p.to = this.slots[b] as Int32Array;
        p.alpha = (renderTick - ta) / (tb - ta);
        return p;
      }
    }
    p.from = p.to = this.slots[oldest] as Int32Array;
    p.alpha = 0;
    return p;
  }
}

/**
 * Interpolated entity positions for the current snapshot, in snapshot record order
 * (ascending id). Positions are world metres (Q16.16 → float).
 */
export class EntityInterpolator {
  /** Number of records in `cur` after the last update. */
  count = 0;
  readonly x: Float32Array;
  readonly z: Float32Array;
  private readonly prevIndex: Int32Array;

  constructor(capacity = MAX_ENTITIES) {
    this.x = new Float32Array(capacity);
    this.z = new Float32Array(capacity);
    this.prevIndex = new Int32Array(capacity).fill(-1);
  }

  update(prev: Int32Array, cur: Int32Array, alpha: number): void {
    const prevCount = prev[1] as number;
    const curCount = Math.min(cur[1] as number, this.x.length);
    const pi = this.prevIndex;
    for (let i = 0; i < prevCount; i++) {
      const id = prev[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Id] as number;
      if (id >= 0 && id < pi.length) pi[id] = i;
    }
    for (let i = 0; i < curCount; i++) {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      const id = cur[o + SnapField.Id] as number;
      let x = (cur[o + SnapField.X] as number) * Q16;
      let z = (cur[o + SnapField.Y] as number) * Q16;
      const j = id >= 0 && id < pi.length ? (pi[id] as number) : -1;
      if (j >= 0) {
        const po = SNAPSHOT_HEADER + j * SNAPSHOT_STRIDE;
        // A recycled id with a different type is a new entity: spawn without lerp.
        if (prev[po + SnapField.Type] === cur[o + SnapField.Type]) {
          const px = (prev[po + SnapField.X] as number) * Q16;
          const pz = (prev[po + SnapField.Y] as number) * Q16;
          x = px + (x - px) * alpha;
          z = pz + (z - pz) * alpha;
        }
      }
      this.x[i] = x;
      this.z[i] = z;
    }
    // Clear only the entries we set (cheaper than a 4096-entry fill every frame).
    for (let i = 0; i < prevCount; i++) {
      const id = prev[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Id] as number;
      if (id >= 0 && id < pi.length) pi[id] = -1;
    }
    this.count = curCount;
  }
}
