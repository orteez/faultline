/**
 * The zone in the world (ADR-0041 §4). The geometry is read back point by point and compared with the rule, not with
 * the code that built it: bone within 1 m of the outside, ink from 1 to 2 m, nothing deeper, diagonals on low cells.
 */
import { hexToRgb, toLinear, VFX } from "@faultline/art-tokens";
import { DISASTERS } from "@faultline/content";
import { CHUNK, type MatchStatePayload, TerrainType } from "@faultline/sim";
import { type BufferGeometry, Scene } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import { DisasterOverlay, STRIPE_ALPHA, ZONE_LIFT } from "../src/render/disaster-overlay.ts";
import { type DisasterScene, DisasterTracker, type DisasterZone, disasterZone } from "../src/render/disaster-zone.ts";
import { TerrainRenderer } from "../src/render/terrain-renderer.ts";
import { CELL_SIZE, LEVEL_HEIGHT } from "../src/terrain-mesh.ts";

const SIZE = 64;

function world(fill = 4, size = SIZE) {
  const heights = new Uint8Array(size * size).fill(fill);
  return {
    width: size,
    height: size,
    heights,
    baseHeights: heights.slice(),
    terrain: new Uint8Array(size * size),
    flags: new Uint8Array(size * size),
  };
}

const def = (id: string) => DISASTERS.find((d) => d.id === id) as (typeof DISASTERS)[number];

function sceneOf(zone: DisasterZone, zoneAlpha = 1): DisasterScene {
  return { zone, zoneAlpha } as DisasterScene;
}

interface Triangle {
  x: [number, number, number];
  z: [number, number, number];
  y: number;
  ink: boolean;
  alpha: number;
}

function triangles(overlay: DisasterOverlay): Triangle[] {
  const geometry = overlay.mesh.geometry;
  const position = geometry.getAttribute("position").array;
  const color = geometry.getAttribute("color").array;
  const darkRed = toLinear(hexToRgb(VFX.hazard.dark))[0];
  const out: Triangle[] = [];
  for (let v = 0; v < overlay.vertexCount; v += 3) {
    const at = (k: number, axis: number) => position[(v + k) * 3 + axis] as number;
    out.push({
      x: [at(0, 0), at(1, 0), at(2, 0)],
      z: [at(0, 2), at(1, 2), at(2, 2)],
      y: at(0, 1),
      ink: Math.abs((color[v * 4] as number) - darkRed) < 1e-4,
      alpha: color[v * 4 + 3] as number,
    });
    // Flat, and facing up.
    expect(at(1, 1)).toBe(at(0, 1));
    expect(at(2, 1)).toBe(at(0, 1));
    const up = (at(1, 2) - at(0, 2)) * (at(2, 0) - at(0, 0)) - (at(1, 0) - at(0, 0)) * (at(2, 2) - at(0, 2));
    expect(up).toBeGreaterThanOrEqual(-1e-6);
  }
  return out;
}

function covers(t: Triangle, x: number, z: number): boolean {
  let sign = 0;
  for (let i = 0; i < 3; i++) {
    const j = (i + 1) % 3;
    const [ax, az, bx, bz] = [t.x[i], t.z[i], t.x[j], t.z[j]] as [number, number, number, number];
    const cross = (bx - ax) * (z - az) - (bz - az) * (x - ax);
    if (Math.abs(cross) < 1e-9) return false;
    if (sign !== 0 && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return true;
}

/** Samples every cell near the zone and checks what is drawn there against the rule of §4. */
function expectMarking(overlay: DisasterOverlay, zone: DisasterZone, heights: Uint8Array, size = SIZE): void {
  const hit = new Set(zone.hit);
  const low = new Set(zone.low);
  const inside = (x: number, z: number) => x >= 0 && z >= 0 && x < size && z < size && hit.has(z * size + x);
  const all = triangles(overlay);
  const byCell = new Map<number, Triangle[]>();
  for (const t of all) {
    const cx = Math.floor((t.x[0] + t.x[1] + t.x[2]) / 3 / CELL_SIZE);
    const cz = Math.floor((t.z[0] + t.z[1] + t.z[2]) / 3 / CELL_SIZE);
    expect(inside(cx, cz), `a triangle outside the zone, at cell ${cx},${cz}`).toBe(true);
    const c = cz * size + cx;
    expect(t.y).toBeCloseTo((heights[c] as number) * LEVEL_HEIGHT + ZONE_LIFT, 5);
    byCell.set(c, [...(byCell.get(c) ?? []), t]);
  }

  let wrong = 0;
  let stripes = 0;
  for (const c of hit) {
    const cx = c % size;
    const cz = (c - cx) / size;
    const drawn = byCell.get(c) ?? [];
    // Off the grid of the bands and the diagonals' edges, so that no sample lies on a line.
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) {
        const x = cx * CELL_SIZE + (i + 0.37) * (CELL_SIZE / 8);
        const z = cz * CELL_SIZE + (j + 0.53) * (CELL_SIZE / 8);
        let away = Number.POSITIVE_INFINITY;
        for (let dz = -2; dz <= 2; dz++) {
          for (let dx = -2; dx <= 2; dx++) {
            if (inside(cx + dx, cz + dz)) continue;
            const gap = (p: number, cell: number) => Math.max(0, cell * CELL_SIZE - p, p - (cell + 1) * CELL_SIZE);
            away = Math.min(away, Math.max(gap(x, cx + dx), gap(z, cz + dz)));
          }
        }
        const here = drawn.filter((t) => covers(t, x, z));
        const border = here.filter((t) => t.alpha === 1);
        const want = away < 1 ? "bone" : away < 2 ? "ink" : "nothing";
        const got =
          border.length === 0 ? "nothing" : border.length > 1 ? "twice" : (border[0] as Triangle).ink ? "ink" : "bone";
        if (got !== want) wrong++;

        const across = ((x + z) / Math.SQRT2) % 6;
        const striped = low.has(c) && across < 0.5;
        const diagonal = here.filter((t) => t.alpha < 1);
        if (striped !== diagonal.length > 0) wrong++;
        for (const t of diagonal) {
          expect(t.ink).toBe(true);
          expect(t.alpha).toBeCloseTo(STRIPE_ALPHA, 6);
          stripes++;
        }
      }
    }
  }
  expect(wrong, "points marked against the rule").toBe(0);
  if (low.size > 20) expect(stripes).toBeGreaterThan(0);
  else if (low.size === 0) expect(stripes).toBe(0);
}

function draw(zone: DisasterZone, grid: ReturnType<typeof world>): DisasterOverlay {
  const overlay = new DisasterOverlay(new Scene(), grid);
  overlay.update(sceneOf(zone));
  return overlay;
}

const at = (cx: number, cy: number, cx2 = cx, cy2 = cy) => ({ cx, cy, cx2, cy2 });

describe("DisasterOverlay geometry", () => {
  it("borders a circle of low ground inside its edge, with diagonals only there", () => {
    const grid = world(4);
    for (let y = 0; y < SIZE; y++) for (let x = 0; x < 32; x++) grid.heights[y * SIZE + x] = 1;
    const zone = disasterZone(def("flash_flood"), at(32, 32), grid, []);
    expect(zone.low.length).toBeGreaterThan(100);
    expect(zone.low.length).toBeLessThan(zone.hit.length);
    const overlay = draw(zone, grid);
    expectMarking(overlay, zone, grid.heights);
  });

  it("draws the border along the map's edge, where the zone is cut off", () => {
    const grid = world(1);
    const zone = disasterZone(def("flash_flood"), at(2, 62), grid, []);
    expect([...zone.hit]).toContain(63 * SIZE);
    expectMarking(draw(zone, grid), zone, grid.heights);
  });

  it("borders the holes round known hubs", () => {
    const grid = world(4);
    const hub = 30 * SIZE + 36;
    const zone = disasterZone(def("flash_flood"), at(32, 32), grid, [hub]);
    expect([...zone.hit]).not.toContain(hub);
    const overlay = draw(zone, grid);
    expectMarking(overlay, zone, grid.heights);
    const whole = draw(disasterZone(def("flash_flood"), at(32, 32), grid, []), grid);
    // The hole has a border of its own.
    expect(overlay.vertexCount).toBeGreaterThan(whole.vertexCount);
  });

  it("follows a diagonal line", () => {
    const grid = world(4);
    const zone = disasterZone(def("earthquake"), at(10, 12, 45, 47), grid, []);
    expect(zone.hit.length).toBeGreaterThan(100);
    expectMarking(draw(zone, grid), zone, grid.heights);
  });

  it("stands on each cell's own height, over cliffs", () => {
    const grid = world(2);
    for (let c = 0; c < grid.heights.length; c++) grid.heights[c] = (c % SIZE) % 8;
    const zone = disasterZone(def("meteor_shower"), at(20, 20), grid, []);
    const overlay = draw(zone, grid);
    expectMarking(overlay, zone, grid.heights);
    expect(new Set(triangles(overlay).map((t) => t.y)).size).toBeGreaterThan(5);
  });

  it("grows its buffers for a zone larger than any today, and frees the old ones", () => {
    const grid = world(1, 96);
    const all = Int32Array.from({ length: grid.heights.length }, (_, i) => i);
    const zone: DisasterZone = { hit: all, low: all, global: false, water: false, bounds: null };
    const overlay = new DisasterOverlay(new Scene(), grid);
    const first = vi.fn();
    overlay.mesh.geometry.addEventListener("dispose", first);
    overlay.update(sceneOf(zone));
    expect(first).toHaveBeenCalledOnce();
    expect(overlay.vertexCount).toBeGreaterThan(8192);
    expect((overlay.mesh.geometry as BufferGeometry).drawRange.count).toBe(overlay.vertexCount);
    expectMarking(overlay, zone, grid.heights, 96);
  });
});

describe("DisasterOverlay over time", () => {
  const circle = (grid: ReturnType<typeof world>) => disasterZone(def("flash_flood"), at(32, 32), grid, []);

  it("is shown for the first frame only when there is no disaster, to compile its shader", () => {
    const overlay = new DisasterOverlay(new Scene(), world());
    overlay.update(null);
    expect(overlay.mesh.visible).toBe(true);
    expect(overlay.mesh.geometry.drawRange.count).toBe(3);
    expect(
      overlay.mesh.geometry
        .getAttribute("position")
        .array.slice(0, 9)
        .every((v) => v === 0),
    ).toBe(true);
    overlay.update(null);
    expect(overlay.mesh.visible).toBe(false);
    expect(overlay.stats.builds).toBe(0);
  });

  it("builds once for an unchanged zone, fades with it and hides when it has faded", () => {
    const grid = world();
    const zone = circle(grid);
    const overlay = new DisasterOverlay(new Scene(), grid);
    for (let i = 0; i < 100; i++) overlay.update(sceneOf(zone));
    expect(overlay.stats.builds).toBe(1);
    overlay.update(sceneOf(zone, 0.25));
    expect(overlay.mesh.material.opacity).toBe(0.25);
    expect(overlay.mesh.visible).toBe(true);
    overlay.update(sceneOf(zone, 0));
    expect(overlay.mesh.visible).toBe(false);
    expect(overlay.zone).toBeNull();
    expect(overlay.stats.builds).toBe(1);
  });

  it("draws nothing for the sandstorm", () => {
    const grid = world();
    const zone = disasterZone(def("sandstorm"), at(32, 32), grid, []);
    expect(zone.global).toBe(true);
    const overlay = new DisasterOverlay(new Scene(), grid);
    overlay.update(sceneOf(zone));
    overlay.update(sceneOf(zone));
    expect(overlay.mesh.visible).toBe(false);
  });

  it("is transparent, under the other transparent things, and writes no depth", () => {
    const { mesh } = new DisasterOverlay(new Scene(), world());
    expect(mesh.renderOrder).toBe(-1);
    expect(mesh.material).toMatchObject({ transparent: true, depthTest: true, depthWrite: false, fog: false });
  });

  it("moves a chunk's quads when that chunk is remeshed, not when the edit arrives", () => {
    const view = world(4);
    const terrain = new TerrainRenderer(new Scene(), view, {
      chunk: CHUNK,
      chunksX: 4,
      chunksY: 4,
      maxChunksPerFrame: 1,
    });
    const overlay = new DisasterOverlay(new Scene(), {
      width: SIZE,
      height: SIZE,
      heights: terrain.shownHeights,
    });
    terrain.onRemesh = (chunk) => overlay.remeshed(chunk);
    const zone = disasterZone(def("flash_flood"), at(40, 40), view, []);
    overlay.update(sceneOf(zone));
    expectMarking(overlay, zone, view.heights);
    const before = view.heights.slice();

    // Craters in two chunks of the zone, as the sim would report them during the warning.
    // On the zone's edge, where there are quads to move.
    const craters = [40 * SIZE + 20, 20 * SIZE + 40];
    const chunks = [2 * 4 + 1, 1 * 4 + 2];
    expect(craters.every((c) => zone.hit.includes(c))).toBe(true);
    for (const c of craters) view.heights[c] = 1;
    terrain.onTerrain(chunks, 0);
    overlay.update(sceneOf(zone));
    expectMarking(overlay, zone, before);

    const afterOne = before.slice();
    afterOne[craters[0] as number] = 1;
    terrain.update(0);
    overlay.update(sceneOf(zone));
    expectMarking(overlay, zone, afterOne);

    terrain.update(0);
    overlay.update(sceneOf(zone));
    expectMarking(overlay, zone, view.heights);

    // A chunk far from the zone is remeshed: nothing to build.
    const builds = overlay.stats.builds;
    view.heights[2 * SIZE + 2] = 0;
    terrain.onTerrain([0], 0);
    terrain.settle(0);
    overlay.update(sceneOf(zone));
    expect(overlay.stats.builds).toBe(builds);
    terrain.dispose();
  });

  it("marks ground dug low enough during the warning, through the tracker", () => {
    const view = world(5);
    const tracker = new DisasterTracker(view);
    const overlay = new DisasterOverlay(new Scene(), view);
    const state = {
      tick: 100,
      outcome: null,
      activeDisaster: {
        disasterId: "flash_flood",
        name: "Flash Flood",
        phase: "warning",
        cx: 32,
        cy: 32,
        cx2: 32,
        cy2: 32,
        remainingTicks: 100,
        totalTicks: 200,
      },
    } as unknown as MatchStatePayload;
    const none = new Int32Array(8);
    overlay.update(tracker.update(state, 100, none, 0, false));
    const bare = overlay.vertexCount;
    for (let x = 30; x < 35; x++) view.heights[32 * SIZE + x] = 0;
    tracker.terrainChanged([2 * 4 + 1, 2 * 4 + 2]);
    const scene = tracker.update(state, 101, none, 16, false) as DisasterScene;
    expect(scene.zone.low.length).toBe(5);
    overlay.update(scene);
    expect(overlay.vertexCount).toBeGreaterThan(bare);
    expectMarking(overlay, scene.zone, view.heights);
  });

  it("frees its geometry and material and leaves the scene", () => {
    const parent = new Scene();
    const grid = world(1);
    grid.terrain[0] = TerrainType.Grass;
    const overlay = new DisasterOverlay(parent, grid);
    overlay.update(sceneOf(circle(grid)));
    const geometry = vi.fn();
    const material = vi.fn();
    overlay.mesh.geometry.addEventListener("dispose", geometry);
    overlay.mesh.material.addEventListener("dispose", material);
    overlay.dispose();
    expect(geometry).toHaveBeenCalledOnce();
    expect(material).toHaveBeenCalledOnce();
    expect(parent.children).not.toContain(overlay.mesh);
  });
});
