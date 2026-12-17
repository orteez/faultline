import * as content from "@faultline/content";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { diffContent, flatten, renderDiff } from "../src/content/diff.ts";
import { EMPTY_CONTENT, loadContentFrom } from "../src/content/load.ts";
import { scaffold } from "../src/content/scaffold.ts";
import { contentTable, TABLE_NAMES } from "../src/content/tables.ts";
import { renderTable } from "../src/table.ts";
import { captureIo, tempContent } from "./helpers.ts";

describe("content tables", () => {
  it.each(TABLE_NAMES)("%s renders in every format", (name) => {
    const t = contentTable(content, name);
    expect(t.rows.length).toBeGreaterThan(0);
    for (const row of t.rows) expect(row).toHaveLength(t.columns.length);
    expect(renderTable(t, "md")).toMatch(/^\|---/m);
    expect(renderTable(t, "csv").split("\n")[0]).toBe(t.columns.join(","));
    expect(JSON.parse(renderTable(t, "json"))).toHaveLength(t.rows.length);
  });

  it("csv escapes quotes, commas and newlines", () => {
    expect(renderTable({ columns: ["a"], rows: [['x,"y"\nz']] }, "csv")).toBe('a\n"x,""y""\nz"');
  });

  it("CLI: --csv, --md, --only", async () => {
    const io = captureIo();
    expect(await main(["content", "table", "--only", "units", "--csv"], io)).toBe(0);
    expect(io.stdout.join("\n").split("\n")[0]).toMatch(/^id,faction,role/);
    const io2 = captureIo();
    expect(await main(["content", "table", "--md"], io2)).toBe(0);
    expect(io2.text()).toContain("### Leaders");
    expect(io2.text()).toContain("### Damage matrix");
    expect(await main(["content", "table", "--only", "nope"], captureIo())).toBe(2);
  });

  it("CLI: content validate passes on the real content", async () => {
    const io = captureIo();
    expect(await main(["content", "validate"], io)).toBe(0);
    expect(io.text()).toMatch(/content OK/);
  });
});

describe("content diff", () => {
  it("reports added entries and the CONTENT_VERSION change", async () => {
    const tmp = tempContent();
    try {
      const before = await loadContentFrom(tmp.dir);
      await scaffold("unit", "vg_diff_unit", { contentDir: tmp.dir });
      const after = await loadContentFrom(tmp.dir);
      const d = diffContent(before, after);
      expect(d.versionChanged).toBe(true);
      expect(d.changes).toEqual([{ table: "units", id: "vg_diff_unit", kind: "added", fields: [] }]);
      expect(renderDiff(d, false, "HEAD")).toContain("+ units/vg_diff_unit");
      expect(renderDiff(d, true, "HEAD")).toContain("| units | vg_diff_unit | added |");
    } finally {
      tmp.cleanup();
    }
  });

  it("reports field-level changes", () => {
    const u = content.UNITS[0];
    const after = { ...content, UNITS: [{ ...u, hp: u.hp + 10 }, ...content.UNITS.slice(1)], CONTENT_VERSION: 1 };
    const d = diffContent(content, after as never);
    expect(d.changes).toEqual([
      { table: "units", id: u.id, kind: "changed", fields: [["hp", String(u.hp), String(u.hp + 10)]] },
    ]);
  });

  it("identical content → no changes; empty base → everything added", () => {
    expect(diffContent(content, content).changes).toEqual([]);
    const d = diffContent(EMPTY_CONTENT, content);
    expect(d.changes.filter((c) => c.table === "units")).toHaveLength(content.UNITS.length);
  });

  it("flatten produces sorted leaf paths", () => {
    expect([...flatten({ b: [1, { c: 2 }], a: "x" })]).toEqual([
      ["a", '"x"'],
      ["b[0]", "1"],
      ["b[1].c", "2"],
    ]);
  });

  it("CLI: diff against HEAD runs", async () => {
    const io = captureIo();
    expect(await main(["content", "diff", "HEAD"], io)).toBe(0);
    expect(io.text()).toMatch(/CONTENT_VERSION 0x[0-9a-f]{8} → 0x[0-9a-f]{8}/);
  });
});
