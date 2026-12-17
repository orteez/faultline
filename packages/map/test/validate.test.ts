import { describe, expect, it } from "vitest";
import {
  CellFlag,
  cloneMap,
  edgePassable,
  type FaultlineMap,
  fairness,
  IssueCode,
  idx,
  isMapValid,
  type MapObject,
  TerrainType,
  validateMap,
} from "../src/index.ts";
import { errorCodes, flatMap, smallMap } from "./helpers.ts";

function hubs(m: FaultlineMap): Extract<MapObject, { kind: "startHub" }>[] {
  return m.objects.filter((o): o is Extract<MapObject, { kind: "startHub" }> => o.kind === "startHub");
}

describe("validateMap", () => {
  it("passes a generated map with zero errors", () => {
    const issues = validateMap(smallMap());
    expect(errorCodes(issues)).toEqual([]);
    expect(isMapValid(issues)).toBe(true);
  });

  it("issue codes are stable strings", () => {
    expect(IssueCode.HubUnreachable).toBe("HUB_UNREACHABLE");
    expect(IssueCode.BedrockLaneMissing).toBe("BEDROCK_LANE_MISSING");
    expect(IssueCode.ObjectOnWater).toBe("OBJECT_ON_WATER");
    expect(IssueCode.SymmetryCells).toBe("SYMMETRY_CELL_MISMATCH");
    const codes = Object.values(IssueCode);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("checks sizes, grid lengths and value ranges", () => {
    const m = flatMap();
    m.width = 70;
    expect(errorCodes(validateMap(m))).toContain(IssueCode.SizeInvalid);
    const g = flatMap();
    g.heights = new Uint8Array(10);
    expect(errorCodes(validateMap(g))).toContain(IssueCode.GridLength);
    const r = flatMap();
    r.heights[5] = 9;
    r.terrain[6] = 42;
    r.flags[7] = 0x80;
    const codes = errorCodes(validateMap(r));
    expect(codes).toContain(IssueCode.HeightRange);
    expect(codes).toContain(IssueCode.TerrainInvalid);
    expect(codes).toContain(IssueCode.FlagInvalid);
  });

  it("checks meta", () => {
    const m = flatMap(64, 64, { id: "Not Kebab", name: " ", biome: "moon" as never, disasterPool: ["nope" as never] });
    const codes = errorCodes(validateMap(m));
    expect(codes).toEqual(
      expect.arrayContaining(["META_ID_INVALID", "META_NAME_EMPTY", "META_BIOME_INVALID", "DISASTER_UNKNOWN"]),
    );
  });

  it("requires exactly one startHub per slot", () => {
    const m = smallMap();
    const [h0] = hubs(m);
    const missing = cloneMap(m);
    missing.objects = missing.objects.filter((o) => o.id !== h0.id);
    expect(errorCodes(validateMap(missing))).toContain(IssueCode.HubMissing);
    const dup = cloneMap(m);
    dup.objects.push({ ...h0, id: "hub-dup", pos: { x: h0.pos.x, y: h0.pos.y + 1 } });
    expect(errorCodes(validateMap(dup))).toContain(IssueCode.HubDuplicateSlot);
    const badSlot = cloneMap(m);
    for (const o of badSlot.objects) if (o.kind === "startHub" && o.id === h0.id) o.slot = 5;
    expect(errorCodes(validateMap(badSlot))).toContain(IssueCode.HubSlotInvalid);
  });

  it("reports duplicate ids, out-of-bounds and bad fields", () => {
    const m = smallMap();
    m.objects.push({ kind: "expansionPad", id: m.objects[0].id, pos: { x: 1, y: 1 } });
    m.objects.push({ kind: "expansionPad", id: "oob", pos: { x: -1, y: 4 } });
    m.objects.push({ kind: "resourceNode", id: "neg", pos: { x: 2, y: 2 }, supply: -5 });
    const codes = errorCodes(validateMap(m));
    expect(codes).toEqual(
      expect.arrayContaining([IssueCode.ObjectIdDuplicate, IssueCode.ObjectOutOfBounds, IssueCode.ObjectField]),
    );
  });

  it("forbids objects on water (bridges excepted)", () => {
    const m = smallMap();
    const water = m.terrain.indexOf(TerrainType.Water);
    expect(water).toBeGreaterThanOrEqual(0);
    const pos = { x: water % m.width, y: (water / m.width) | 0 };
    const w = cloneMap(m);
    w.objects.push({ kind: "resourceNode", id: "wet", pos, supply: 100 });
    const issues = validateMap(w, { skipFairness: true });
    expect(issues.some((i) => i.code === IssueCode.ObjectOnWater && i.objectId === "wet")).toBe(true);
    const b = cloneMap(m);
    b.objects.push({ kind: "prop", id: "br", pos, prop: "bridge", hp: 100 });
    expect(validateMap(b, { skipFairness: true }).some((i) => i.code === IssueCode.ObjectOnWater)).toBe(false);
  });

  it("detects a walled-in hub using the sim passability rule", () => {
    const m = smallMap();
    const [h] = hubs(m);
    // Ring of crystal around the hub (blocking terrain).
    for (let y = h.pos.y - 12; y <= h.pos.y + 12; y++) {
      for (let x = h.pos.x - 12; x <= h.pos.x + 12; x++) {
        const edge = Math.max(Math.abs(x - h.pos.x), Math.abs(y - h.pos.y)) >= 11;
        if (edge && x >= 0 && y >= 0 && x < m.width && y < m.height) m.terrain[idx(m, x, y)] = TerrainType.Crystal;
      }
    }
    const codes = errorCodes(validateMap(m));
    expect(codes).toContain(IssueCode.HubUnreachable);
  });

  it("requires a bedrock lane hub → enemy hub", () => {
    const m = smallMap();
    for (let i = 0; i < m.flags.length; i++) m.flags[i] &= ~CellFlag.Bedrock;
    expect(errorCodes(validateMap(m))).toContain(IssueCode.BedrockLaneMissing);
  });

  it("checks declared symmetry for cells and objects", () => {
    const m = smallMap();
    m.heights[idx(m, 2, 2)] = (m.heights[idx(m, 2, 2)] + 3) & 7;
    expect(errorCodes(validateMap(m))).toContain(IssueCode.SymmetryCells);
    const o = smallMap();
    o.objects.push({ kind: "expansionPad", id: "lonely", pos: { x: 20, y: 30 } });
    expect(errorCodes(validateMap(o))).toContain(IssueCode.SymmetryObjects);
    const sq = flatMap(128, 64, { symmetry: "rot-90" });
    expect(errorCodes(validateMap(sq))).toContain(IssueCode.SymmetryNeedsSquare);
  });

  it("keeps disaster zones away from hubs", () => {
    const m = smallMap();
    const [h] = hubs(m);
    m.objects.push({ kind: "disasterZone", id: "dz", pos: { ...h.pos }, radius: 6, disasters: ["flash_flood"] });
    expect(errorCodes(validateMap(m))).toContain(IssueCode.DisasterZoneNearHub);
  });

  it("FAIRNESS_LOW is an error only for ranked maps", () => {
    const m = smallMap();
    const [h] = hubs(m);
    m.objects.push({ kind: "resourceNode", id: "bonus", pos: { x: h.pos.x, y: h.pos.y + 2 }, supply: 20000 });
    m.meta.symmetry = "none";
    const casual = validateMap(m);
    expect(casual.find((i) => i.code === IssueCode.FairnessLow)?.severity).toBe("warning");
    m.meta.tags = ["ranked"];
    expect(errorCodes(validateMap(m))).toContain(IssueCode.FairnessLow);
  });
});

describe("passability (same rule as @faultline/sim)", () => {
  it("|dh| ≤ 1 passes, 2 needs a Ramp, crystal blocks", () => {
    const m = flatMap();
    const a = idx(m, 5, 5);
    const b = idx(m, 6, 5);
    m.heights[a] = 2;
    m.heights[b] = 3;
    expect(edgePassable(m, a, b)).toBe(true);
    m.heights[b] = 4;
    expect(edgePassable(m, a, b)).toBe(false);
    m.flags[b] = CellFlag.Ramp;
    expect(edgePassable(m, a, b)).toBe(true);
    m.heights[b] = 5;
    expect(edgePassable(m, a, b)).toBe(false);
    m.heights[b] = 2;
    m.terrain[b] = TerrainType.Crystal;
    expect(edgePassable(m, a, b)).toBe(false);
  });
});

describe("fairness", () => {
  it("scores symmetric maps 1 and reports every slot", () => {
    const f = fairness(smallMap());
    expect(f.score).toBe(1);
    expect(f.perSlot.map((s) => s.slot)).toEqual([0, 1]);
    for (const s of f.perSlot) {
      expect(s.pathToEnemy).toBeGreaterThan(0);
      expect(s.nearbySupply).toBeGreaterThan(0);
    }
  });

  it("drops when one side gets more supply, and is 0 when hubs are cut off", () => {
    const m = smallMap();
    const [h] = hubs(m);
    m.objects.push({ kind: "resourceNode", id: "bonus", pos: { x: h.pos.x, y: h.pos.y + 2 }, supply: 6000 });
    expect(fairness(m).score).toBeLessThan(0.95);
    const cut = smallMap();
    for (let y = 0; y < cut.height; y++)
      for (let x = 62; x < 66; x++) cut.terrain[idx(cut, x, y)] = TerrainType.Crystal;
    expect(fairness(cut).score).toBe(0);
  });
});
