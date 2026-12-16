/**
 * Determinism guard: the deterministic core (packages/sim/src and packages/fixed/src)
 * must not use wall-clock time, unseeded randomness, libm floating-point functions
 * or locale/float formatting. Biome can't ban member expressions like Math.random,
 * so we scan the sources.
 *
 * Exempt: packages/sim/src/worker.ts (the worker *host* paces ticks with
 * performance.now but never feeds time into the Sim).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const scanned = ["packages/sim/src", "packages/fixed/src"];
const exempt = new Set(["packages/sim/src/worker.ts"]);

const banned: [RegExp, string][] = [
  [/\bMath\.random\b/, "Math.random (use a seeded Rng stream)"],
  [/\bDate\.now\b|\bnew Date\b/, "Date (no wall clock in the sim)"],
  [/\bperformance\.now\b/, "performance.now (no wall clock in the sim)"],
  [
    /\bMath\.(sin|cos|tan|asin|acos|atan|atan2|sqrt|cbrt|pow|exp|expm1|log|log2|log10|log1p|hypot|sinh|cosh|tanh|fround)\b/,
    "libm float function (use @faultline/fixed)",
  ],
  [/\bparseFloat\b/, "parseFloat"],
  [/\.toFixed\b/, "toFixed"],
  [/\.toLocale\w*\b/, "locale-dependent formatting"],
  [/\bcrypto\.getRandomValues\b/, "crypto randomness"],
  [/\bsetTimeout\b|\bsetInterval\b|\brequestAnimationFrame\b/, "timers"],
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** Strip comments so documentation may mention banned APIs. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("banned APIs in deterministic packages", () => {
  const files = scanned.flatMap((d) => walk(join(root, d)));
  it("scans a non-trivial number of files", () => {
    expect(files.length).toBeGreaterThan(8);
  });
  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\", "/");
    if (exempt.has(rel)) continue;
    it(rel, () => {
      const src = stripComments(readFileSync(file, "utf8"));
      const hits = banned.filter(([re]) => re.test(src)).map(([, why]) => why);
      expect(hits, `${rel} uses banned APIs`).toEqual([]);
    });
  }
});
