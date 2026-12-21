/**
 * Builds the nightly determinism corpus (ADR-0020): the checked-in goldens plus long recordings of
 * every golden scenario and script, long enough to reach the optimising JIT tiers.
 *
 * Usage:
 *   node scripts/record-nightly-corpus.ts <out-dir> [seed-offset]
 */
import { cpSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeGoldenFile } from "../packages/devkit/src/replay/golden.ts";
import { record } from "../packages/devkit/src/replay/record.ts";
import { SCENARIOS } from "../packages/devkit/src/replay/scenarios.ts";
import { parseScript, type Script } from "../packages/devkit/src/replay/script.ts";

const TICKS = 10_000;

const [out, offsetArg = "0"] = process.argv.slice(2);
if (!out) throw new Error("usage: node scripts/record-nightly-corpus.ts <out-dir> [seed-offset]");
const offset = Number(offsetArg);
const outDir = resolve(out);
const goldenDir = resolve(import.meta.dirname, "../packages/devkit/golden");
const scriptDir = join(goldenDir, "scripts");

mkdirSync(outDir, { recursive: true });
for (const f of readdirSync(goldenDir)) if (f.endsWith(".json")) cpSync(join(goldenDir, f), join(outDir, f));

const scripts = new Map<string, Script>();
for (const [name, make] of Object.entries(SCENARIOS)) scripts.set(name, make());
for (const f of readdirSync(scriptDir).filter((n) => n.endsWith(".json"))) {
  scripts.set(f.slice(0, -5), parseScript(JSON.parse(readFileSync(join(scriptDir, f), "utf8"))));
}

for (const [name, script] of scripts) {
  const seed = ((script.seed ?? 1) + offset) >>> 0;
  const doc = record(script, { seed, ticks: TICKS, name: `nightly-${name}` });
  writeGoldenFile(join(outDir, `nightly-${name}.json`), doc);
  console.info(`recorded ${name}: seed ${seed}, ${TICKS} ticks`);
}
