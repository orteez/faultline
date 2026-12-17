import { ATLAS_SIZE, rasterizeAtlas } from "@faultline/art-tokens";
import { describe, expect, it } from "vitest";
import { BUILDINGS } from "../src/mesh/buildings.ts";
import { UNITS, unitFileBase } from "../src/mesh/units.ts";
import { BUILDING_LODS, fitLod, TEAM_MASK_MIN, UNIT_LODS } from "../src/placeholders.ts";
import { decodePng } from "../src/png.ts";
import { atlasPng, strataPixels, vfxSwatchPixels } from "../src/textures.ts";

describe("placeholder units", () => {
  it("cover every GDD role for both factions with faction_role_tier names", () => {
    const roles = new Set(UNITS.map((u) => u.role));
    expect(roles.size).toBe(9);
    for (const f of ["vanguard", "verdant"] as const) expect(UNITS.filter((u) => u.faction === f)).toHaveLength(9);
    expect(unitFileBase(UNITS[2] as (typeof UNITS)[number])).toBe("vanguard_terraformer_t1");
    for (const u of UNITS) expect(unitFileBase(u)).toMatch(/^[a-z]+_[a-z-]+_t[1-3]$/);
  });

  for (const u of UNITS) {
    it(`${u.contentId}: 3 LODs within triangle budget, team mask >= 30%`, () => {
      let prev = Number.POSITIVE_INFINITY;
      UNIT_LODS.forEach((t, lod) => {
        const mesh = fitLod(u.build, u.faction, lod, t).builder.build();
        expect(mesh.triangles).toBeLessThanOrEqual(t.max);
        if (t.min) expect(mesh.triangles).toBeGreaterThanOrEqual(t.min);
        expect(mesh.triangles).toBeLessThan(prev);
        expect(mesh.teamCoverage).toBeGreaterThanOrEqual(TEAM_MASK_MIN);
        prev = mesh.triangles;
      });
    });
  }

  it("buildings fit their LOD0 budget with team mask >= 30% for both factions", () => {
    for (const f of ["vanguard", "verdant"] as const) {
      for (const b of BUILDINGS) {
        const mesh = fitLod(b.build, f, 0, BUILDING_LODS[0] as (typeof BUILDING_LODS)[number]).builder.build();
        expect(mesh.triangles, `${f} ${b.contentId}`).toBeLessThanOrEqual(6000);
        expect(mesh.teamCoverage, `${f} ${b.contentId}`).toBeGreaterThanOrEqual(TEAM_MASK_MIN);
      }
    }
  });
});

describe("token textures", () => {
  it("atlas PNG decodes to exactly the token rasterization (alpha = team mask)", () => {
    const dec = decodePng(atlasPng("verdant"));
    expect(dec.width).toBe(ATLAS_SIZE);
    expect(dec.rgba).toEqual(rasterizeAtlas("verdant"));
  });

  it("strata texture has 8 bands plus a swatch row; VFX sheet has one row per leader", () => {
    expect(strataPixels("canyon")).toMatchObject({ width: 256, height: 288 });
    expect(vfxSwatchPixels()).toMatchObject({ width: 512, height: 384 });
  });
});
