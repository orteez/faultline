import { FACTIONS, UI } from "@faultline/art-tokens";
import { UNIT_INDEX } from "@faultline/content";
import {
  EntityType,
  MAX_PLAYERS,
  SNAPSHOT_HEADER,
  SNAPSHOT_INTS,
  SNAPSHOT_STRIDE,
  SnapEntityFlag,
  SnapField,
} from "@faultline/sim";
import { Quaternion, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { clampHpRatio, HealthBars, hpColorHex, shouldShowHealthBar } from "../src/render/health-bars.ts";
import { EntityInterpolator } from "../src/render/interpolation.ts";

interface FullSnapEntity {
  id: number;
  type: number;
  owner?: number;
  x: number;
  z: number;
  hp: number;
  maxHp: number;
  def?: number;
  flags?: number;
}

function makeFullSnapshot(tick: number, entities: FullSnapEntity[]): Int32Array {
  const s = new Int32Array(SNAPSHOT_INTS);
  s[0] = tick;
  s[1] = entities.length;
  for (let p = 0; p < MAX_PLAYERS; p++) s[4 + p] = 0;
  entities.forEach((e, i) => {
    const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
    s[o + SnapField.Id] = e.id;
    s[o + SnapField.Type] = e.type;
    s[o + SnapField.Owner] = e.owner ?? 0;
    s[o + SnapField.X] = Math.round(e.x * 65536);
    s[o + SnapField.Y] = Math.round(e.z * 65536);
    s[o + SnapField.Hp] = e.hp;
    s[o + SnapField.MaxHp] = e.maxHp;
    s[o + SnapField.Def] = e.def ?? 0;
    s[o + SnapField.Flags] = e.flags ?? 0;
  });
  return s;
}

describe("health-bars pure helpers", () => {
  it("clamps hp ratio to [0, 1] and handles zero/negative maxHp", () => {
    expect(clampHpRatio(50, 100)).toBeCloseTo(0.5);
    expect(clampHpRatio(150, 100)).toBe(1);
    expect(clampHpRatio(-20, 100)).toBe(0);
    expect(clampHpRatio(50, 0)).toBe(0);
    expect(clampHpRatio(50, -10)).toBe(0);
  });

  it("shows bars only when maxHp > 0 and entity is damaged or selected", () => {
    expect(shouldShowHealthBar(100, 100, false)).toBe(false);
    expect(shouldShowHealthBar(100, 100, true)).toBe(true);
    expect(shouldShowHealthBar(99, 100, false)).toBe(true);
    expect(shouldShowHealthBar(0, 0, true)).toBe(false);
    expect(shouldShowHealthBar(50, -1, true)).toBe(false);
  });

  it("maps hp ratios to art-tokens health colors and tints corroded entities acid-lime", () => {
    expect(hpColorHex(1.0)).toBe(UI.healthHigh);
    expect(hpColorHex(0.61)).toBe(UI.healthHigh);
    expect(hpColorHex(0.6)).toBe(UI.healthMid);
    expect(hpColorHex(0.31)).toBe(UI.healthMid);
    expect(hpColorHex(0.3)).toBe(UI.healthLow);
    expect(hpColorHex(0)).toBe(UI.healthLow);
    expect(hpColorHex(0.9, SnapEntityFlag.Corroded)).toBe(FACTIONS.verdant.energy);
    expect(shouldShowHealthBar(100, 100, false, SnapEntityFlag.Corroded)).toBe(true);
  });
});

describe("HealthBars", () => {
  it("renders instanced bars for damaged or selected entities, scaled by type and billboarded", () => {
    const scene = new Scene();
    const bars = new HealthBars(scene, 64);
    const tankDef = UNIT_INDEX.get("vg_hammer_tank") ?? 4;

    const snap = makeFullSnapshot(3, [
      // Healthy & unselected: hidden.
      { id: 1, type: EntityType.Unit, x: 0, z: 0, hp: 240, maxHp: 240 },
      // Damaged infantry: shown.
      { id: 2, type: EntityType.Unit, x: 10, z: 20, hp: 60, maxHp: 240 },
      // Selected full-HP hub: shown widest.
      { id: 3, type: EntityType.Hub, x: 30, z: 40, hp: 4000, maxHp: 4000 },
      // Damaged under-construction building: shown medium, lowered lift.
      { id: 4, type: EntityType.Building, x: 50, z: 60, hp: 400, maxHp: 800, flags: SnapEntityFlag.Building },
      // Damaged tank: shown medium-small.
      { id: 5, type: EntityType.Unit, x: 70, z: 80, hp: 700, maxHp: 900, def: tankDef },
    ]);

    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    const camQuat = new Quaternion();
    bars.update(snap, interp, () => 5, new Set([3]), camQuat);

    expect(bars.visibleCount).toBe(4);
    expect(bars.bgMesh.visible).toBe(true);
    expect(bars.fillMesh.visible).toBe(true);
    expect(bars.bgMesh.count).toBe(4);
    expect(bars.fillMesh.count).toBe(4);

    // Column-major matrix scale X is element 0 for identity rotation.
    const bg = bars.bgMesh.instanceMatrix.array as Float32Array;
    const fill = bars.fillMesh.instanceMatrix.array as Float32Array;
    const unitW = bg[0] as number;
    const hubW = bg[16] as number;
    const bldgW = bg[32] as number;
    const tankW = bg[48] as number;
    expect(hubW).toBeGreaterThan(bldgW);
    expect(bldgW).toBeGreaterThan(tankW);
    expect(tankW).toBeGreaterThan(unitW);

    // Fill width for 25% HP unit is 0.25x its inner bar width (shifted left).
    expect(fill[0] as number).toBeCloseTo(unitW * 0.92 * 0.25, 3);
    expect(fill[12] as number).toBeLessThan(bg[12] as number);
    // Building under construction lifts lower than ground + full height.
    expect(bg[32 + 13] as number).toBeGreaterThan(5);
    expect(bg[32 + 13] as number).toBeLessThan(5 + 3.6);

    // Empty/healthy snapshot hides both meshes.
    const calm = makeFullSnapshot(4, [{ id: 1, type: EntityType.Unit, x: 0, z: 0, hp: 100, maxHp: 100 }]);
    interp.update(calm, calm, 1);
    bars.update(calm, interp, () => 0, new Set(), camQuat);
    expect(bars.visibleCount).toBe(0);
    expect(bars.bgMesh.visible).toBe(false);
    expect(bars.fillMesh.visible).toBe(false);

    bars.dispose();
    expect(scene.children).toHaveLength(0);
  });
});
