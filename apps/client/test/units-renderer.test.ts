import { TEAM_COLORS } from "@faultline/art-tokens";
import { EntityType } from "@faultline/sim";
import { Color, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { EntityInterpolator } from "../src/render/interpolation.ts";
import { UNIT_SHAPES, UnitsRenderer } from "../src/render/units-renderer.ts";
import { makeSnapshot, type SnapEntity } from "./helpers.ts";

describe("UnitsRenderer", () => {
  it("renders 300 units with one visible InstancedMesh per type present (≤ 5 draws)", () => {
    const scene = new Scene();
    const units = new UnitsRenderer(scene);
    expect(scene.children).toHaveLength(UNIT_SHAPES.length);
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

  it("hides meshes whose type has no instances", () => {
    const units = new UnitsRenderer(new Scene());
    const snap = makeSnapshot(1, []);
    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    units.update(snap, interp, () => 0);
    expect(units.meshes.every((m) => !m.visible && m.count === 0)).toBe(true);
    expect(units.drawCalls).toBe(0);
  });
});
