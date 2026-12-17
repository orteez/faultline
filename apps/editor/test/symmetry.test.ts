import { createMap, type MapObject, type Symmetry, symmetryOrder, transformPos } from "@faultline/map";
import { describe, expect, it } from "vitest";
import { defaultMeta } from "../src/editor.ts";
import {
  findPartners,
  ghostPoints,
  imageCell,
  imageCells,
  imageCount,
  imagePoint,
  mirrorObject,
  remapSlot,
  SYMMETRIES,
} from "../src/tools/symmetry.ts";

const D = { width: 128, height: 128 };
const R = { width: 160, height: 96 };

describe("symmetry images", () => {
  it("image counts match the package's symmetry order", () => {
    for (const s of SYMMETRIES) expect(imageCount(s)).toBe(symmetryOrder(s));
  });

  it("cell images agree with @faultline/map transformPos (live edits == applySymmetry)", () => {
    for (const s of SYMMETRIES) {
      const dims = s === "mirror-diag" || s === "rot-90" ? D : R;
      for (const p of [
        { x: 0, y: 0 },
        { x: 5, y: 17 },
        { x: 40, y: 3 },
        { x: dims.width - 1, y: dims.height - 1 },
      ]) {
        for (let k = 0; k < imageCount(s); k++) expect(imageCell(s, k, p, dims)).toEqual(transformPos(dims, s, p, k));
      }
    }
  });

  it("ghost cursors for continuous points", () => {
    expect(ghostPoints("none", 10.5, 20.25, D)).toEqual([{ x: 10.5, y: 20.25 }]);
    expect(ghostPoints("mirror-x", 10.5, 20.25, D)).toEqual([
      { x: 10.5, y: 20.25 },
      { x: 117.5, y: 20.25 },
    ]);
    expect(ghostPoints("mirror-y", 10, 20, R)[1]).toEqual({ x: 10, y: 76 });
    expect(ghostPoints("mirror-diag", 10, 20, D)[1]).toEqual({ x: 20, y: 10 });
    expect(ghostPoints("rot-180", 10, 20, R)[1]).toEqual({ x: 150, y: 76 });
    const r = ghostPoints("rot-90", 10, 20, D);
    expect(r).toEqual([
      { x: 10, y: 20 },
      { x: 108, y: 10 },
      { x: 118, y: 108 },
      { x: 20, y: 118 },
    ]);
  });

  it("applying every image of rot-90 four times returns home", () => {
    let p = { x: 13.25, y: 77.5 };
    for (let i = 0; i < 4; i++) p = imagePoint("rot-90", 1, p.x, p.y, D);
    expect(p).toEqual({ x: 13.25, y: 77.5 });
  });

  it("stamps on the mirror line merge into one centre", () => {
    expect(imageCells("mirror-x", { x: 63, y: 10 }, D, 2)).toHaveLength(1);
    expect(imageCells("mirror-x", { x: 20, y: 10 }, D, 2)).toHaveLength(2);
    expect(imageCells("rot-90", { x: 64, y: 64 }, D, 2)).toHaveLength(1);
  });
});

describe("object mirroring + slot remapping", () => {
  const hub: MapObject = { kind: "startHub", id: "hub-1", pos: { x: 12, y: 20 }, slot: 0, team: 0 };

  it("remaps slots like applySymmetry", () => {
    expect(remapSlot(0, 1, "mirror-x", 2)).toBe(1);
    expect(remapSlot(1, 1, "rot-180", 4)).toBe(3);
    expect([0, 1, 2, 3].map((k) => remapSlot(0, k, "rot-90", 4))).toEqual([0, 1, 2, 3]);
    expect(remapSlot(0, 1, "rot-90", 2)).toBe(-1); // odd quarter turn carries no hub on a 2-player map
    expect(remapSlot(0, 2, "rot-90", 2)).toBe(1);
  });

  it("mirrors a hub onto the enemy slot/team", () => {
    const img = mirrorObject(hub, 1, "mirror-x", D, 2, 2, "hub-1~1");
    expect(img).toEqual({ kind: "startHub", id: "hub-1~1", pos: { x: 115, y: 20 }, slot: 1, team: 1 });
    expect(mirrorObject(hub, 1, "rot-90", D, 2, 2, "x")).toBeNull();
  });

  it("matches @faultline/map imageObject for every mode", async () => {
    const { imageObject } = await import("@faultline/map");
    const modes: Symmetry[] = ["mirror-x", "mirror-y", "mirror-diag", "rot-180", "rot-90"];
    for (const s of modes) {
      const m = createMap(defaultMeta({ players: 4, teams: 2, symmetry: s }), 128, 128);
      const prop: MapObject = { kind: "prop", id: "rock-1", pos: { x: 9, y: 30 }, prop: "wall", hp: 800, rotation: 1 };
      for (let k = 1; k < imageCount(s); k++) {
        for (const o of [hub, prop]) {
          const mine = mirrorObject(o, k, s, m, 4, 2, `${o.id}~${k}`);
          expect(mine).toEqual(imageObject(m, o, k));
        }
      }
    }
  });

  it("finds partners of a mirrored set", () => {
    const a = hub;
    const b = mirrorObject(a, 1, "mirror-x", D, 2, 2, "hub-1~1") as MapObject;
    const other: MapObject = { kind: "expansionPad", id: "pad-1", pos: { x: 115, y: 20 } };
    expect(findPartners(a, [a, b, other], "mirror-x", D)).toEqual([b]);
    expect(findPartners(a, [a, other], "mirror-x", D)).toEqual([]);
  });
});
