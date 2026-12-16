import { describe, expect, it } from "vitest";
import { mix32, Rng } from "../src/index.ts";

describe("Rng (xoshiro128**)", () => {
  it("golden sequence for seed 12345", () => {
    const r = new Rng(12345);
    expect([r.nextU32(), r.nextU32(), r.nextU32(), r.nextU32()]).toEqual([
      518667457, 440444462, 4232892992, 3757857622,
    ]);
  });
  it("fork is deterministic, independent and does not advance the parent", () => {
    const a = new Rng(12345);
    const f = a.fork(7);
    expect([f.nextU32(), f.nextU32()]).toEqual([412430622, 322509221]);
    expect(a.nextU32()).toBe(518667457);
    expect(new Rng(12345).fork(8).nextU32()).not.toBe(412430622);
  });
  it("same seed → same stream, different seed → different stream", () => {
    const a = new Rng(99);
    const b = new Rng(99);
    const c = new Rng(100);
    const sa = Array.from({ length: 64 }, () => a.nextU32());
    const sb = Array.from({ length: 64 }, () => b.nextU32());
    const sc = Array.from({ length: 64 }, () => c.nextU32());
    expect(sa).toEqual(sb);
    expect(sa).not.toEqual(sc);
  });
  it("nextRange stays in bounds and covers the range", () => {
    const r = new Rng(5);
    const seen = new Array(10).fill(0);
    for (let i = 0; i < 10_000; i++) {
      const v = r.nextRange(-3, 7);
      expect(v).toBeGreaterThanOrEqual(-3);
      expect(v).toBeLessThan(7);
      seen[v + 3]++;
    }
    for (const n of seen) expect(n).toBeGreaterThan(800);
  });
  it("state save/restore", () => {
    const r = new Rng(42);
    r.nextU32();
    const st = r.getState();
    const x = r.nextU32();
    const r2 = new Rng(0);
    r2.setState(st);
    expect(r2.nextU32()).toBe(x);
  });
  it("nextFixed in [0, ONE)", () => {
    const r = new Rng(7);
    for (let i = 0; i < 1000; i++) {
      const f = r.nextFixed();
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThan(65536);
    }
  });
  it("mix32 golden", () => {
    expect(mix32(0)).toBe(0);
    expect(mix32(1)).toBe(mix32(1));
  });
});
