import { UNITS } from "@faultline/content";
import { EntityType, SNAPSHOT_HEADER, SNAPSHOT_STRIDE, SnapField, TerrainType } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import { coverText, unitsInCover } from "../src/ui/cover-hint.ts";

describe("forest cover hint", () => {
  const width = 16;
  const terrain = new Uint8Array(width * width);
  terrain[2 * width + 3] = TerrainType.Forest;

  function snapshot(records: { id: number; type: number; unit: string; x: number; y: number }[]): Int32Array {
    const out = new Int32Array(SNAPSHOT_HEADER + records.length * SNAPSHOT_STRIDE);
    out[1] = records.length;
    records.forEach((r, i) => {
      const o = SNAPSHOT_HEADER + i * SNAPSHOT_STRIDE;
      out[o + SnapField.Id] = r.id;
      out[o + SnapField.Type] = r.type;
      out[o + SnapField.Def] = UNITS.findIndex((u) => u.id === r.unit);
      out[o + SnapField.X] = (r.x * 2 + 1) * 65536;
      out[o + SnapField.Y] = (r.y * 2 + 1) * 65536;
    });
    return out;
  }

  it("counts selected ground units on forest, and no aircraft, structures or others", () => {
    const shown = snapshot([
      { id: 1, type: EntityType.Unit, unit: "vg_rifle_squad", x: 3, y: 2 },
      { id: 2, type: EntityType.Unit, unit: "vg_gunship", x: 3, y: 2 },
      { id: 3, type: EntityType.Unit, unit: "vg_rifle_squad", x: 4, y: 2 },
      { id: 4, type: EntityType.Unit, unit: "vg_rifle_squad", x: 3, y: 2 },
      { id: 5, type: EntityType.Building, unit: "vg_rifle_squad", x: 3, y: 2 },
    ]);
    expect(unitsInCover(shown, new Set([1, 2, 3, 5]), terrain, width)).toBe(1);
    expect(coverText(0)).toBe("");
    expect(coverText(1)).toBe("1 unit in forest cover: −25% weapon damage taken");
  });
});
