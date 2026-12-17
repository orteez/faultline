import { CellFlag as SimCellFlag, TerrainType as SimTerrainType } from "@faultline/sim";
import { describe, expect, it } from "vitest";
import {
  CellFlag,
  cloneMap,
  createMap,
  decodeMap,
  encodeMap,
  MAP_FORMAT_VERSION,
  MapFormatError,
  mapFromJSON,
  mapHash,
  mapHashHex,
  mapToJSON,
  migrateRaw,
  rleDecode,
  rleDecodeRows,
  rleEncode,
  rleEncodeRows,
  TerrainType,
} from "../src/index.ts";
import { flatMap, smallMap, testMeta } from "./helpers.ts";

describe("contract", () => {
  it("TerrainType and CellFlag equal @faultline/sim's", () => {
    expect(TerrainType).toEqual(SimTerrainType);
    expect(CellFlag).toEqual(SimCellFlag);
  });
});

describe("createMap / cloneMap", () => {
  it("creates a flat grass map and rejects illegal sizes", () => {
    const m = flatMap(64, 80);
    expect(m.format).toBe(MAP_FORMAT_VERSION);
    expect(m.heights.length).toBe(64 * 80);
    expect(m.terrain.every((t) => t === TerrainType.Grass)).toBe(true);
    expect(() => createMap(testMeta(), 70, 64)).toThrow(RangeError);
    expect(() => createMap(testMeta(), 48, 64)).toThrow(RangeError);
    expect(() => createMap(testMeta(), 528, 64)).toThrow(RangeError);
  });

  it("deep-clones grids, meta and objects", () => {
    const a = smallMap();
    const b = cloneMap(a);
    expect(encodeMap(b)).toEqual(encodeMap(a));
    b.heights[0] = 7;
    b.meta.tags.push("x");
    b.objects[0].pos.x += 1;
    expect(a.heights[0]).not.toBe(7);
    expect(a.meta.tags).not.toContain("x");
    expect(a.objects[0].pos.x).not.toBe(b.objects[0].pos.x);
  });
});

describe("RLE", () => {
  it("round-trips binary runs, including runs longer than a varint byte", () => {
    const data = new Uint8Array(5000);
    data.fill(3, 0, 300);
    data.fill(7, 300, 301);
    data.fill(1, 301, 4999);
    const enc = rleEncode(data);
    expect(enc.length).toBeLessThan(20);
    expect(rleDecode(enc, data.length)).toEqual(data);
    expect(() => rleDecode(enc, data.length + 1)).toThrow(RangeError);
    expect(() => rleDecode(enc.subarray(0, enc.length - 1), data.length)).toThrow(RangeError);
  });

  it("round-trips the per-row text form", () => {
    const data = Uint8Array.from([1, 1, 1, 2, 0, 0, 5, 5, 5, 5, 5, 5]);
    const rows = rleEncodeRows(data, 6, 2);
    expect(rows).toEqual(["1*3 2 0*2", "5*6"]);
    expect(rleDecodeRows(rows, 6, 2)).toEqual(data);
    expect(() => rleDecodeRows(["1*7", "5*6"], 6, 2)).toThrow(RangeError);
    expect(() => rleDecodeRows(["1*6"], 6, 2)).toThrow(RangeError);
  });
});

describe(".fmap binary codec", () => {
  it("round-trips a generated map and is byte-deterministic", () => {
    const m = smallMap();
    const bytes = encodeMap(m);
    expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe("FMAP");
    expect(bytes[4] | (bytes[5] << 8)).toBe(MAP_FORMAT_VERSION);
    const back = decodeMap(bytes);
    expect(back.width).toBe(m.width);
    expect(back.heights).toEqual(m.heights);
    expect(back.terrain).toEqual(m.terrain);
    expect(back.flags).toEqual(m.flags);
    expect(back.objects).toEqual(m.objects);
    expect(back.meta).toEqual(m.meta);
    expect(encodeMap(back)).toEqual(bytes);
    expect(encodeMap(smallMap())).toEqual(bytes);
  });

  it("is independent of object key order and drops undefined properties", () => {
    const a = flatMap();
    a.objects.push({ kind: "expansionPad", id: "e", pos: { x: 3, y: 4 } });
    const b = flatMap();
    b.objects.push({ pos: { y: 4, x: 3 }, id: "e", kind: "expansionPad" } as never);
    b.meta = { ...b.meta };
    expect(encodeMap(a)).toEqual(encodeMap(b));
    expect(mapHash(a)).toBe(mapHash(b));
  });

  it("never saves the derived Footprint flag", () => {
    const m = flatMap();
    m.flags[10] = CellFlag.Footprint | CellFlag.Ramp;
    const back = decodeMap(encodeMap(m));
    expect(back.flags[10]).toBe(CellFlag.Ramp);
  });

  it("rejects bad magic, corruption, truncation and future versions", () => {
    const bytes = encodeMap(flatMap());
    const badMagic = bytes.slice();
    badMagic[0] = 0;
    expect(() => decodeMap(badMagic)).toThrow(MapFormatError);
    const corrupt = bytes.slice();
    corrupt[20] ^= 0xff;
    expect(() => decodeMap(corrupt)).toThrow(/checksum/);
    expect(() => decodeMap(bytes.subarray(0, 10))).toThrow(MapFormatError);
    expect(() => migrateRaw({ ...decodeMapRaw(), format: MAP_FORMAT_VERSION + 1 })).toThrow(/newer/);
    expect(() => migrateRaw({ ...decodeMapRaw(), format: 0 })).toThrow(MapFormatError);
  });
});

function decodeMapRaw() {
  const m = flatMap();
  return {
    format: m.format as number,
    meta: m.meta as unknown as Record<string, unknown>,
    width: m.width,
    height: m.height,
    heights: m.heights,
    terrain: m.terrain,
    flags: m.flags,
    objects: m.objects as unknown[],
  };
}

describe("JSON form", () => {
  it("round-trips and agrees with the binary form", () => {
    const m = smallMap();
    const json = mapToJSON(m);
    expect(json.endsWith("\n")).toBe(true);
    const doc = JSON.parse(json) as { heights: string[]; format: number };
    expect(doc.format).toBe(MAP_FORMAT_VERSION);
    expect(doc.heights.length).toBe(m.height);
    const back = mapFromJSON(json);
    expect(encodeMap(back)).toEqual(encodeMap(m));
    expect(mapToJSON(back)).toBe(json);
  });

  it("reports malformed documents as MapFormatError", () => {
    expect(() => mapFromJSON("{")).toThrow(MapFormatError);
    expect(() => mapFromJSON(JSON.stringify({ width: 64 }))).toThrow(MapFormatError);
    const doc = JSON.parse(mapToJSON(flatMap())) as { heights: string[] };
    doc.heights.pop();
    expect(() => mapFromJSON(JSON.stringify(doc))).toThrow(/heights/);
  });
});

describe("mapHash", () => {
  it("changes when any cell or object changes", () => {
    const m = smallMap();
    const h = mapHash(m);
    expect(mapHashHex(m)).toMatch(/^[0-9a-f]{8}$/);
    const a = cloneMap(m);
    a.heights[100] = (a.heights[100] + 1) & 7;
    expect(mapHash(a)).not.toBe(h);
    const b = cloneMap(m);
    b.objects[0].pos.x += 1;
    expect(mapHash(b)).not.toBe(h);
    expect(mapHash(cloneMap(m))).toBe(h);
  });
});
