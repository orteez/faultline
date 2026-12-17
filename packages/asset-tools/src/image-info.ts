/** Read image dimensions from headers only (PNG, JPEG, WebP, KTX2). */
export interface ImageInfo {
  format: "png" | "jpeg" | "webp" | "ktx2";
  width: number;
  height: number;
}

const KTX2_ID = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

export function readImageInfo(b: Uint8Array): ImageInfo | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { format: "png", width: dv.getUint32(16), height: dv.getUint32(20) };
  }
  if (b.length >= 28 && KTX2_ID.every((v, i) => b[i] === v)) {
    return { format: "ktx2", width: dv.getUint32(20, true), height: Math.max(1, dv.getUint32(24, true)) };
  }
  if (b.length >= 30 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF") {
    const kind = String.fromCharCode(...b.subarray(12, 16));
    if (kind === "VP8X") {
      const w = 1 + ((b[24] as number) | ((b[25] as number) << 8) | ((b[26] as number) << 16));
      const h = 1 + ((b[27] as number) | ((b[28] as number) << 8) | ((b[29] as number) << 16));
      return { format: "webp", width: w, height: h };
    }
    if (kind === "VP8L") {
      const bits = dv.getUint32(21, true);
      return { format: "webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (kind === "VP8 ") {
      return { format: "webp", width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
    }
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) return null;
      const marker = b[o + 1] as number;
      const len = dv.getUint16(o + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: "jpeg", height: dv.getUint16(o + 5), width: dv.getUint16(o + 7) };
      }
      o += 2 + len;
    }
  }
  return null;
}
