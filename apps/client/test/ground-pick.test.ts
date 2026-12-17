import { describe, expect, it } from "vitest";
import { type HeightGrid, pickGround } from "../src/input/ground-pick.ts";

function grid(w: number, h: number, levels: (cx: number, cy: number) => number): HeightGrid {
  return { width: w, height: h, cellSize: 2, maxTop: 20, topAt: (cx, cy) => levels(cx, cy) };
}

describe("pickGround", () => {
  it("straight down onto flat ground hits the top face", () => {
    const hit = pickGround(
      11,
      50,
      7,
      0,
      -1,
      0,
      grid(16, 16, () => 3),
    );
    expect(hit).toMatchObject({ cx: 5, cy: 3 });
    expect(hit?.y).toBeCloseTo(3);
    expect(hit?.x).toBeCloseTo(11);
  });
  it("oblique ray hits a cliff wall and reports the higher cell", () => {
    // Wall at x = 20 (cell 10 is 10 m high), ray travels +x at y = 5.
    const g = grid(16, 16, (cx) => (cx >= 10 ? 10 : 0));
    const hit = pickGround(1, 5, 5, 1, -0.0001, 0, g);
    expect(hit?.cx).toBe(10);
    expect(hit?.x).toBeCloseTo(20, 2);
  });
  it("oblique ray onto a plateau top", () => {
    const g = grid(16, 16, (cx) => (cx >= 10 ? 10 : 0));
    const d = Math.SQRT1_2;
    const hit = pickGround(15, 20, 5, d, -d, 0, g);
    // y = 20 - t·d = 10 at t·d = 10 → x = 25 (cell 12)
    expect(hit?.cx).toBe(12);
    expect(hit?.x).toBeCloseTo(25);
    expect(hit?.y).toBeCloseTo(10);
  });
  it("matches a brute-force march on random terrain", () => {
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return seed / 2 ** 32;
    };
    const W = 32;
    const tops = Array.from({ length: W * W }, () => Math.floor(rnd() * 6) * 1.25);
    const g: HeightGrid = { width: W, height: W, cellSize: 2, maxTop: 10, topAt: (x, y) => tops[y * W + x] };
    for (let k = 0; k < 200; k++) {
      const ox = rnd() * 64;
      const oz = rnd() * 64;
      const oy = 40;
      let dx = rnd() - 0.5;
      let dz = rnd() - 0.5;
      const dy = -0.6 - rnd();
      const l = Math.hypot(dx, dy, dz);
      dx /= l;
      dz /= l;
      const hit = pickGround(ox, oy, oz, dx, dy / l, dz, g);
      let want: [number, number] | null = null;
      for (let t = 0; t < 200; t += 0.001) {
        const x = ox + dx * t;
        const z = oz + dz * t;
        if (x < 0 || z < 0 || x >= 64 || z >= 64) break;
        const cx = Math.floor(x / 2);
        const cy = Math.floor(z / 2);
        if (oy + (dy / l) * t <= tops[cy * W + cx]) {
          want = [cx, cy];
          break;
        }
      }
      if (want) expect([hit?.cx, hit?.cy]).toEqual(want);
      else expect(hit).toBeNull();
    }
  });
  it("misses outside the map and rays pointing up", () => {
    const g = grid(8, 8, () => 0);
    expect(pickGround(100, 10, 100, 0, -1, 0, g)).toBeNull();
    expect(pickGround(4, 30, 4, 0, 1, 0, g)).toBeNull();
  });
});
