/**
 * Canonical JSON: object keys in a fixed order ("format", "kind", "id" first, then
 * alphabetical), arrays in their given order, `undefined` properties dropped. Two maps that
 * are equal as data serialize to identical strings, which makes .fmap bytes and map hashes
 * deterministic regardless of how the objects were constructed.
 */

const FIRST_KEYS = ["format", "kind", "id"];

function keyRank(k: string): number {
  const i = FIRST_KEYS.indexOf(k);
  return i === -1 ? FIRST_KEYS.length : i;
}

function compareKeys(a: string, b: string): number {
  const ra = keyRank(a);
  const rb = keyRank(b);
  if (ra !== rb) return ra - rb;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort(compareKeys)) {
      const v = src[k];
      if (v === undefined) continue;
      out[k] = canonicalize(v);
    }
    return out;
  }
  return value;
}

/**
 * Canonical JSON text. Without `indent`: compact (used for .fmap headers). With `indent`: the
 * repo's formatter style (Biome, line width 120), so committed map JSON passes `biome check`:
 * objects always expanded; arrays of primitives inline when the line fits, else one per line.
 */
export function canonicalStringify(value: unknown, indent?: number): string {
  const v = canonicalize(value);
  if (!indent) return JSON.stringify(v);
  return pretty(v, " ".repeat(indent), "", "");
}

const LINE_WIDTH = 120;

function isPrimitive(v: unknown): boolean {
  return v === null || typeof v !== "object";
}

/** `prefix` is what precedes the value on its line (`"key": `), used for the fits-on-line test. */
function pretty(v: unknown, step: string, ind: string, prefix: string): string {
  if (isPrimitive(v)) return JSON.stringify(v);
  const inner = ind + step;
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    if (v.every(isPrimitive)) {
      const flat = `[${v.map((x) => JSON.stringify(x)).join(", ")}]`;
      // +1 for a possible trailing comma after the value.
      if (ind.length + prefix.length + flat.length + 1 <= LINE_WIDTH) return flat;
    }
    return `[\n${v.map((x) => inner + pretty(x, step, inner, "")).join(",\n")}\n${ind}]`;
  }
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  const body = entries.map(([k, x]) => {
    const key = `${JSON.stringify(k)}: `;
    return inner + key + pretty(x, step, inner, key);
  });
  return `{\n${body.join(",\n")}\n${ind}}`;
}

/** UTF-8 encode without relying on TextEncoder (keeps the package free of DOM/Node globals). */
export function utf8Encode(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return Uint8Array.from(out);
}

export function utf8Decode(b: Uint8Array): string {
  let s = "";
  let i = 0;
  while (i < b.length) {
    const c = b[i++];
    let cp: number;
    if (c < 0x80) cp = c;
    else if (c < 0xe0) cp = ((c & 0x1f) << 6) | (b[i++] & 0x3f);
    else if (c < 0xf0) cp = ((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
    else cp = ((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
    s += String.fromCodePoint(cp);
  }
  return s;
}
