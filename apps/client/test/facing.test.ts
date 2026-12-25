import { describe, expect, it } from "vitest";
import { Facing, MOVE_THRESHOLD, turn, yawTowards } from "../src/render/facing.ts";
import { writeModelMatrix } from "../src/render/units-renderer.ts";

const NONE = Number.NaN;

describe("facing", () => {
  it("measures yaw from +Z and turns the short way", () => {
    expect(yawTowards(0, 1)).toBe(0);
    expect(yawTowards(1, 0)).toBeCloseTo(Math.PI / 2);
    expect(turn(3, -3, 0.1)).toBeCloseTo(3.1);
    expect(turn(0, 0.05, 0.1)).toBe(0.05);
  });

  it("faces movement, ignoring shuffles, and keeps the heading when still", () => {
    const f = new Facing();
    const at = (x: number, z: number) => f.update(1, 7, x, z, NONE, NONE, 0, 10);
    expect(at(0, 0)).toBe(0);
    expect(at(MOVE_THRESHOLD / 2, 0)).toBe(0);
    expect(at(1, 0)).toBeCloseTo(Math.PI / 2);
    expect(at(1, 0)).toBeCloseTo(Math.PI / 2);
    // Small steps add up.
    at(1, 0.2);
    expect(at(1, 0.4)).toBeCloseTo(0);
  });

  it("faces its target over its movement, turning at a finite rate", () => {
    const f = new Facing();
    f.update(1, 7, 0, 0, NONE, NONE, 0, 0.05);
    const first = f.update(1, 7, 0, 0, 10, 0, 0, 0.05);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(Math.PI / 2);
    expect(f.update(1, 7, 0, 0, 10, 0, 0, 1)).toBeCloseTo(Math.PI / 2);
  });

  it("starts over when the id holds something else or jumps", () => {
    const f = new Facing();
    f.update(1, 7, 0, 0, NONE, NONE, 1, 1);
    f.update(1, 7, 1, 0, NONE, NONE, 1, 1);
    expect(f.update(1, 8, 1, 0, NONE, NONE, 2, 1)).toBeCloseTo(2);
    expect(f.update(1, 8, 100, 0, NONE, NONE, -1, 1)).toBeCloseTo(-1);
  });

  it("builds an instance matrix that turns +Z to the yaw, scaled and placed", () => {
    const m = new Float32Array(32);
    writeModelMatrix(m, 1, Math.PI / 2, 2, 0.5, 3, 4, 5);
    const [a, , c] = [m[16 + 8], m[16 + 9], m[16 + 10]];
    expect(a).toBeCloseTo(2); // +Z column points along +X
    expect(c).toBeCloseTo(0);
    expect(m[16 + 5]).toBeCloseTo(1);
    expect([m[16 + 12], m[16 + 13], m[16 + 14], m[16 + 15]]).toEqual([3, 4, 5, 1]);
  });
});
