import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  type AssetRow,
  categoryOf,
  checkLodChains,
  checkPacks,
  evaluateAsset,
  formatReport,
  loadBudgets,
  runBudget,
} from "../src/budgets.ts";
import { globToRegExp } from "../src/glob.ts";
import { getIO } from "../src/io.ts";
import { MeshBuilder, meshToDocument } from "../src/mesh/builder.ts";
import { box, trs } from "../src/mesh/geometry.ts";
import { encodePng } from "../src/png.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoAssets = join(here, "../../../assets");
const budgets = loadBudgets(join(repoAssets, "budgets.json"));
const unit = budgets.categories.find((c) => c.id === "unit");

const row = (
  file: string,
  lod: number | null,
  triangles: number | null,
  wireBytes = 1000,
  pack = "background",
): AssetRow => ({
  file,
  category: "unit",
  pack,
  lod,
  bytes: wireBytes,
  wireBytes,
  triangles,
  triangleLimit: null,
  teamMask: null,
  maxDim: null,
  status: "ok",
});

describe("globs and categories", () => {
  it("supports **, *, ? and {a,b}", () => {
    expect(globToRegExp("**/units/vanguard_*").test("placeholders/units/vanguard_tank_t2_lod0.glb")).toBe(true);
    expect(globToRegExp("**/units/vanguard_*").test("units/vanguard_x.glb")).toBe(true);
    expect(globToRegExp("units/*.glb").test("units/a/b.glb")).toBe(false);
    expect(globToRegExp("a?.{png,ktx2}").test("ab.ktx2")).toBe(true);
    expect(globToRegExp("a?.{png,ktx2}").test("ab.jpg")).toBe(false);
  });

  it("classifies by path and reads the LOD index from `_lodN`", () => {
    expect(categoryOf("placeholders/units/vanguard_main-tank_t2_lod1.glb", budgets)).toMatchObject({
      cat: { id: "unit" },
      lod: 1,
    });
    expect(categoryOf("buildings/verdant_hub_t1_lod0.glb", budgets).cat?.id).toBe("building");
    expect(categoryOf("placeholders/atlas/verdant_atlas.png", budgets).cat?.id).toBe("atlas");
    expect(categoryOf("random/thing.glb", budgets).cat?.id).toBe("model");
    expect(categoryOf("docs/readme.txt", budgets).cat).toBeNull();
  });
});

describe("per-asset rules", () => {
  const ok = { bytes: 50_000, triangles: 2400, materials: 1, teamMask: 0.4, maxDim: null };

  it("accepts a unit inside every limit", () => {
    expect(evaluateAsset("u_lod0.glb", unit ?? null, 0, ok)).toEqual([]);
  });

  it("flags LOD0 above 3k as error and below 1.5k as warning", () => {
    expect(evaluateAsset("u", unit ?? null, 0, { ...ok, triangles: 3001 })).toMatchObject([{ severity: "error" }]);
    expect(evaluateAsset("u", unit ?? null, 0, { ...ok, triangles: 1200 })).toMatchObject([{ severity: "warn" }]);
    expect(evaluateAsset("u", unit ?? null, 2, { ...ok, triangles: 401 })[0]?.message).toMatch(/LOD2 401 tris > 400/);
    expect(evaluateAsset("u", unit ?? null, 3, ok)[0]?.message).toMatch(/LOD3 not allowed/);
  });

  it("enforces team mask >= 30%, one material, file size and texture size", () => {
    expect(evaluateAsset("u", unit ?? null, 0, { ...ok, teamMask: 0.29 })[0]?.message).toMatch(
      /team mask covers 29.0% < 30%/,
    );
    expect(evaluateAsset("u", unit ?? null, 0, { ...ok, teamMask: null })[0]?.message).toMatch(/no team mask/);
    expect(evaluateAsset("u", unit ?? null, 0, { ...ok, materials: 2 })[0]?.severity).toBe("error");
    expect(evaluateAsset("u", unit ?? null, 0, { ...ok, bytes: 400_001 })[0]?.message).toMatch(/KB > 400 KB/);
    expect(evaluateAsset("u", unit ?? null, 0, { ...ok, maxDim: 1024 })[0]?.message).toMatch(/1024px > 512px/);
  });
});

describe("LOD chains and packs", () => {
  it("requires lod0..lod2 and decreasing triangle counts", () => {
    const f = checkLodChains([row("units/a_b_t1_lod0.glb", 0, 2000), row("units/a_b_t1_lod2.glb", 2, 2100)], budgets);
    expect(f.map((x) => x.message)).toEqual([
      "missing LOD1 (expected 3 LODs)",
      "LOD2 (2100) not lighter than LOD0 (2000)",
    ]);
  });

  it("fails a pack over its size and the first-match / total budgets", () => {
    const big = (mb: number, pack: string) => row(`x/${pack}${mb}`, null, null, mb * 1_000_000, pack);
    const r = checkPacks([big(7.5, "first-match"), big(33, "background")], budgets);
    expect(r.packs.find((p) => p.id === "first-match")?.status).toBe("error");
    expect(r.findings.map((f) => f.file)).toEqual(["pack:first-match", "total:all"]);
    const r2 = checkPacks([big(6, "first-match"), big(1.4, "menu"), big(1.4, "menu")], budgets);
    expect(r2.findings.map((f) => f.file)).toContain("pack:menu");
    expect(r2.findings.map((f) => f.file)).toContain("total:first-match");
  });
});

describe("runBudget (end to end on a scratch assets dir)", () => {
  const root = mkdtempSync(join(tmpdir(), "fl-budget-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function writeBox(rel: string, slot: "team" | "primary"): Promise<void> {
    const b = new MeshBuilder("vanguard");
    for (let i = 0; i < 160; i++) b.add(box(), trs([i, 0, 0]), { slot, flat: true });
    const io = await getIO();
    const glb = await io.writeBinary(meshToDocument(b.build(), { name: rel, atlas: "vanguard" }));
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), glb);
  }

  it("reports missing LODs, low team mask and oversize textures, and exits non-OK", async () => {
    await writeBox("units/vanguard_scout_t1_lod0.glb", "team"); // 1920 tris, 100% team: ok
    await writeBox("units/vanguard_scout_t1_lod1.glb", "primary"); // 1920 > 1200 and 0% team
    mkdirSync(join(root, "atlas"), { recursive: true });
    writeFileSync(join(root, "atlas/vanguard_atlas.png"), encodePng(new Uint8Array(1024 * 4), 1024, 1));
    const r = await runBudget(root, budgets);
    expect(r.ok).toBe(false);
    const msgs = r.findings.filter((f) => f.severity === "error").map((f) => `${f.file}: ${f.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        "units/vanguard_scout_t1_lod1.glb: LOD1 1920 tris > 1200",
        "units/vanguard_scout_t1_lod1.glb: team mask covers 0.0% < 30%",
        "atlas/vanguard_atlas.png: texture 1024px > 512px",
        "units/vanguard_scout_t1_lod*.glb: missing LOD2 (expected 3 LODs)",
      ]),
    );
    const lod0 = r.rows.find((x) => x.file === "units/vanguard_scout_t1_lod0.glb");
    expect(lod0).toMatchObject({ triangles: 1920, status: "ok", pack: "first-match" });
    expect(lod0?.teamMask).toBeCloseTo(1, 5);
    const text = formatReport(r);
    expect(text).toContain("budget: FAILED");
    expect(text).toMatch(/vanguard_scout_t1_lod1\.glb\s+unit\s+first-match\s+1920\/1200/);
  });
});

describe("committed kit", () => {
  it("assets/ passes `fl-assets budget`", async () => {
    const r = await runBudget(repoAssets, budgets);
    expect(r.findings.filter((f) => f.severity === "error")).toEqual([]);
    expect(r.rows.filter((x) => x.category === "unit").length).toBe(18 * 3);
  }, 60_000);
});
