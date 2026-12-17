import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readImageInfo } from "../src/image-info.ts";
import { crc32, decodePng, encodePng } from "../src/png.ts";

function pattern(w: number, h: number, ch: number): Uint8Array {
  const px = new Uint8Array(w * h * ch);
  for (let i = 0; i < px.length; i++) px[i] = (i * 37 + ((i / ch) | 0) * 11) & 255;
  return px;
}

describe("PNG encoder", () => {
  it("computes the standard CRC-32 (IEND chunk = 0xAE426082)", () => {
    expect(crc32(new TextEncoder().encode("IEND"))).toBe(0xae426082);
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("writes signature, IHDR with size/bit depth/color type, and a valid zlib IDAT", () => {
    const png = encodePng(pattern(7, 5, 4), 7, 5);
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const dv = new DataView(png.buffer, png.byteOffset);
    expect(String.fromCharCode(...png.subarray(12, 16))).toBe("IHDR");
    expect(dv.getUint32(16)).toBe(7);
    expect(dv.getUint32(20)).toBe(5);
    expect(png[24]).toBe(8);
    expect(png[25]).toBe(6);
    const idatLen = dv.getUint32(33);
    expect(String.fromCharCode(...png.subarray(37, 41))).toBe("IDAT");
    const raw = inflateSync(png.subarray(41, 41 + idatLen));
    expect(raw.length).toBe((7 * 4 + 1) * 5);
    expect(String.fromCharCode(...png.subarray(png.length - 8, png.length - 4))).toBe("IEND");
    expect(readImageInfo(png)).toEqual({ format: "png", width: 7, height: 5 });
  });

  for (const [type, ch] of [
    ["rgba", 4],
    ["rgb", 3],
    ["gray", 1],
  ] as const) {
    it(`round-trips ${type} pixels losslessly through every filter type`, () => {
      const w = 33;
      const h = 17;
      const px = pattern(w, h, ch);
      const dec = decodePng(encodePng(px, w, h, { colorType: type }));
      expect(dec.width).toBe(w);
      expect(dec.height).toBe(h);
      for (let p = 0; p < w * h; p++) {
        if (ch === 4) expect([...dec.rgba.subarray(p * 4, p * 4 + 4)]).toEqual([...px.subarray(p * 4, p * 4 + 4)]);
        else if (ch === 3)
          expect([...dec.rgba.subarray(p * 4, p * 4 + 4)]).toEqual([...px.subarray(p * 3, p * 3 + 3), 255]);
        else expect([...dec.rgba.subarray(p * 4, p * 4 + 4)]).toEqual([px[p], px[p], px[p], 255]);
      }
    });
  }

  it("is deterministic and compresses flat images well", () => {
    const flat = new Uint8Array(256 * 256 * 4).fill(200);
    const a = encodePng(flat, 256, 256);
    expect(encodePng(flat, 256, 256)).toEqual(a);
    expect(a.length).toBeLessThan(2000);
  });

  it("rejects a pixel buffer of the wrong size and corrupt input", () => {
    expect(() => encodePng(new Uint8Array(10), 2, 2)).toThrow(/expected 16 bytes/);
    const png = encodePng(pattern(4, 4, 4), 4, 4);
    png[30] = (png[30] as number) ^ 0xff;
    expect(() => decodePng(png)).toThrow(/CRC/);
  });
});
