/**
 * Run-length encodings for byte grids.
 *
 * Binary: a sequence of (LEB128 varint run length ≥ 1, value byte) pairs. Runs are maximal,
 * so the encoding of a given grid is unique (deterministic bytes).
 *
 * Text (JSON form): one string per row, space-separated tokens `v` or `v*n`
 * (value v repeated n times), e.g. "3*40 4*2 3". Diffs line up with map rows.
 */

export function rleEncode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const v = data[i];
    let j = i + 1;
    while (j < data.length && data[j] === v) j++;
    let run = j - i;
    while (run >= 0x80) {
      out.push((run & 0x7f) | 0x80);
      run >>>= 7;
    }
    out.push(run, v);
    i = j;
  }
  return Uint8Array.from(out);
}

export function rleDecode(bytes: Uint8Array, expectedLength: number): Uint8Array {
  const out = new Uint8Array(expectedLength);
  let o = 0;
  let i = 0;
  while (i < bytes.length) {
    let run = 0;
    let shift = 0;
    for (;;) {
      if (i >= bytes.length) throw new RangeError("rle: truncated varint");
      const b = bytes[i++];
      run += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 28) throw new RangeError("rle: varint too long");
    }
    if (i >= bytes.length) throw new RangeError("rle: missing value byte");
    const v = bytes[i++];
    if (run === 0 || o + run > expectedLength) throw new RangeError("rle: run overflows grid");
    out.fill(v, o, o + run);
    o += run;
  }
  if (o !== expectedLength) throw new RangeError(`rle: decoded ${o} cells, expected ${expectedLength}`);
  return out;
}

export function rleEncodeRows(data: Uint8Array, width: number, height: number): string[] {
  const rows: string[] = [];
  for (let y = 0; y < height; y++) {
    const tokens: string[] = [];
    const base = y * width;
    let x = 0;
    while (x < width) {
      const v = data[base + x];
      let e = x + 1;
      while (e < width && data[base + e] === v) e++;
      const n = e - x;
      tokens.push(n === 1 ? `${v}` : `${v}*${n}`);
      x = e;
    }
    rows.push(tokens.join(" "));
  }
  return rows;
}

const TOKEN = /^(\d{1,3})(?:\*(\d{1,6}))?$/;

export function rleDecodeRows(rows: readonly string[], width: number, height: number): Uint8Array {
  if (!Array.isArray(rows) || rows.length !== height) {
    throw new RangeError(`rle rows: expected ${height} rows, got ${Array.isArray(rows) ? rows.length : typeof rows}`);
  }
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = rows[y];
    if (typeof row !== "string") throw new RangeError(`rle rows: row ${y} is not a string`);
    let x = 0;
    for (const tok of row.split(" ")) {
      if (tok === "") continue;
      const mt = TOKEN.exec(tok);
      if (!mt) throw new RangeError(`rle rows: bad token "${tok}" in row ${y}`);
      const v = Number(mt[1]);
      const n = mt[2] === undefined ? 1 : Number(mt[2]);
      if (v > 255 || n < 1 || x + n > width) throw new RangeError(`rle rows: token "${tok}" overflows row ${y}`);
      out.fill(v, y * width + x, y * width + x + n);
      x += n;
    }
    if (x !== width) throw new RangeError(`rle rows: row ${y} has ${x} cells, expected ${width}`);
  }
  return out;
}
