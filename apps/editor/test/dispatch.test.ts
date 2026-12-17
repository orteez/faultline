import { CellFlag, type CellPos, createMap, type FaultlineMap, TerrainType } from "@faultline/map";
import { describe, expect, it } from "vitest";
import { defaultMeta } from "../src/editor.ts";
import { StrokeRecorder } from "../src/state/history.ts";
import { mapBrushes } from "../src/tools/brushes.ts";
import {
  type BrushImpl,
  type BrushSettings,
  capStrokeDelta,
  chunksOf,
  dispatchRamp,
  dispatchStamp,
  isStampTool,
  stepRadius,
  stepStrength,
  strokePoints,
} from "../src/tools/dispatch.ts";
import { TOOL_BY_KEY, TOOLS } from "../src/tools/tools.ts";

const settings = (over: Partial<BrushSettings> = {}): BrushSettings => ({
  radius: 2,
  strength: 1,
  terrain: TerrainType.Water,
  flatHeight: 4,
  erase: false,
  ...over,
});

/** Records every call instead of editing; returns the centre cell index as "changed". */
function fake(): { impl: BrushImpl; calls: string[] } {
  const calls: string[] = [];
  const hit =
    (name: string) =>
    (m: FaultlineMap, c: CellPos, r: number, arg: unknown, arg2?: unknown): number[] => {
      calls.push(`${name}(${c.x},${c.y},r${r},${String(arg)}${arg2 === undefined ? "" : `,${String(arg2)}`})`);
      return [c.y * m.width + c.x];
    };
  const impl: BrushImpl = {
    raise: hit("raise"),
    lower: hit("lower"),
    flatten: hit("flatten"),
    smooth: hit("smooth"),
    paint: hit("paint"),
    flag: hit("flag"),
    ramp: (m, a, b, r) => {
      calls.push(`ramp(${a.x},${a.y}->${b.x},${b.y},r${r})`);
      return [a.y * m.width + a.x];
    },
  };
  return { impl, calls };
}

const map = (): FaultlineMap => createMap(defaultMeta(), 64, 64);

describe("tool → brush dispatch", () => {
  it("routes each stamp tool to its brush with the right argument", () => {
    const m = map();
    const s = settings();
    const cases: [Parameters<typeof dispatchStamp>[0], string][] = [
      ["raise", "raise(10,10,r2,1)"],
      ["lower", "lower(10,10,r2,1)"],
      ["flatten", "flatten(10,10,r2,4)"],
      ["smooth", "smooth(10,10,r2,1)"],
      ["paint", `paint(10,10,r2,${TerrainType.Water})`],
      ["bedrock", `flag(10,10,r2,${CellFlag.Bedrock},true)`],
    ];
    for (const [tool, want] of cases) {
      const { impl, calls } = fake();
      expect(dispatchStamp(tool, m, { x: 10, y: 10 }, s, "none", impl)).toEqual([10 * 64 + 10]);
      expect(calls).toEqual([want]);
    }
    const { impl, calls } = fake();
    dispatchStamp("bedrock", m, { x: 1, y: 1 }, settings({ erase: true }), "none", impl);
    expect(calls[0]).toContain(",false)");
  });

  it("non-stamp tools do nothing", () => {
    const { impl, calls } = fake();
    for (const t of ["ramp", "object", "select", "eyedropper"] as const) {
      expect(isStampTool(t)).toBe(false);
      expect(dispatchStamp(t, map(), { x: 1, y: 1 }, settings(), "mirror-x", impl)).toEqual([]);
    }
    expect(calls).toEqual([]);
  });

  it("stamps every symmetric image and snapshots them for undo first", () => {
    const m = map();
    const { impl, calls } = fake();
    const rec = new StrokeRecorder(m);
    const changed = dispatchStamp("raise", m, { x: 10, y: 20 }, settings(), "rot-90", impl, rec);
    expect(calls).toEqual(["raise(10,20,r2,1)", "raise(43,10,r2,1)", "raise(53,43,r2,1)", "raise(20,53,r2,1)"]);
    expect(changed).toEqual([...changed].sort((a, b) => a - b));
    expect(changed).toHaveLength(4);
    expect(rec.touchedCount).toBe(4 * 9 * 9); // (radius + 2) padding on each side
  });

  it("mirrors ramps endpoint-by-endpoint", () => {
    const { impl, calls } = fake();
    dispatchRamp(map(), { x: 4, y: 4 }, { x: 10, y: 4 }, settings({ radius: 1 }), "mirror-x", impl);
    expect(calls).toEqual(["ramp(4,4->10,4,r1)", "ramp(59,4->53,4,r1)"]);
  });

  it("real brushes: a mirrored raise is symmetric and undoable", () => {
    const m = map();
    const rec = new StrokeRecorder(m);
    const changed = dispatchStamp("raise", m, { x: 10, y: 30 }, settings({ strength: 2 }), "mirror-x", mapBrushes, rec);
    expect(changed.length).toBeGreaterThan(0);
    for (const i of changed) {
      const x = i % 64;
      const y = (i - x) / 64;
      expect(m.heights[y * 64 + (63 - x)]).toBe(m.heights[i]);
    }
    rec.revert();
    expect(m.heights.every((h) => h === m.heights[0])).toBe(true);
  });

  it("caps raise/lower to strength per stroke", () => {
    const m = map();
    const rec = new StrokeRecorder(m);
    const h0 = m.heights[0];
    for (let i = 0; i < 4; i++) {
      const changed = dispatchStamp("raise", m, { x: 5, y: 5 }, settings(), "none", mapBrushes, rec);
      capStrokeDelta(m, rec, changed, "raise", 1);
    }
    expect(m.heights[5 * 64 + 5]).toBe(h0 + 1);
  });
});

describe("helpers", () => {
  it("every tool has a unique hotkey matching the spec", () => {
    expect(new Set(TOOLS.map((t) => t.key)).size).toBe(TOOLS.length);
    expect(TOOL_BY_KEY.get("q")).toBe("raise");
    expect(TOOL_BY_KEY.get("e")).toBe("lower");
    expect(TOOL_BY_KEY.get("f")).toBe("flatten");
    expect(TOOL_BY_KEY.get("s")).toBe("smooth");
    expect(TOOL_BY_KEY.get("r")).toBe("ramp");
    expect(TOOL_BY_KEY.get("t")).toBe("paint");
    expect(TOOL_BY_KEY.get("b")).toBe("bedrock");
    expect(TOOL_BY_KEY.get("o")).toBe("object");
    expect(TOOL_BY_KEY.get("v")).toBe("select");
  });

  it("radius / strength steps clamp", () => {
    expect(stepRadius(0, -1)).toBe(0);
    expect(stepRadius(3, 1)).toBe(4);
    expect(stepRadius(32, 1)).toBe(32);
    expect(stepStrength(7, 1)).toBe(7);
    expect(stepStrength(1, -1)).toBe(1);
  });

  it("stroke points leave no gaps and end at the target", () => {
    const pts = strokePoints({ x: 0, y: 0 }, { x: 20, y: 5 }, 2);
    expect(pts[pts.length - 1]).toEqual({ x: 20, y: 5 });
    let prev = { x: 0, y: 0 };
    for (const p of pts) {
      expect(Math.max(Math.abs(p.x - prev.x), Math.abs(p.y - prev.y))).toBeLessThanOrEqual(1);
      prev = p;
    }
  });

  it("chunksOf maps cells to 16×16 chunks", () => {
    expect([...chunksOf([0, 15, 16, 64 * 16], 64)].sort()).toEqual([0, 1, 4]);
  });
});
