/**
 * Determinism guard for the parts of @faultline/map whose output feeds map bytes / hashes
 * (generator, symmetry, brushes, codecs). fairness.ts and preview.ts are reports and may use
 * floats; cli.ts is Node-only tooling.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const files = [
  "generate.ts",
  "symmetry.ts",
  "brushes.ts",
  "grid.ts",
  "codec.ts",
  "rle.ts",
  "canonical.ts",
  "create.ts",
  "migrate.ts",
];

const banned: [RegExp, string][] = [
  [/\bMath\.random\b/, "Math.random (use a seeded Rng stream)"],
  [/\bDate\.now\b|\bnew Date\b|\bperformance\.now\b/, "wall clock"],
  [/\bMath\.(sin|cos|tan|atan2?|sqrt|pow|exp|log\d*|hypot|fround)\b/, "libm float function"],
  [/\bparseFloat\b|\.toFixed\b|\.toLocale\w*\b/, "float / locale formatting"],
  [/\bcrypto\.getRandomValues\b/, "crypto randomness"],
];

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("banned APIs in deterministic map code", () => {
  for (const f of files) {
    it(f, () => {
      const src = stripComments(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"));
      const hits = banned.filter(([re]) => re.test(src)).map(([, why]) => why);
      expect(hits).toEqual([]);
    });
  }
});
