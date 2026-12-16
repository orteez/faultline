/** FNV-1a 32-bit. Used for state hashes (desync detection) and content versions. */
export const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export function fnv1aBytes(bytes: Uint8Array, h: number = FNV_OFFSET): number {
  let x = h | 0;
  for (let i = 0; i < bytes.length; i++) {
    x ^= bytes[i];
    x = Math.imul(x, FNV_PRIME);
  }
  return x >>> 0;
}

/** Hashes a typed array's bytes in little-endian order (all shipping JS engines are LE). */
export function fnv1aView(view: ArrayBufferView, h: number = FNV_OFFSET): number {
  return fnv1aBytes(new Uint8Array(view.buffer, view.byteOffset, view.byteLength), h);
}

/** Mixes a single int32 (as 4 LE bytes). */
export function fnv1aInt(value: number, h: number = FNV_OFFSET): number {
  let x = h | 0;
  for (let k = 0; k < 32; k += 8) {
    x ^= (value >>> k) & 0xff;
    x = Math.imul(x, FNV_PRIME);
  }
  return x >>> 0;
}
