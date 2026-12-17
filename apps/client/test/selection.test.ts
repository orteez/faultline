import { EntityType, SNAPSHOT_HEADER, SNAPSHOT_STRIDE } from "@faultline/sim";
import { Matrix4, PerspectiveCamera } from "three";
import { describe, expect, it } from "vitest";
import {
  boxSelect,
  createEntityTable,
  fillEntityTable,
  normalizeRect,
  pickAt,
  projectPoints,
  Selection,
  selectTypeOnScreen,
} from "../src/input/selection.ts";

/** Snapshot with entities given as [id, type, owner, xMetres, zMetres]. */
function snapshot(ents: [number, number, number, number, number][]): Int32Array {
  const s = new Int32Array(SNAPSHOT_HEADER + ents.length * SNAPSHOT_STRIDE);
  s[1] = ents.length;
  ents.forEach(([id, type, owner, x, z], i) => {
    s.set([id, type, owner, x * 65536, z * 65536, 100], SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE);
  });
  return s;
}

/** Table whose "screen" is just the world x/z (identity projection stand-in). */
function flat(ents: [number, number, number, number, number][]) {
  const t = createEntityTable(1024);
  fillEntityTable(t, snapshot(ents), () => 0);
  const screen = new Float32Array(t.count * 2);
  for (let i = 0; i < t.count; i++) {
    screen[i * 2] = t.pos[i * 3];
    screen[i * 2 + 1] = t.pos[i * 3 + 2];
  }
  return { t, screen };
}

const U = EntityType.Unit;
const D = EntityType.Dozer;
const H = EntityType.Hub;

describe("fillEntityTable", () => {
  it("maps ids to rows and clears stale rows on refill", () => {
    const t = createEntityTable(16);
    fillEntityTable(t, snapshot([[5, U, 0, 1, 2]]), () => 3);
    expect(t.row[5]).toBe(0);
    expect(Array.from(t.pos.subarray(0, 3))).toEqual([1, 3, 2]);
    fillEntityTable(t, snapshot([[6, U, 0, 1, 2]]), () => 0);
    expect(t.row[5]).toBe(-1);
    expect(t.row[6]).toBe(0);
  });
});

describe("projectPoints", () => {
  it("matches three.js Vector3.project", () => {
    const cam = new PerspectiveCamera(50, 16 / 9, 0.5, 2000);
    cam.position.set(60, 80, 140);
    cam.lookAt(64, 4, 64);
    cam.updateMatrixWorld();
    const vp = new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const pos = new Float32Array([64, 4, 64, 30, 0, 90, 100, 10, 40]);
    const out = new Float32Array(6);
    projectPoints(vp.elements, pos, 3, 1600, 900, out);
    for (let i = 0; i < 3; i++) {
      const v = cam.position
        .clone()
        .set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2])
        .project(cam);
      expect(out[i * 2]).toBeCloseTo((v.x + 1) * 800, 2);
      expect(out[i * 2 + 1]).toBeCloseTo((1 - v.y) * 450, 2);
    }
    expect(out[0]).toBeCloseTo(800, 1); // look-at point is the screen centre
  });
  it("points behind the camera are NaN and never selected", () => {
    const cam = new PerspectiveCamera(50, 1, 0.5, 2000);
    cam.position.set(0, 10, 0);
    cam.lookAt(0, 0, -10);
    cam.updateMatrixWorld();
    const vp = new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const out = new Float32Array(2);
    projectPoints(vp.elements, new Float32Array([0, 0, 50]), 1, 100, 100, out);
    expect(Number.isNaN(out[0])).toBe(true);
  });
});

describe("boxSelect", () => {
  const { t, screen } = flat([
    [1, U, 0, 10, 10],
    [2, U, 0, 20, 20],
    [3, U, 1, 15, 15], // enemy
    [4, H, 0, 12, 12],
    [5, D, 0, 90, 90],
  ]);
  it("returns own units inside, ascending, excluding enemies; units beat buildings", () => {
    expect(boxSelect(t, screen, normalizeRect(25, 25, 5, 5), 0)).toEqual([1, 2]);
  });
  it("selects buildings when no unit is inside", () => {
    expect(boxSelect(t, screen, normalizeRect(11, 11, 13, 13), 0)).toEqual([4]);
  });
  it("empty box selects nothing", () => {
    expect(boxSelect(t, screen, normalizeRect(50, 50, 60, 60), 0)).toEqual([]);
  });
});

describe("pickAt", () => {
  const { t, screen } = flat([
    [1, U, 0, 100, 100],
    [2, H, 0, 110, 100],
    [3, U, 1, 200, 200],
  ]);
  it("picks the nearest entity within its radius", () => {
    expect(t.id[pickAt(t, screen, 103, 100)]).toBe(1);
    expect(pickAt(t, screen, 400, 400)).toBe(-1);
  });
  it("prefers units over the hub they stand next to", () => {
    expect(t.id[pickAt(t, screen, 106, 100)]).toBe(1);
    expect(t.id[pickAt(t, screen, 125, 100)]).toBe(2);
  });
  it("owner filter and scale", () => {
    expect(pickAt(t, screen, 200, 200, 1, 0)).toBe(-1);
    expect(t.id[pickAt(t, screen, 200, 200, 1, 1)]).toBe(3);
    expect(pickAt(t, screen, 120, 100 + 30, 0.5)).toBe(-1);
  });
});

describe("selectTypeOnScreen", () => {
  it("selects all own entities of that type inside the viewport only", () => {
    const { t, screen } = flat([
      [1, U, 0, 10, 10],
      [2, D, 0, 20, 20],
      [3, U, 0, 30, 30],
      [4, U, 0, 900, 30], // off screen
      [5, U, 1, 40, 40], // enemy
    ]);
    expect(selectTypeOnScreen(t, screen, U, 0, 800, 600)).toEqual([1, 3]);
  });
});

describe("Selection", () => {
  it("set / addAll / toggle / retain keep an ascending unique list", () => {
    const s = new Selection();
    s.set([5, 1, 5]);
    expect(s.ids).toEqual([1, 5]);
    s.addAll([3]);
    expect(s.ids).toEqual([1, 3, 5]);
    s.toggle(3);
    expect(s.ids).toEqual([1, 5]);
    expect(s.has(3)).toBe(false);
    s.toggle(2);
    expect(s.ids).toEqual([1, 2, 5]);
    const v = s.version;
    s.retain((id) => id !== 5);
    expect(s.ids).toEqual([1, 2]);
    expect(s.version).toBeGreaterThan(v);
    s.clear();
    expect(s.size).toBe(0);
    expect(s.has(1)).toBe(false);
  });
});

describe("performance", () => {
  it("projecting + box-selecting 300 units takes ≤ 1 ms", () => {
    const ents: [number, number, number, number, number][] = [];
    for (let i = 0; i < 300; i++) ents.push([i, U, i % 2, (i % 20) * 6 + 30, Math.floor(i / 20) * 6 + 30]);
    for (let i = 300; i < 600; i++) ents.push([i, U, 1, 200, 200]);
    const t = createEntityTable();
    fillEntityTable(t, snapshot(ents), () => 0);
    const cam = new PerspectiveCamera(50, 16 / 9, 0.5, 2000);
    cam.position.set(90, 120, 200);
    cam.lookAt(90, 4, 90);
    cam.updateMatrixWorld();
    const vp = new Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
    const screen = new Float32Array(t.count * 2);
    const sel = new Selection();
    const run = () => {
      projectPoints(vp, t.pos, t.count, 1920, 1080, screen);
      sel.set(boxSelect(t, screen, { x0: 0, y0: 0, x1: 1920, y1: 1080 }, 0));
    };
    for (let i = 0; i < 50; i++) run(); // warm up the JIT
    const N = 200;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) run();
    const per = (performance.now() - t0) / N;
    expect(sel.size).toBe(150);
    expect(per).toBeLessThan(1);
  });
});
