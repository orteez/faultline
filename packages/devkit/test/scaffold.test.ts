import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { loadContentFrom } from "../src/content/load.ts";
import { insertIntoArray, ScaffoldError, scaffold, TODO_MARK, toTs } from "../src/content/scaffold.ts";
import { CONTENT_SRC, captureIo, snapshotDir, tempContent } from "./helpers.ts";

describe("fl new (scaffold)", () => {
  let realBefore: Record<string, string>;
  let tmp: { dir: string; cleanup(): void } | undefined;
  beforeAll(() => {
    realBefore = snapshotDir(CONTENT_SRC);
  });
  afterEach(() => {
    tmp?.cleanup();
    tmp = undefined;
    // The real content package must never be modified by tests.
    expect(snapshotDir(CONTENT_SRC)).toEqual(realBefore);
  });

  it.each([
    ["unit", "vg_test_walker", "units.ts"],
    ["building", "test_silo", "buildings.ts"],
    ["disaster", "test_quake", "disasters.ts"],
  ] as const)("scaffolds a %s that loads and validates cleanly", async (kind, id, file) => {
    tmp = tempContent();
    const res = await scaffold(kind, id, { contentDir: tmp.dir });
    expect(res.ids).toEqual([id]);
    expect(res.newProblems).toEqual([]);
    const src = readFileSync(join(tmp.dir, file), "utf8");
    expect(src).toContain(`id: "${id}"`);
    expect(src).toContain(TODO_MARK);
    const c = await loadContentFrom(tmp.dir);
    expect(c.validate(c.CONTENT)).toEqual([]);
    expect([...c.UNITS, ...c.BUILDINGS, ...c.DISASTERS].some((x) => x.id === id)).toBe(true);
  });

  it("scaffolds a leader with 3 powers + ultimate (validator flags only the roster size)", async () => {
    tmp = tempContent();
    const res = await scaffold("leader", "zed", { contentDir: tmp.dir, faction: "verdant" });
    expect(res.ids).toEqual(["zed", "zed_power1", "zed_power2", "zed_power3", "zed_ultimate"]);
    expect(res.newProblems.every((p) => p.includes("leaders"))).toBe(true);
    const c = await loadContentFrom(tmp.dir);
    const leader = c.LEADERS.find((l) => l.id === "zed");
    expect(leader?.powers).toEqual(["zed_power1", "zed_power2", "zed_power3"]);
    expect(c.POWERS.filter((p) => p.leader === "zed").map((p) => p.slot)).toEqual([0, 1, 2, 3]);
  });

  it("scaffolds a power for an existing leader", async () => {
    tmp = tempContent();
    const before = await loadContentFrom(tmp.dir);
    const leader = before.LEADERS[0].id;
    const res = await scaffold("power", "test_zap", { contentDir: tmp.dir, leader, slot: 1 });
    expect(res.newProblems).toEqual([]);
    const c = await loadContentFrom(tmp.dir);
    expect(c.POWERS.find((p) => p.id === "test_zap")?.leader).toBe(leader);
  });

  it("refuses duplicates and leaves files untouched", async () => {
    tmp = tempContent();
    const c = await loadContentFrom(tmp.dir);
    const before = snapshotDir(tmp.dir);
    await expect(scaffold("unit", c.UNITS[0].id, { contentDir: tmp.dir })).rejects.toThrow(/already exists/);
    await expect(scaffold("building", c.LEADERS[0].id, { contentDir: tmp.dir })).rejects.toThrow(ScaffoldError);
    expect(snapshotDir(tmp.dir)).toEqual(before);
  });

  it("rejects bad ids, kinds and options", async () => {
    tmp = tempContent();
    await expect(scaffold("unit", "Bad-Id", { contentDir: tmp.dir })).rejects.toThrow(/snake_case/);
    await expect(scaffold("power", "p_x", { contentDir: tmp.dir })).rejects.toThrow(/--leader/);
    await expect(scaffold("power", "p_x", { contentDir: tmp.dir, leader: "nobody" })).rejects.toThrow(/unknown leader/);
    await expect(scaffold("unit", "u_x", { contentDir: tmp.dir, role: "wizard" as never })).rejects.toThrow(/role/);
  });

  it("--dry-run writes nothing", async () => {
    tmp = tempContent();
    const before = snapshotDir(tmp.dir);
    const res = await scaffold("unit", "vg_dry", { contentDir: tmp.dir, dryRun: true });
    expect(Object.values(res.snippets)[0]).toContain('id: "vg_dry"');
    expect(snapshotDir(tmp.dir)).toEqual(before);
  });

  it("CLI prints validation result and next steps; second run refuses", async () => {
    tmp = tempContent();
    const io = captureIo();
    expect(await main(["new", "unit", "vg_cli_unit", "--content-dir", tmp.dir, "--role", "mainTank"], io)).toBe(0);
    expect(io.text()).toMatch(/Content validation: OK/);
    expect(io.text()).toMatch(/Next steps:/);
    const io2 = captureIo();
    expect(await main(["new", "unit", "vg_cli_unit", "--content-dir", tmp.dir], io2)).toBe(1);
    expect(io2.text()).toMatch(/already exists/);
  });

  it("toTs prints tick fields with the s() helper and inlines short objects", () => {
    expect(toTs({ buildTicks: 160, shape: { kind: "circle", radiusM: 8 } }, 1, true)).toBe(
      '{\n    buildTicks: s(8),\n    shape: { kind: "circle", radiusM: 8 },\n  }',
    );
    expect(() => insertIntoArray("const X = 1;", "UNITS", [])).toThrow(ScaffoldError);
  });
});
