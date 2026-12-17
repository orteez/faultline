import { Rng } from "@faultline/fixed";
import { describe, expect, it } from "vitest";
import {
  applySymmetry,
  encodeMap,
  type FaultlineMap,
  IssueCode,
  imageObject,
  inSourceDomain,
  type MapObject,
  SYMMETRIES,
  type Symmetry,
  symmetryCellMismatches,
  symmetryOrder,
  transformPos,
  validateMap,
} from "../src/index.ts";
import { flatMap } from "./helpers.ts";

function noisy(sym: Symmetry, players: 2 | 4 | 6): FaultlineMap {
  const m = flatMap(64, 64, { symmetry: sym, players });
  const rng = new Rng(99);
  for (let i = 0; i < m.heights.length; i++) {
    m.heights[i] = rng.nextRange(0, 8);
    m.terrain[i] = rng.nextRange(0, 5); // never crystal
    m.flags[i] = rng.nextRange(0, 4);
  }
  return m;
}

/** A source-domain point for each symmetry (top-left-ish, away from axes). */
function srcPoint(sym: Symmetry, k: number): { x: number; y: number } {
  const p = sym === "mirror-diag" ? { x: 8 + k, y: 30 + 2 * k } : { x: 8 + 3 * k, y: 10 + 2 * k };
  return p;
}

describe("transformPos", () => {
  it("images form a group: applying the generator `order` times is the identity", () => {
    const m = { width: 64, height: 64 };
    for (const s of SYMMETRIES) {
      const p = { x: 5, y: 17 };
      const k = symmetryOrder(s);
      if (s === "rot-90") {
        let q = p;
        for (let j = 0; j < 4; j++) q = transformPos(m, s, q, 1);
        expect(q).toEqual(p);
        expect(transformPos(m, s, p, 2)).toEqual(transformPos(m, s, transformPos(m, s, p, 1), 1));
      } else if (k === 2) {
        expect(transformPos(m, s, transformPos(m, s, p, 1), 1)).toEqual(p);
      } else {
        expect(transformPos(m, s, p, 1)).toEqual(p);
      }
    }
  });
});

describe("applySymmetry", () => {
  const cases: [Symmetry, 2 | 4 | 6][] = [
    ["mirror-x", 2],
    ["mirror-x", 4],
    ["mirror-x", 6],
    ["mirror-y", 2],
    ["mirror-y", 6],
    ["mirror-diag", 2],
    ["mirror-diag", 4],
    ["rot-180", 2],
    ["rot-180", 4],
    ["rot-90", 4],
    ["rot-90", 2],
  ];
  for (const [sym, players] of cases) {
    it(`${sym} with ${players} players: cells and objects become symmetric, slots remapped`, () => {
      const m = noisy(sym, players);
      const k = symmetryOrder(sym);
      const srcHubs = sym === "rot-90" ? 1 : players / k;
      for (let s = 0; s < srcHubs; s++) {
        const p = srcPoint(sym, s * 3);
        m.objects.push({ kind: "startHub", id: `hub-${s}`, pos: p, slot: s, team: 0 });
      }
      const pp = srcPoint(sym, 2);
      m.objects.push({
        kind: "prop",
        id: "wall",
        pos: { x: pp.x + 1, y: pp.y + 6 },
        prop: "wall",
        hp: 10,
        rotation: 1,
      });
      m.objects.push({ kind: "resourceNode", id: "node", pos: { x: pp.x + 3, y: pp.y + 9 }, supply: 500 });
      // Junk outside the source domain must be replaced.
      const junk = transformPos(m, sym, { x: 6, y: 20 }, 1);
      if (!inSourceDomain(m, sym, junk.x, junk.y)) {
        m.objects.push({ kind: "expansionPad", id: "junk", pos: junk });
      }
      applySymmetry(m);
      expect(symmetryCellMismatches(m).count).toBe(0);
      expect(m.objects.some((o) => o.id === "junk")).toBe(false);
      const slots = m.objects.filter((o) => o.kind === "startHub").map((o) => (o as { slot: number }).slot);
      expect([...slots].sort((a, b) => a - b)).toEqual(Array.from({ length: players }, (_, i) => i));
      const teams = m.objects.filter((o) => o.kind === "startHub").map((o) => (o as { team: number }).team);
      expect(teams.filter((t) => t === 0).length).toBe(players / 2);
      const codes = validateMap(m, { skipFairness: true }).map((i) => i.code);
      expect(codes).not.toContain(IssueCode.SymmetryCells);
      expect(codes).not.toContain(IssueCode.SymmetryObjects);
      expect(codes).not.toContain(IssueCode.HubMissing);
      expect(codes).not.toContain(IssueCode.TeamsUnbalanced);
      // Idempotent: ids are derived from the source ids.
      const once = encodeMap(m);
      applySymmetry(m);
      expect(encodeMap(m)).toEqual(once);
    });
  }

  it("mirror rotations reflect prop facing", () => {
    const m = flatMap(64, 64, { symmetry: "mirror-x" });
    const o: MapObject = { kind: "prop", id: "w", pos: { x: 3, y: 3 }, prop: "wall", hp: 1, rotation: 1 };
    const img = imageObject(m, o, 1);
    expect(img?.pos).toEqual({ x: 60, y: 3 });
    expect(img && img.kind === "prop" ? img.rotation : -1).toBe(3);
  });

  it("with a source region only copies that rectangle", () => {
    const m = flatMap(64, 64, { symmetry: "mirror-x" });
    m.heights[m.width * 5 + 2] = 6; // inside region
    m.heights[m.width * 40 + 2] = 5; // outside region
    m.objects.push({ kind: "expansionPad", id: "pad", pos: { x: 3, y: 6 } });
    applySymmetry(m, { x: 0, y: 0, width: 16, height: 16 });
    expect(m.heights[m.width * 5 + 61]).toBe(6);
    expect(m.heights[m.width * 40 + 61]).toBe(2);
    expect(m.objects.map((o) => o.id).sort()).toEqual(["pad", "pad~1"]);
  });

  it("rejects square-only modes on rectangular maps", () => {
    const m = flatMap(128, 64, { symmetry: "rot-90" });
    expect(() => applySymmetry(m)).toThrow(RangeError);
  });

  it("keeps self-symmetric objects (map centre) once", () => {
    const m = flatMap(64, 64, { symmetry: "rot-180" });
    m.objects.push({ kind: "controlPoint", id: "c", pos: { x: 32, y: 32 }, radius: 4 });
    applySymmetry(m);
    expect(m.objects.map((o) => o.id)).toEqual(["c"]);
  });
});
