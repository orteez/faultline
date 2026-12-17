/**
 * Instance bucketing for unit rendering (FL-027, ADR-0007). Pure, three-free.
 *
 * Groups the current snapshot's records by entity type, one bucket per rendered type, so
 * each bucket becomes exactly one instanced draw. Records keep snapshot order (ascending id)
 * inside a bucket, so instance slots are stable frame to frame while the set is unchanged.
 */
import { SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField } from "@faultline/sim";

export class InstanceBuckets {
  /** Entity type per bucket. */
  readonly types: readonly number[];
  /** Records in each bucket after the last `fill`. */
  readonly counts: Int32Array;
  /** Snapshot record indices per bucket (first `counts[b]` entries valid). */
  readonly records: Int32Array[];
  /** Records dropped because their bucket was full (last `fill`). */
  overflow = 0;
  /** Records whose type has no bucket (last `fill`). */
  unrendered = 0;
  private readonly bucketByType: Int8Array;

  constructor(types: readonly number[], capacities: readonly number[]) {
    if (types.length !== capacities.length) throw new Error("types/capacities length mismatch");
    this.types = types;
    this.counts = new Int32Array(types.length);
    this.records = capacities.map((c) => new Int32Array(c));
    this.bucketByType = new Int8Array(256).fill(-1);
    types.forEach((t, b) => {
      this.bucketByType[t & 255] = b;
    });
  }

  bucketOf(type: number): number {
    return type >= 0 && type < 256 ? (this.bucketByType[type] as number) : -1;
  }

  /** Number of buckets with at least one record = instanced draw calls this frame. */
  get drawCount(): number {
    let n = 0;
    for (let b = 0; b < this.counts.length; b++) if ((this.counts[b] as number) > 0) n++;
    return n;
  }

  fill(snapshot: Int32Array): void {
    this.counts.fill(0);
    this.overflow = 0;
    this.unrendered = 0;
    const n = snapshot[1] as number;
    for (let i = 0; i < n; i++) {
      const b = this.bucketOf(snapshot[SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE + SnapField.Type] as number);
      if (b < 0) {
        this.unrendered++;
        continue;
      }
      const list = this.records[b] as Int32Array;
      const k = this.counts[b] as number;
      if (k >= list.length) {
        this.overflow++;
        continue;
      }
      list[k] = i;
      this.counts[b] = k + 1;
    }
  }
}
