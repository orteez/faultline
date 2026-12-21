#!/usr/bin/env node
/**
 * Compares golden-replay checkpoint hashes across browser engine artifacts, live Node (V8)
 * execution, and the checked-in golden expectations (ADR-0020).
 *
 * Usage:
 *   node scripts/compare-replay-hashes.mjs artifacts/replay-hashes/*.json
 *
 * FAULTLINE_CORPUS_DIR overrides the replay corpus (default packages/devkit/golden).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const thisFile = fileURLToPath(import.meta.url);
const repoRoot = resolve(thisFile, "../..");

function hex(n) {
  return n === undefined ? "missing" : `0x${(n >>> 0).toString(16).padStart(8, "0")}`;
}

async function main(args) {
  if (args.length === 0) {
    console.error("Usage: node scripts/compare-replay-hashes.mjs <engine-report.json> [...]");
    return 1;
  }

  const { listGoldens } = await import(join(repoRoot, "packages/devkit/src/replay/golden.ts"));
  const { runDoc } = await import(join(repoRoot, "packages/devkit/src/replay/run.ts"));

  const goldenDir = resolve(repoRoot, process.env.FAULTLINE_CORPUS_DIR || "packages/devkit/golden");
  const goldens = listGoldens(goldenDir);
  if (goldens.length === 0) {
    console.error(`No golden replays found in ${goldenDir}`);
    return 1;
  }

  const nodeRuns = new Map();
  let totalCheckpoints = 0;
  for (const g of goldens) {
    const res = runDoc(g.doc);
    nodeRuns.set(g.file, res);
    totalCheckpoints += g.doc.checkpoints.length;
  }

  const failures = [];
  const rows = [];

  // 1. Verify live Node (V8) matches golden files.
  let nodeMs = 0;
  for (const g of goldens) {
    const nodeRes = nodeRuns.get(g.file);
    nodeMs += nodeRes.elapsedMs;
    const nodeByTick = new Map(nodeRes.checkpoints.map((c) => [c.tick, c.hash]));
    for (const exp of g.doc.checkpoints) {
      const got = nodeByTick.get(exp.tick);
      if (got !== exp.hash) {
        failures.push(`node (v8) mismatch on ${g.file} tick ${exp.tick}: expected ${hex(exp.hash)}, got ${hex(got)}`);
      }
    }
  }
  rows.push({ engine: "node (v8)", replays: goldens.length, checkpoints: totalCheckpoints, elapsedMs: nodeMs });

  // 2. Verify every browser engine artifact against both goldens and live Node.
  for (const reportPath of args) {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    const engine = report.engine ?? reportPath;
    let engineMs = 0;
    let checked = 0;

    for (const g of goldens) {
      const entry = report.replays?.[g.file];
      if (!entry) {
        failures.push(`${engine}: missing replay ${g.file}`);
        continue;
      }
      engineMs += entry.elapsedMs ?? 0;
      const gotByTick = new Map((entry.checkpoints ?? []).map((c) => [c.tick, c.hash]));
      const nodeByTick = new Map(nodeRuns.get(g.file).checkpoints.map((c) => [c.tick, c.hash]));

      for (const exp of g.doc.checkpoints) {
        checked++;
        const got = gotByTick.get(exp.tick);
        const nodeHash = nodeByTick.get(exp.tick);
        if (got !== exp.hash || got !== nodeHash) {
          failures.push(
            `${engine} mismatch on ${g.file} tick ${exp.tick}: golden=${hex(exp.hash)} node=${hex(nodeHash)} ${engine}=${hex(got)}`,
          );
        }
      }
    }

    rows.push({ engine, replays: Object.keys(report.replays ?? {}).length, checkpoints: checked, elapsedMs: engineMs });
  }

  console.log("Cross-engine determinism summary:");
  for (const r of rows) {
    console.log(
      `  ${r.engine.padEnd(14)} replays=${r.replays} checkpoints=${r.checkpoints} elapsed=${r.elapsedMs.toFixed(1)} ms`,
    );
  }

  if (failures.length > 0) {
    console.error(`\nDeterminism check FAILED (${failures.length} divergence(s)):`);
    for (const f of failures) console.error(`  - ${f}`);
    return 1;
  }

  console.log(
    `\nOK: all ${rows.length} engine(s) match across ${goldens.length} replays (${totalCheckpoints} checkpoints each).`,
  );
  return 0;
}

if (process.features?.typescript) {
  process.removeAllListeners("warning");
  process.on("warning", (w) => {
    if (w.name !== "ExperimentalWarning") console.warn(w);
  });
  process.exitCode = await main(process.argv.slice(2));
} else {
  const r = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", thisFile, ...process.argv.slice(2)],
    { stdio: "inherit" },
  );
  process.exitCode = r.status ?? 1;
}
