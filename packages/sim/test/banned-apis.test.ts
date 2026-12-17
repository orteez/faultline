/**
 * Determinism guard (FL-014): the deterministic core (packages/sim/src and
 * packages/fixed/src) must not use wall-clock time, unseeded randomness, libm
 * floating-point functions or constants, locale/float formatting, `for…in`, or
 * object-key enumeration whose order depends on how the object was built.
 * Biome can't ban member expressions like Math.random, so we scan the sources.
 *
 * Exemptions are per rule, not per file: packages/sim/src/worker.ts (the worker
 * *host*) may pace ticks with performance.now and setTimeout, but every other rule
 * still applies to it.
 *
 * The rules themselves are tested below against positive and negative snippets so
 * a regex edit cannot silently turn a rule off.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const scanned = ["packages/sim/src", "packages/fixed/src"];
const SOURCE_EXT = /\.(ts|mts|cts|js|mjs|cjs)$/;

type Rule = {
  id: string;
  re: RegExp;
  why: string;
  /** Snippets the rule must flag. */
  bad: string[];
  /** Snippets the rule must not flag. */
  good: string[];
};

const LIBM =
  "sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|asinh|acosh|atanh|sqrt|cbrt|pow|exp|expm1|log|log2|log10|log1p|hypot|fround";

const rules: Rule[] = [
  {
    id: "math-random",
    re: /\bMath\s*\.\s*random\b/,
    why: "Math.random (use a seeded Rng stream from sim.rngs)",
    bad: ["const r = Math.random();", "Math .random()"],
    good: ["rng.random()", "const MathRandom = 1;"],
  },
  {
    id: "date",
    re: /\bnew\s+Date\b|\bDate\s*\.\s*\w+|\bDate\s*\(/,
    why: "Date (no wall clock in the sim; time is the tick counter)",
    bad: ["Date.now()", "new Date()", "Date.UTC(1, 2)", "Date.parse(s)", "const s = Date();"],
    good: ["lastDamagedTick", "updateDate(x)", "const isDated = true;"],
  },
  {
    id: "performance",
    re: /\bperformance\s*\.\s*\w+/,
    why: "performance.* (no wall clock in the sim)",
    bad: ["performance.now()", "performance.timeOrigin"],
    good: ["this.performanceScore", "stats.performance"],
  },
  {
    id: "process-time",
    re: /\bprocess\s*\.\s*(hrtime|uptime|cpuUsage)\b/,
    why: "process timers (no wall clock in the sim)",
    bad: ["process.hrtime.bigint()", "process.uptime()"],
    good: ["processUptime"],
  },
  {
    id: "libm",
    re: new RegExp(`\\bMath\\s*\\.\\s*(${LIBM})\\b`),
    why: "libm float function (use @faultline/fixed)",
    bad: ["Math.sin(a)", "Math.sqrt(x)", "Math.hypot(a, b)", "Math.atan2(y, x)", "Math.pow(2, 3)", "Math.fround(x)"],
    good: ["Math.imul(a, b)", "Math.trunc(x)", "Math.floor(x)", "Math.max(a, b)", "sin(a)", "isqrt(n)"],
  },
  {
    id: "math-constants",
    re: /\bMath\s*\.\s*(PI|E|LN2|LN10|LOG2E|LOG10E|SQRT2|SQRT1_2)\b/,
    why: "float Math constant (use a Q16.16 constant or angle units)",
    bad: ["const r = Math.PI * 2;", "x * Math.SQRT2", "Math.E"],
    good: ["ANGLE_HALF", "const PI_FIXED = 205887;", "Math.EPSILONISH"],
  },
  {
    id: "float-parse",
    re: /\bparseFloat\b/,
    why: "parseFloat (no float parsing in the sim)",
    bad: ["parseFloat(s)", "Number.parseFloat(s)"],
    good: ["parseInt(s, 10)"],
  },
  {
    id: "float-format",
    re: /\.\s*(toFixed|toPrecision|toExponential)\b/,
    why: "float formatting (toFixed/toPrecision/toExponential)",
    bad: ["x.toFixed(2)", "x.toPrecision(3)", "x.toExponential()"],
    good: ["x.toString(16)"],
  },
  {
    id: "locale",
    re: /\.\s*(toLocale\w*|localeCompare)\b|\bIntl\s*\./,
    why: "locale-dependent formatting or comparison",
    bad: ["n.toLocaleString()", "d.toLocaleDateString()", "a.localeCompare(b)", "new Intl.Collator()"],
    good: ["a < b ? -1 : 1", "const locale = 'en';"],
  },
  {
    id: "crypto",
    re: /\bcrypto\s*\.\s*\w+/,
    why: "crypto randomness (use a seeded Rng stream)",
    bad: ["crypto.getRandomValues(buf)", "crypto.randomUUID()"],
    good: ["const cryptoSeed = 1;"],
  },
  {
    id: "timers",
    re: /\b(setTimeout|setInterval|setImmediate|requestAnimationFrame|requestIdleCallback|queueMicrotask)\b/,
    why: "timers / scheduling (the worker host paces ticks)",
    bad: ["setTimeout(f, 0)", "setInterval(f, 50)", "requestAnimationFrame(f)", "queueMicrotask(f)"],
    good: ["scheduleTick(f)"],
  },
  {
    id: "for-in",
    re: /\bfor\s*\(\s*(?:(?:const|let|var)\s+)?[\w$]+\s+in\b/,
    why: "for…in (enumeration order depends on object construction; iterate an array)",
    bad: ["for (const k in obj) {}", "for (k in obj) {}", "for(let key in o){}"],
    good: ["for (const k of keys) {}", "for (let i = 0; i < n; i++) {}", "if (k in obj) {}"],
  },
  {
    id: "object-keys",
    re: /\bObject\s*\.\s*(keys|values|entries|getOwnPropertyNames|getOwnPropertySymbols)\b|\bReflect\s*\.\s*ownKeys\b/,
    why: "Object.keys/values/entries (order depends on object construction; use an ordered array)",
    bad: ["Object.keys(o)", "Object.entries(o)", "Object.values(o)", "Reflect.ownKeys(o)"],
    good: ["Object.freeze(o)", "Object.is(a, b)", "keys.sort()"],
  },
];

/** Host files may use specific rules; everything else still applies to them. */
const exemptions: Record<string, string[]> = {
  "packages/sim/src/worker.ts": ["performance", "timers"],
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : SOURCE_EXT.test(p) ? [p] : [];
  });
}

/** Strip comments so documentation may mention banned APIs. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function violations(src: string, allowed: readonly string[] = []): string[] {
  const code = stripComments(src);
  return rules.filter((r) => !allowed.includes(r.id) && r.re.test(code)).map((r) => `${r.id}: ${r.why}`);
}

describe("banned-API rules (self-test)", () => {
  for (const r of rules) {
    it(`${r.id} flags its bad snippets and passes its good ones`, () => {
      expect(r.bad.length).toBeGreaterThan(0);
      for (const s of r.bad) expect(r.re.test(s), `${r.id} should flag: ${s}`).toBe(true);
      for (const s of r.good) expect(r.re.test(s), `${r.id} should allow: ${s}`).toBe(false);
    });
  }
  it("comments may mention banned APIs, code may not", () => {
    expect(violations("// Math.random is banned\n/* Date.now() */\nconst x = 1;")).toEqual([]);
    expect(violations('const url = "http://x"; const r = Math.random();')).toHaveLength(1);
  });
  it("covers every API in the CLAUDE.md banned list", () => {
    const listed = [
      "Math.random()",
      "Date.now()",
      "new Date()",
      "performance.now()",
      "Math.sin(a)",
      "Math.cos(a)",
      "Math.tan(a)",
      "Math.atan2(y, x)",
      "Math.sqrt(x)",
      "Math.pow(x, 2)",
      "Math.exp(x)",
      "Math.log(x)",
      "Math.hypot(a, b)",
      "parseFloat(s)",
      "x.toFixed(2)",
      "x.toLocaleString()",
      "crypto.getRandomValues(b)",
      "setTimeout(f)",
      "setInterval(f)",
      "requestAnimationFrame(f)",
      "for (const k in o) {}",
      "Object.keys(o)",
    ];
    for (const s of listed) expect(violations(s), s).not.toEqual([]);
  });
  it("exempted files exist and only exempt known rules", () => {
    const ids = new Set(rules.map((r) => r.id));
    for (const [file, allowed] of Object.entries(exemptions)) {
      expect(existsSync(join(root, file)), file).toBe(true);
      for (const id of allowed) expect(ids.has(id), `${file}: unknown rule ${id}`).toBe(true);
    }
  });
});

describe("banned APIs in deterministic packages", () => {
  const files = scanned.flatMap((d) => walk(join(root, d)));
  it("scans both packages", () => {
    const rels = files.map((f) => relative(root, f).replaceAll("\\", "/"));
    for (const d of scanned) expect(rels.filter((r) => r.startsWith(`${d}/`)).length, d).toBeGreaterThan(2);
    expect(files.length).toBeGreaterThan(8);
  });
  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\", "/");
    it(rel, () => {
      const hits = violations(readFileSync(file, "utf8"), exemptions[rel]);
      expect(hits, `${rel} uses banned APIs`).toEqual([]);
    });
  }
});
