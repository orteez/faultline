import { EntityType } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { InstanceBuckets } from "../src/render/instance-buckets.ts";
import { makeSnapshot, type SnapEntity } from "./helpers.ts";

describe("InstanceBuckets", () => {
  const types = [EntityType.Hub, EntityType.Building, EntityType.Unit, EntityType.Dozer];

  it("300 units of mixed types need at most one draw per type (≤ 5 draws)", () => {
    const ents: SnapEntity[] = [];
    for (let i = 0; i < 300; i++) {
      const type = i < 2 ? EntityType.Hub : i < 20 ? EntityType.Building : i < 40 ? EntityType.Dozer : EntityType.Unit;
      ents.push({ id: i, type, owner: i % 2, x: i, z: 0 });
    }
    const b = new InstanceBuckets(types, [64, 1024, 4096, 1024]);
    b.fill(makeSnapshot(1, ents));
    expect(Array.from(b.counts)).toEqual([2, 18, 260, 20]);
    expect(b.drawCount).toBe(4);
    expect(b.drawCount).toBeLessThanOrEqual(5);
  });

  it("keeps snapshot order inside a bucket and skips unrendered types", () => {
    const b = new InstanceBuckets([EntityType.Unit], [8]);
    b.fill(
      makeSnapshot(1, [
        { id: 1, type: EntityType.Unit, x: 0, z: 0 },
        { id: 2, type: EntityType.None, x: 0, z: 0 },
        { id: 3, type: EntityType.Unit, x: 0, z: 0 },
      ]),
    );
    expect(Array.from(b.records[0]?.subarray(0, b.counts[0]) ?? [])).toEqual([0, 2]);
    expect(b.unrendered).toBe(1);
    expect(b.drawCount).toBe(1);
  });

  it("drops (and counts) records beyond a bucket's capacity", () => {
    const b = new InstanceBuckets([EntityType.Unit], [2]);
    b.fill(
      makeSnapshot(
        1,
        [0, 1, 2, 3].map((id) => ({ id, type: EntityType.Unit, x: 0, z: 0 })),
      ),
    );
    expect(b.counts[0]).toBe(2);
    expect(b.overflow).toBe(2);
  });

  it("an empty snapshot issues no draws", () => {
    const b = new InstanceBuckets(types, [1, 1, 1, 1]);
    b.fill(makeSnapshot(1, []));
    expect(b.drawCount).toBe(0);
  });
});
