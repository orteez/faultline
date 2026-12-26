import { RELATION_COLORS, TEAM_COLORS, TEAM_PALETTE_IDS } from "@faultline/art-tokens";
import { BUILDING_INDEX, UNIT_INDEX } from "@faultline/content";
import {
  EntityType,
  MAX_PLAYERS,
  NEUTRAL_PLAYER,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
} from "@faultline/sim";
import { Color, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { EntityInterpolator } from "../src/render/interpolation.ts";
import { ENTRENCHED_SCALE_Y, UNIT_SHAPES, UnitsRenderer } from "../src/render/units-renderer.ts";
import { makeSnapshot, type SnapEntity } from "./helpers.ts";

describe("UnitsRenderer", () => {
  it("renders 300 units with one visible InstancedMesh per type present (≤ 5 draws)", () => {
    const scene = new Scene();
    const units = new UnitsRenderer(scene);
    // One mesh per shape, plus the blob shadows.
    expect(scene.children).toHaveLength(UNIT_SHAPES.length + 1);
    const ents: SnapEntity[] = [];
    for (let i = 0; i < 300; i++)
      ents.push({ id: i, type: i % 10 === 0 ? EntityType.Dozer : EntityType.Unit, owner: i % 2, x: i, z: 2 * i });
    const snap = makeSnapshot(5, ents);
    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    units.update(snap, interp, () => 10);
    const visible = units.meshes.filter((m) => m.visible);
    expect(visible).toHaveLength(2);
    expect(units.drawCalls).toBe(2);
    expect(units.instances).toBe(300);

    // Instance 1 of the Unit mesh is entity 2 (entity 0 and 10 are dozers): x = 2, z = 4, on the ground.
    const unitMesh = units.meshes[UNIT_SHAPES.findIndex((s) => s.type === EntityType.Unit)];
    const m = unitMesh?.instanceMatrix.array as Float32Array;
    expect([m[16 + 12], m[16 + 14]]).toEqual([2, 4]);
    expect(m[16 + 13]).toBeCloseTo(10 + 1.4 / 2);

    // Team colour from art-tokens (linear), owner 0 for entity 2.
    const expected = new Color(TEAM_COLORS.default[0]);
    const col = unitMesh?.instanceColor?.array as Float32Array;
    expect(col[3]).toBeCloseTo(expected.r);
    expect(col[5]).toBeCloseTo(expected.b);
    units.dispose();
    expect(scene.children).toHaveLength(0);
  });

  it("draws what nobody owns in the neutral colour, in every palette", () => {
    const units = new UnitsRenderer(new Scene());
    const snap = makeSnapshot(1, [{ id: 0, type: EntityType.Unit, owner: NEUTRAL_PLAYER, x: 4, z: 4 }]);
    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    const neutral = new Color(RELATION_COLORS.neutral);
    for (const id of TEAM_PALETTE_IDS) {
      units.setTeamPalette(id);
      units.update(snap, interp, () => 0);
      const col = units.meshes.find((m) => m.visible)?.instanceColor?.array as Float32Array;
      expect(col[0], id).toBeCloseTo(neutral.r);
      expect(col[1], id).toBeCloseTo(neutral.g);
      expect(col[2], id).toBeCloseTo(neutral.b);
    }
    units.dispose();
  });

  it("hides meshes whose type has no instances", () => {
    const units = new UnitsRenderer(new Scene());
    const snap = makeSnapshot(1, []);
    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    units.update(snap, interp, () => 0);
    expect(units.meshes.every((m) => !m.visible && m.count === 0)).toBe(true);
    expect(units.drawCalls).toBe(0);
  });

  it("maps content defs to distinct indexed silhouettes and scales under-construction entities", () => {
    const scene = new Scene();
    const units = new UnitsRenderer(scene);
    expect(UNIT_SHAPES.length).toBeLessThanOrEqual(16);
    for (const mesh of units.meshes) {
      expect(mesh.geometry.index).not.toBeNull();
    }

    const snap = new Int32Array(SNAPSHOT_INTS);
    const items = [
      { id: 1, type: EntityType.Hub, def: 0, flags: 0, x: 0, z: 0 },
      {
        id: 2,
        type: EntityType.Building,
        def: BUILDING_INDEX.get("barracks") ?? 3,
        flags: SnapEntityFlag.Building,
        x: 10,
        z: 0,
      },
      { id: 3, type: EntityType.Building, def: BUILDING_INDEX.get("turret_ground") ?? 7, flags: 0, x: 20, z: 0 },
      { id: 4, type: EntityType.Dozer, def: 0, flags: 0, x: 30, z: 0 },
      {
        id: 5,
        type: EntityType.Unit,
        def: UNIT_INDEX.get("vg_rifle_squad") ?? 0,
        flags: SnapEntityFlag.Entrenched,
        x: 40,
        z: 0,
      },
      { id: 6, type: EntityType.Unit, def: UNIT_INDEX.get("vg_hammer_tank") ?? 4, flags: 0, x: 50, z: 0 },
      { id: 7, type: EntityType.Unit, def: UNIT_INDEX.get("vg_gunship") ?? 6, flags: 0, x: 60, z: 0 },
      { id: 8, type: EntityType.Unit, def: UNIT_INDEX.get("vg_flak_walker") ?? 5, flags: 0, x: 70, z: 0 },
      { id: 9, type: EntityType.Unit, def: UNIT_INDEX.get("vg_mortar_crawler") ?? 7, flags: 0, x: 80, z: 0 },
      { id: 10, type: EntityType.Unit, def: UNIT_INDEX.get("vg_titan") ?? 8, flags: 0, x: 90, z: 0 },
      { id: 11, type: EntityType.Building, def: BUILDING_INDEX.get("crystal_core") as number, flags: 0, x: 100, z: 0 },
    ];
    snap[0] = 9;
    snap[1] = items.length;
    for (let p = 0; p < MAX_PLAYERS; p++) snap[4 + p] = 0;
    items.forEach((e, i) => {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      snap[o + SnapField.Id] = e.id;
      snap[o + SnapField.Type] = e.type;
      snap[o + SnapField.Owner] = 0;
      snap[o + SnapField.X] = Math.round(e.x * 65536);
      snap[o + SnapField.Y] = Math.round(e.z * 65536);
      snap[o + SnapField.Def] = e.def;
      snap[o + SnapField.Flags] = e.flags;
    });

    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    units.update(snap, interp, () => 4);

    expect(units.instances).toBe(items.length);
    expect(units.drawCalls).toBe(UNIT_SHAPES.length);
    expect(units.drawCalls).toBeLessThanOrEqual(16);

    // Building under construction scales Y to 0.55 and stays flush with the ground.
    const bldgIdx = UNIT_SHAPES.findIndex((s) => s.archetype === "building");
    const bldgShape = UNIT_SHAPES[bldgIdx];
    const bm = units.meshes[bldgIdx]?.instanceMatrix.array as Float32Array;
    expect(bm[5]).toBeCloseTo(0.55);
    expect(bm[13]).toBeCloseTo(4 + ((bldgShape?.size[1] ?? 0) / 2) * 0.55);

    // Aircraft hovers cleanly above the ground.
    const airIdx = UNIT_SHAPES.findIndex((s) => s.archetype === "air");
    const airShape = UNIT_SHAPES[airIdx];
    const am = units.meshes[airIdx]?.instanceMatrix.array as Float32Array;
    expect(am[13]).toBeCloseTo(4 + (airShape?.size[1] ?? 0) / 2 + (airShape?.hoverHeight ?? 0));

    // Entrenched infantry hunkers down to ENTRENCHED_SCALE_Y while staying flush on the ground.
    const infIdx = UNIT_SHAPES.findIndex((s) => s.archetype === "infantry");
    const infShape = UNIT_SHAPES[infIdx];
    const im = units.meshes[infIdx]?.instanceMatrix.array as Float32Array;
    expect(im[5]).toBeCloseTo(ENTRENCHED_SCALE_Y);
    expect(im[13]).toBeCloseTo(4 + ((infShape?.size[1] ?? 0) / 2) * ENTRENCHED_SCALE_Y);

    units.dispose();
  });
});
