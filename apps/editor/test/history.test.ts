import { createMap, type FaultlineMap } from "@faultline/map";
import { describe, expect, it } from "vitest";
import { defaultMeta } from "../src/editor.ts";
import { applyCellDiff, entryBytes, History, packCell, StrokeRecorder } from "../src/state/history.ts";

function flat(): FaultlineMap {
  return createMap(defaultMeta(), 64, 64);
}

describe("StrokeRecorder", () => {
  it("records only cells that really changed, once per stroke", () => {
    const m = flat();
    const rec = new StrokeRecorder(m);
    rec.touchRect(0, 0, 3, 3);
    const h0 = m.heights[0];
    m.heights[0] = h0 + 1;
    rec.touchRect(0, 0, 3, 3); // second stamp over the same area must keep the original
    m.heights[0] = h0 + 2;
    m.terrain[5] = 2;
    m.terrain[5] = m.terrain[6]; // changed and changed back → not in the diff
    const d = rec.finish();
    expect(d).not.toBeNull();
    expect(Array.from(d?.idx ?? [])).toEqual([0]);
    expect((d?.before[0] ?? 0) & 0xff).toBe(h0);
    expect((d?.after[0] ?? 0) & 0xff).toBe(h0 + 2);
  });

  it("returns null when nothing changed and revert() restores originals", () => {
    const m = flat();
    const rec = new StrokeRecorder(m);
    expect(rec.finish()).toBeNull();
    rec.touch([10, 11]);
    const before = [packCell(m, 10), packCell(m, 11)];
    m.heights[10] = 7;
    m.flags[11] = 1;
    expect(rec.revert().sort()).toEqual([10, 11]);
    expect([packCell(m, 10), packCell(m, 11)]).toEqual(before);
  });

  it("clamps touchRect to the map", () => {
    const m = flat();
    const rec = new StrokeRecorder(m);
    rec.touchRect(-5, -5, 1, 1);
    expect(rec.touchedCount).toBe(4);
  });
});

describe("History", () => {
  it("undo/redo round-trips a cell diff", () => {
    const m = flat();
    const hist = new History();
    const rec = new StrokeRecorder(m);
    rec.touchRect(0, 0, 1, 0);
    m.heights[0] = 5;
    m.heights[1] = 6;
    hist.push({ label: "Raise", cells: rec.finish() ?? undefined });
    expect(hist.canUndo).toBe(true);
    const e = hist.undo();
    expect(e?.label).toBe("Raise");
    if (e?.cells) applyCellDiff(m, e.cells, "undo");
    expect([m.heights[0], m.heights[1]]).toEqual([2, 2]);
    expect(hist.canRedo).toBe(true);
    const r = hist.redo();
    if (r?.cells) applyCellDiff(m, r.cells, "redo");
    expect([m.heights[0], m.heights[1]]).toEqual([5, 6]);
  });

  it("a new push clears the redo stack and bumps the revision", () => {
    const hist = new History();
    const meta = defaultMeta();
    hist.push({ label: "a", meta: { before: meta, after: { ...meta, name: "a" } } });
    hist.push({ label: "b", meta: { before: meta, after: { ...meta, name: "b" } } });
    const rev = hist.revision;
    hist.undo();
    expect(hist.canRedo).toBe(true);
    hist.push({ label: "c", meta: { before: meta, after: { ...meta, name: "c" } } });
    expect(hist.canRedo).toBe(false);
    expect(hist.undoLabel).toBe("c");
    expect(hist.revision).toBeGreaterThan(rev);
    expect(hist.depth).toBe(2);
  });

  it("ignores empty entries", () => {
    const hist = new History();
    hist.push({ label: "noop" });
    expect(hist.canUndo).toBe(false);
  });

  it("drops the oldest entries past the memory budget but keeps the newest", () => {
    const meta = defaultMeta();
    const e = { label: "e0", meta: { before: meta, after: meta } };
    const hist = new History(entryBytes(e) * 3);
    for (let i = 0; i < 10; i++) hist.push({ ...e, label: `e${i}` });
    expect(hist.depth).toBe(3);
    expect(hist.undoLabel).toBe("e9");
    expect(hist.usedBytes).toBeLessThanOrEqual(hist.budgetBytes);
  });
});
