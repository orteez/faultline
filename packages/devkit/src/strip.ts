/**
 * Normalises TS/Go source so comment-only and formatting-only edits compare equal.
 * Removes // and /* *\/ comments outside string literals, then drops whitespace except where it
 * separates two word characters (or a doubled +/- that would otherwise fuse into ++/--).
 */
export function normalizeSource(src: string): string {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (c === "/" && d === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === "\\") j++;
        else if (c !== "`" && src[j] === "\n") break;
        j++;
      }
      out += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/\s+/g, (ws, off: number, s: string) => {
    const a = s[off - 1] ?? "";
    const b = s[off + ws.length] ?? "";
    if (/\w/.test(a) && /\w/.test(b)) return " ";
    if ((a === "+" && b === "+") || (a === "-" && b === "-")) return " ";
    return "";
  });
}
