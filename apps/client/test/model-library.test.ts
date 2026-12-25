import { TEAM_COLORS } from "@faultline/art-tokens";
import { BUILDING_INDEX, UNIT_INDEX } from "@faultline/content";
import { EntityType, SnapEntityFlag } from "@faultline/sim";
import { BoxGeometry, BufferAttribute, type BufferGeometry, Color, Scene } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import { HealthBars } from "../src/render/health-bars.ts";
import { EntityInterpolator } from "../src/render/interpolation.ts";
import { ModelLibrary } from "../src/render/model-library.ts";
import { UNIT_MODELS } from "../src/render/model-table.ts";
import { UnitsRenderer } from "../src/render/units-renderer.ts";
import { makeSnapshot, type SnapEntity } from "./helpers.ts";

function box(): BufferGeometry {
  const g = new BoxGeometry(2, 4, 2).translate(0, 2, 0);
  g.setAttribute("paint", new BufferAttribute(new Float32Array(g.getAttribute("position").count * 4), 4));
  g.computeBoundingBox();
  return g;
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const TANK = UNIT_INDEX.get("vg_hammer_tank") as number;
const tank = (id: number, extra: Partial<SnapEntity> = {}): SnapEntity => ({
  id,
  type: EntityType.Unit,
  def: TANK,
  owner: 1,
  x: 10 + id,
  z: 20,
  ...extra,
});

function setup(load: (file: string, lod: number) => Promise<BufferGeometry>, factionOf = () => 0) {
  const scene = new Scene();
  const library = new ModelLibrary(scene, { load, capacity: 64 });
  const units = new UnitsRenderer(scene, "default", undefined, { library, factionOf, centre: [0, 0] });
  const interp = new EntityInterpolator();
  const frame = (ents: SnapEntity[]) => {
    const snap = makeSnapshot(1, ents);
    interp.update(snap, snap, 1);
    units.update(snap, interp, () => 2.5);
    return snap;
  };
  const shapes = () => units.meshes.reduce((n, m) => n + m.count, 0);
  return { scene, library, units, interp, frame, shapes };
}

describe("ModelLibrary", () => {
  it("draws shapes until start, then swaps in one instanced draw however many units there are", async () => {
    const load = vi.fn(async () => box());
    const { library, units, frame, shapes } = setup(load);
    const ents = Array.from({ length: 30 }, (_, i) => tank(i));
    frame(ents);
    await flush();
    expect(load).not.toHaveBeenCalled();
    expect(shapes()).toBe(30);

    library.start();
    await flush();
    frame(ents);
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(UNIT_MODELS.vg_hammer_tank?.file, 1);
    expect(shapes()).toBe(0);
    expect(units.drawCalls).toBe(1);
    expect(units.instances).toBe(30);

    const model = library.meshes[0];
    expect(model?.mesh.count).toBe(30);
    const m = model?.mesh.instanceMatrix.array as Float32Array;
    // Feet on the ground, at the unit's position.
    expect([m[12], m[13], m[14]]).toEqual([10, 2.5, 20]);
    const team = new Color(TEAM_COLORS.default[1]);
    expect(model?.team.array[0]).toBeCloseTo(team.r);
    expect(model?.team.array[2]).toBeCloseTo(team.b);
  });

  it("follows the zoom with one LOD at a time, showing the old one while the new one loads", async () => {
    const load = vi.fn(async () => box());
    const { library, units, frame } = setup(load);
    library.start();
    frame([tank(1)]);
    await flush();
    units.viewDistance = 45;
    frame([tank(1)]);
    expect(load).toHaveBeenCalledTimes(2);
    expect(units.instances).toBe(1);
    await flush();
    frame([tank(1)]);
    expect(units.drawCalls).toBe(1);
    expect(library.meshes.map((e) => e.mesh.visible)).toEqual([false, true]);
  });

  it("keeps the shape when a load fails or never ends, and asks only once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const load of [vi.fn(() => Promise.reject(new Error("404"))), vi.fn(() => new Promise<never>(() => {}))]) {
      const { library, units, frame, shapes } = setup(load);
      library.start();
      for (let i = 0; i < 3; i++) {
        frame([tank(1)]);
        await flush();
      }
      expect(load).toHaveBeenCalledTimes(1);
      expect(shapes()).toBe(1);
      expect(units.drawCalls).toBe(1);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("draws a model even if its shaders could not be precompiled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const library = new ModelLibrary(new Scene(), {
      load: async () => box(),
      compile: () => Promise.reject(new Error("no")),
      capacity: 4,
    });
    library.start();
    const spec = UNIT_MODELS.vg_jeep;
    if (!spec) throw new Error("unmapped");
    expect(library.ready(spec, 0)).toBeNull();
    await flush();
    expect(library.ready(spec, 0)).not.toBeNull();
    warn.mockRestore();
  });

  it("keeps shapes for defs without a model and for owners of unknown faction", async () => {
    const { library, frame, shapes } = setup(
      async () => box(),
      () => -1,
    );
    library.start();
    const ents: SnapEntity[] = [
      { id: 1, type: EntityType.Building, def: BUILDING_INDEX.get("tunnel"), x: 0, z: 0 },
      { id: 2, type: EntityType.Building, def: BUILDING_INDEX.get("barracks"), x: 8, z: 0 },
    ];
    frame(ents);
    await flush();
    frame(ents);
    expect(shapes()).toBe(2);
  });

  it("squashes what is under construction and keeps health bars above the model", async () => {
    const { scene, library, units, interp, frame } = setup(async () => box());
    library.start();
    const barracks = {
      id: 1,
      type: EntityType.Building,
      def: BUILDING_INDEX.get("barracks"),
      hp: 1,
      maxHp: 2,
      flags: SnapEntityFlag.Building,
      x: 0,
      z: 0,
    };
    frame([barracks]);
    await flush();
    const snap = frame([barracks]);
    const mesh = library.meshes[0]?.mesh;
    if (!mesh) throw new Error("no model");
    expect((mesh.instanceMatrix.array as Float32Array)[5]).toBeCloseTo(0.6 * 0.55);
    expect(units.tops[0]).toBeCloseTo(4 * 0.6 * 0.55);

    const bars = new HealthBars(scene, 4);
    units.tops[0] = 9;
    bars.update(snap, interp, () => 0, new Set<number>(), mesh.quaternion, units.tops);
    expect((bars.bgMesh.instanceMatrix.array as Float32Array)[13]).toBeGreaterThan(9);
  });

  it("frees everything it made, including what arrives after disposal", async () => {
    const made: BufferGeometry[] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const freed = vi.fn();
    const { scene, library, units, frame } = setup(async (_file, lod) => {
      if (lod === 0) await gate;
      const g = box();
      g.addEventListener("dispose", freed);
      made.push(g);
      return g;
    });
    library.start();
    frame([tank(1)]);
    await flush();
    units.viewDistance = 45;
    frame([tank(1)]);
    units.dispose();
    release();
    await flush();
    expect(made).toHaveLength(2);
    expect(freed).toHaveBeenCalledTimes(2);
    expect(scene.children).toHaveLength(0);
  });
});
