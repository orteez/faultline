import { TEAM_COLORS } from "@faultline/art-tokens";
import { BUILDINGS } from "@faultline/content";
import { EntityType, SNAPSHOT_HEADER, SNAPSHOT_INTS, SnapField } from "@faultline/sim";
import { Color, PerspectiveCamera, Scene } from "three/webgpu";
import { describe, expect, it } from "vitest";
import { EntityInterpolator } from "../src/render/interpolation.ts";
import { UNIT_SHAPES, UnitsRenderer } from "../src/render/units-renderer.ts";
import { BOUNTY_MS, BountyPopups } from "../src/ui/bounty-popups.ts";

describe("bounty popups", () => {
  const camera = new PerspectiveCamera();

  it("add up payments made at one spot and go away", () => {
    const popups = new BountyPopups();
    popups.add(10, 0, 10, 25, 0);
    popups.add(12, 0, 10, 50, 200);
    popups.add(60, 0, 10, 25, 200);
    expect(popups.live.map((p) => p.amount)).toEqual([75, 25]);
    popups.update(200 + BOUNTY_MS, camera, false);
    expect(popups.live).toEqual([]);
  });
});

describe("a crystal core on screen", () => {
  it("is drawn as crystal in no team's colour", () => {
    const units = new UnitsRenderer(new Scene());
    const snap = new Int32Array(SNAPSHOT_INTS);
    snap[1] = 1;
    const o = SNAPSHOT_HEADER;
    snap[o + SnapField.Id] = 1;
    snap[o + SnapField.Type] = EntityType.Building;
    snap[o + SnapField.Def] = BUILDINGS.findIndex((b) => b.id === "crystal_core");
    snap[o + SnapField.Owner] = 255;
    const interp = new EntityInterpolator();
    interp.update(snap, snap, 1);
    units.update(snap, interp, () => 0);
    const mesh = units.meshes[UNIT_SHAPES.findIndex((s) => s.archetype === "crystal")];
    expect(mesh?.count).toBe(1);
    const rgb = [...((mesh?.instanceColor?.array as Float32Array) ?? [])].slice(0, 3);
    for (const hex of TEAM_COLORS.default) {
      const team = new Color(hex).toArray();
      expect(rgb.some((v, i) => Math.abs(v - (team[i] as number)) > 0.05)).toBe(true);
    }
    units.dispose();
  });
});
