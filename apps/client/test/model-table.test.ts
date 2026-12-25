import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BUILDINGS, UNITS } from "@faultline/content";
import { EntityType } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import {
  BUILDING_MODELS,
  CROWD_LOD1,
  CROWD_LOD2,
  FACTION_BY_INDEX,
  LOD_COUNT,
  lodFor,
  type ModelSpec,
  modelFor,
  UNIT_MODELS,
} from "../src/render/model-table.ts";

const ASSETS = resolve(import.meta.dirname, "../../../assets/placeholders");
const catalog = JSON.parse(readFileSync(resolve(ASSETS, "catalog.json"), "utf8")) as {
  models: { contentId: string; kind: string; faction: string; lods: { file: string }[] }[];
};

const lodFiles = (spec: ModelSpec) => Array.from({ length: LOD_COUNT }, (_, l) => `${spec.file}_lod${l}.glb`);

/** The files the asset catalog lists for a content id in a faction. */
function cataloged(id: string, faction: string): string[] | undefined {
  return catalog.models.find((m) => m.contentId === id && m.faction === faction)?.lods.map((l) => l.file);
}

describe("model table", () => {
  it("has an entry for every unit def, matching the asset catalog", () => {
    expect(Object.keys(UNIT_MODELS).sort()).toEqual(UNITS.map((u) => u.id).sort());
    for (const u of UNITS) {
      const spec = UNIT_MODELS[u.id];
      expect(spec, u.id).toBeTruthy();
      expect(spec?.faction, u.id).toBe(u.faction);
      expect(lodFiles(spec as ModelSpec), u.id).toEqual(cataloged(u.id, u.faction));
    }
  });

  it("has an entry for every building def of both factions, null only where no model exists", () => {
    for (const faction of FACTION_BY_INDEX) {
      expect(Object.keys(BUILDING_MODELS[faction]).sort()).toEqual(BUILDINGS.map((b) => b.id).sort());
      for (const b of BUILDINGS) {
        const spec = BUILDING_MODELS[faction][b.id];
        const files = cataloged(b.id, faction);
        if (!files) {
          expect(spec, `${faction} ${b.id}`).toBeNull();
          continue;
        }
        expect(lodFiles(spec as ModelSpec), `${faction} ${b.id}`).toEqual(files);
        for (const f of files) expect(existsSync(resolve(ASSETS, f)), f).toBe(true);
      }
    }
  });

  it("finds a record's model by type, def and owner faction", () => {
    const hub = BUILDINGS.findIndex((b) => b.id === "hub");
    const beetle = UNITS.findIndex((u) => u.id === "vd_burrow_beetle");
    expect(modelFor(EntityType.Hub, hub, 1)?.file).toBe("buildings/verdant_hub_t1");
    expect(modelFor(EntityType.Building, hub, 0)?.file).toBe("buildings/vanguard_hub_t1");
    // A unit's faction is its def's, whoever owns it.
    expect(modelFor(EntityType.Dozer, beetle, 0)?.file).toBe("units/verdant_terraformer_t1");
    expect(modelFor(EntityType.Hub, hub, -1)).toBeNull();
    expect(modelFor(EntityType.Unit, UNITS.length, 0)).toBeNull();
    expect(
      modelFor(
        EntityType.Building,
        BUILDINGS.findIndex((b) => b.id === "tunnel"),
        0,
      ),
    ).toBeNull();
  });

  it("picks a coarser LOD when zoomed out or crowded", () => {
    expect([lodFor(45, 10), lodFor(95, 10), lodFor(190, 10)]).toEqual([0, 1, 2]);
    expect(lodFor(45, CROWD_LOD1 + 1)).toBe(1);
    expect(lodFor(45, CROWD_LOD2 + 1)).toBe(2);
    expect(lodFor(190, 1)).toBe(2);
  });
});
