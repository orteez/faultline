import { describe, expect, it } from "vitest";
import { FRESH_DIRT_FADE_MS, FreshDirtField, freshness } from "../src/render/fresh-dirt.ts";

describe("freshness", () => {
  it("fades monotonically from 1 to 0 over the fade time", () => {
    expect(freshness(0)).toBe(1);
    expect(freshness(-5)).toBe(1);
    expect(freshness(FRESH_DIRT_FADE_MS)).toBe(0);
    let last = 1;
    for (let t = 0; t <= FRESH_DIRT_FADE_MS; t += 100) {
      const f = freshness(t);
      expect(f).toBeLessThanOrEqual(last);
      last = f;
    }
    expect(freshness(FRESH_DIRT_FADE_MS / 2)).toBeCloseTo(0.25);
  });
});

describe("FreshDirtField", () => {
  it("marks cells at full intensity, fades them and retires them", () => {
    const f = new FreshDirtField(8, 8, 1000);
    f.mark([3, 10], 0);
    expect(f.update(0)).toBe(true); // newly marked → upload
    expect(f.data[3]).toBe(255);
    expect(f.activeCount).toBe(2);
    expect(f.update(500)).toBe(true);
    expect(f.data[3]).toBe(Math.round(255 * 0.25));
    expect(f.data[4]).toBe(0);
    expect(f.update(1000)).toBe(true);
    expect(f.data[3]).toBe(0);
    expect(f.activeCount).toBe(0);
    expect(f.update(2000)).toBe(false); // nothing fading → no upload
  });

  it("re-marking restarts the fade without duplicating the cell", () => {
    const f = new FreshDirtField(4, 4, 1000);
    f.mark([5], 0);
    f.update(900);
    f.mark([5], 900);
    f.update(900);
    expect(f.data[5]).toBe(255);
    expect(f.activeCount).toBe(1);
  });

  it("ignores out-of-range cells", () => {
    const f = new FreshDirtField(2, 2);
    f.mark([-1, 4, 99], 0);
    expect(f.activeCount).toBe(0);
  });
});
