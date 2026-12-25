import { EntityType, TICK_MS } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { EntityInterpolator, SnapshotHistory, TickClock } from "../src/render/interpolation.ts";
import { makeSnapshot, prng } from "./helpers.ts";

const unitAt = (tick: number, x: number) => makeSnapshot(tick, [{ id: 1, type: EntityType.Unit, x, z: 0 }]);

describe("TickClock", () => {
  it("maps wall time onto the fitted tick schedule, delayMs behind it", () => {
    const clock = new TickClock({ delayMs: TICK_MS });
    clock.onSnapshot(10, 1000);
    expect(clock.renderTick(1000)).toBeCloseTo(9);
    expect(clock.renderTick(1000 + TICK_MS / 2)).toBeCloseTo(9.5);
    expect(clock.alpha(1000 + TICK_MS / 2, 9, 10)).toBeCloseTo(0.5);
    expect(clock.alpha(1000 + TICK_MS * 5, 9, 10)).toBe(1); // late: hold, no extrapolation
    expect(clock.alpha(0, 9, 10)).toBe(0);
  });

  it("smooths jittered arrivals instead of jumping to each one", () => {
    const clock = new TickClock({ delayMs: 0, smoothing: 0.1 });
    clock.onSnapshot(0, 0);
    clock.onSnapshot(1, TICK_MS + 5); // 5 ms late
    expect(clock.renderTick(TICK_MS + 5)).toBeGreaterThan(1); // schedule moved only 0.5 ms
    expect(clock.renderTick(TICK_MS + 5)).toBeCloseTo(1 + 4.5 / TICK_MS);
  });

  it("re-anchors after a pause instead of drifting", () => {
    const clock = new TickClock({ delayMs: 0 });
    for (let t = 0; t < 20; t++) clock.onSnapshot(t, t * TICK_MS);
    clock.onSnapshot(20, 20 * TICK_MS + 5000); // tab hidden for 5 s
    expect(clock.renderTick(20 * TICK_MS + 5000)).toBeCloseTo(20);
  });
});

describe("SnapshotHistory", () => {
  it("returns the pair bracketing the render tick and holds past the newest", () => {
    const h = new SnapshotHistory(3);
    expect(h.push(unitAt(1, 0))).toBe(true);
    expect(h.push(unitAt(1, 0))).toBe(false); // same tick ignored
    h.push(unitAt(2, 1));
    h.push(unitAt(3, 2));
    h.push(unitAt(4, 3)); // evicts tick 1
    expect(h.size).toBe(3);
    let p = h.sample(2.25);
    expect([p.from[0], p.to[0], p.alpha]).toEqual([2, 3, 0.25]);
    p = h.sample(9);
    expect([p.from[0], p.to[0], p.alpha]).toEqual([4, 4, 1]);
    p = h.sample(0);
    expect([p.from[0], p.to[0], p.alpha]).toEqual([2, 2, 0]);
  });

  it("lerps across skipped ticks (catch-up) and clears on a tick going backwards", () => {
    const h = new SnapshotHistory();
    h.push(unitAt(10, 0));
    h.push(unitAt(13, 3));
    const p = h.sample(11.5);
    expect([p.from[0], p.to[0], p.alpha]).toEqual([10, 13, 0.5]);
    h.push(unitAt(0, 0)); // new match / restart
    expect(h.size).toBe(1);
    expect(h.newestTick).toBe(0);
  });

  it("copies snapshots (the sim client reuses its buffers)", () => {
    const h = new SnapshotHistory();
    const buf = unitAt(1, 5);
    h.push(buf);
    buf.fill(0);
    expect(h.sample(1).to[0]).toBe(1);
  });
});

/**
 * FL-025 acceptance: no judder at 144 Hz, i.e. frame-to-frame position delta variance ≤ 10%
 * (coefficient of variation of per-frame displacement) for a unit moving at constant speed,
 * with 20 Hz snapshots arriving with ±6 ms jitter.
 */
describe("judder at 144 Hz", () => {
  const run = (mode: "naive" | "smoothed", jitterMs: number) => {
    const rand = prng(42);
    const clock = new TickClock();
    const history = new SnapshotHistory();
    const interp = new EntityInterpolator(16);
    const speed = 0.25; // metres per tick
    const arrivals: number[] = [];
    for (let t = 0; t < 400; t++) arrivals.push(t * TICK_MS + (rand() - 0.5) * 2 * jitterMs);
    let prev = unitAt(0, 0);
    let cur = unitAt(0, 0);
    let curArrival = arrivals[0] as number;
    let next = 1;
    const frameMs = 1000 / 144;
    const xs: number[] = [];
    for (let now = 2000; now < 18000; now += frameMs) {
      while (next < arrivals.length && (arrivals[next] as number) <= now) {
        prev = cur;
        cur = unitAt(next, next * speed);
        curArrival = arrivals[next] as number;
        next++;
      }
      if (mode === "naive") {
        // Previous behaviour: lerp prev→cur from the raw arrival time of cur.
        interp.update(prev, cur, Math.min(1, (now - curArrival) / TICK_MS));
      } else {
        if (history.push(cur)) clock.onSnapshot(cur[0] as number, curArrival);
        const p = history.sample(clock.renderTick(now));
        interp.update(p.from, p.to, p.alpha);
      }
      if (now >= 2500) xs.push(interp.x[0] as number); // skip warm-up (history filling)
    }
    const deltas = xs.slice(1).map((x, i) => x - (xs[i] as number));
    const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
    const sd = Math.sqrt(deltas.reduce((a, b) => a + (b - mean) ** 2, 0) / deltas.length);
    return { cv: sd / mean, mean };
  };

  it("frame-to-frame displacement CV ≤ 10% with ±6 ms arrival jitter", () => {
    const smooth = run("smoothed", 6);
    expect(smooth.mean).toBeCloseTo((0.25 * (1000 / 144)) / TICK_MS, 3);
    expect(smooth.cv).toBeLessThanOrEqual(0.1);
    expect(run("naive", 6).cv).toBeGreaterThan(smooth.cv); // the metric discriminates
  });

  it("is exactly steady without jitter", () => {
    expect(run("smoothed", 0).cv).toBeLessThan(0.01);
  });
});

describe("EntityInterpolator", () => {
  it("lerps matching ids and spawns new ids without lerp", () => {
    const prev = makeSnapshot(1, [
      { id: 2, type: EntityType.Unit, x: 0, z: 0 },
      { id: 5, type: EntityType.Unit, x: 10, z: 10 },
    ]);
    const cur = makeSnapshot(2, [
      { id: 2, type: EntityType.Unit, x: 4, z: 2 },
      { id: 7, type: EntityType.Dozer, x: 8, z: 8 },
    ]);
    const it = new EntityInterpolator();
    it.update(prev, cur, 0.25);
    expect(it.count).toBe(2);
    expect(it.x[0]).toBeCloseTo(1);
    expect(it.z[0]).toBeCloseTo(0.5);
    expect(it.x[1]).toBeCloseTo(8); // new entity: at its current position
  });

  it("does not lerp a recycled id whose type changed", () => {
    const prev = makeSnapshot(1, [{ id: 3, type: EntityType.Unit, x: 0, z: 0 }]);
    const cur = makeSnapshot(2, [{ id: 3, type: EntityType.Building, x: 20, z: 20 }]);
    const it = new EntityInterpolator();
    it.update(prev, cur, 0.5);
    expect(it.x[0]).toBeCloseTo(20);
  });

  it("clears its id index between updates", () => {
    const it = new EntityInterpolator();
    it.update(unitAt(1, 0), unitAt(2, 2), 0.5);
    it.update(makeSnapshot(3, []), unitAt(4, 6), 0.5); // id 1 absent from prev → no stale source
    expect(it.x[0]).toBeCloseTo(6);
  });
});

describe("after a jump", () => {
  it("forgets the old snapshots and schedule", () => {
    const history = new SnapshotHistory();
    const clock = new TickClock();
    const snapshot = (tick: number) => Int32Array.of(tick, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    history.push(snapshot(10));
    clock.onSnapshot(10, 1000);
    history.reset();
    clock.reset();
    history.push(snapshot(5000));
    clock.onSnapshot(5000, 2000);
    const pair = history.sample(clock.renderTick(2000));
    expect([pair.from[0], pair.to[0]]).toEqual([5000, 5000]);
  });
});
