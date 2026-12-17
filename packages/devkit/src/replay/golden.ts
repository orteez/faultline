/**
 * Golden replay suite (ADR-0013 "determinism guard", WORKSTREAMS §3 "golden replays = integration contract").
 * Files: packages/devkit/golden/*.json. Each pins seed + commands + expected hashes at checkpoints.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONTENT_VERSION } from "@faultline/content";
import { decodeCommand, encodeCommand } from "@faultline/protocol";
import { SIM_VERSION } from "@faultline/sim";
import { repoRoot } from "../paths.ts";
import { parseReplayDoc, type ReplayDoc, stringifyReplayDoc } from "./format.ts";
import { currentVersions, record } from "./record.ts";
import { type CheckpointMismatch, compareCheckpoints, runDoc } from "./run.ts";
import { SCENARIOS } from "./scenarios.ts";
import { parseScript, type Script } from "./script.ts";

export const DETERMINISM_CHANGED = "determinism changed: bump SIM_VERSION and run `pnpm fl golden update`";

export interface GoldenFile {
  file: string;
  path: string;
  doc: ReplayDoc;
}

export interface GoldenCheck {
  file: string;
  ok: boolean;
  mismatches: CheckpointMismatch[];
  /** Human-readable verdict; for failures always contains an actionable instruction. */
  message: string;
  ticksPerSec: number;
}

/**
 * Writes a golden and formats it with the repo's Biome (so `pnpm lint` stays clean on generated files).
 * Formatting is cosmetic: goldens are always compared as parsed JSON.
 */
export function writeGoldenFile(path: string, doc: ReplayDoc): void {
  writeFileSync(path, stringifyReplayDoc(doc));
  const biome = join(repoRoot(), "node_modules/.bin/biome");
  if (existsSync(biome)) spawnSync(biome, ["format", "--write", path], { cwd: repoRoot(), stdio: "ignore" });
}

export function listGoldens(dir: string): GoldenFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((file) => {
      const path = join(dir, file);
      return { file, path, doc: parseReplayDoc(JSON.parse(readFileSync(path, "utf8")), file) };
    });
}

/** Every command must survive the real wire codec (catches hand-edited goldens). */
function wireProblems(doc: ReplayDoc): string[] {
  const out: string[] = [];
  for (const t of doc.commands)
    for (const c of t.commands) {
      try {
        const back = decodeCommand(encodeCommand(c));
        if (JSON.stringify(back) !== JSON.stringify(c))
          out.push(`tick ${t.tick}: command does not round-trip the wire codec: ${JSON.stringify(c)}`);
      } catch (e) {
        out.push(`tick ${t.tick}: unencodable command (${(e as Error).message}): ${JSON.stringify(c)}`);
      }
    }
  return out;
}

const hex = (n: number | undefined) => (n === undefined ? "missing" : `0x${(n >>> 0).toString(16).padStart(8, "0")}`);

export function checkGolden(g: GoldenFile): GoldenCheck {
  const wire = wireProblems(g.doc);
  if (wire.length) {
    return {
      file: g.file,
      ok: false,
      mismatches: [],
      ticksPerSec: 0,
      message: `invalid commands:\n  ${wire.join("\n  ")}`,
    };
  }
  const run = runDoc(g.doc);
  const mismatches = compareCheckpoints(g.doc.checkpoints, run.checkpoints);
  if (mismatches.length === 0)
    return { file: g.file, ok: true, mismatches, ticksPerSec: run.ticksPerSec, message: "ok" };
  const first = mismatches[0];
  const where = `first divergence at tick ${first.tick}: expected ${hex(first.expected)}, got ${hex(first.actual)} (${mismatches.length}/${g.doc.checkpoints.length} checkpoints differ)`;
  const recorded = g.doc.versions;
  let message: string;
  if (recorded.sim !== SIM_VERSION)
    message = `SIM_VERSION was bumped (${recorded.sim} → ${SIM_VERSION}) but this golden is stale: run \`pnpm fl golden update\`\n  ${where}`;
  else if (recorded.content !== CONTENT_VERSION)
    message = `content data changed (CONTENT_VERSION ${hex(recorded.content)} → ${hex(CONTENT_VERSION)}) and it affects the sim: review \`pnpm fl content diff <base>\`, then run \`pnpm fl golden update\`\n  ${where}`;
  else
    message = `${DETERMINISM_CHANGED}\n  ${where}\n  If the change was NOT meant to alter simulation results, it is a determinism bug: bisect with \`pnpm fl replay run ${g.path} --every 1\`.`;
  return { file: g.file, ok: false, mismatches, ticksPerSec: run.ticksPerSec, message };
}

export interface UpdateResult {
  file: string;
  status: "unchanged" | "updated" | "refused";
  message: string;
}

/**
 * Re-records checkpoints (commands are kept verbatim). Refuses when hashes moved but the golden was
 * recorded with the current SIM_VERSION — that is exactly the "forgot to bump" case — unless `force`.
 */
export function updateGolden(g: GoldenFile, force = false): UpdateResult {
  const run = runDoc(g.doc);
  const moved = compareCheckpoints(g.doc.checkpoints, run.checkpoints).length > 0 || g.doc.checkpoints.length === 0;
  const versions = currentVersions();
  const versionsStale = JSON.stringify(versions) !== JSON.stringify(g.doc.versions);
  if (!moved && !versionsStale) return { file: g.file, status: "unchanged", message: "up to date" };
  const sameVersions = g.doc.versions.sim === SIM_VERSION && g.doc.versions.content === CONTENT_VERSION;
  if (moved && sameVersions && g.doc.checkpoints.length > 0 && !force) {
    return {
      file: g.file,
      status: "refused",
      message: `hashes changed but SIM_VERSION is still ${SIM_VERSION}. Bump SIM_VERSION in packages/sim/src/constants.ts first (ADR-0013), or pass --force if the golden itself was wrong.`,
    };
  }
  const next: ReplayDoc = { ...g.doc, versions, checkpoints: run.checkpoints };
  writeGoldenFile(g.path, next);
  return { file: g.file, status: "updated", message: moved ? "hashes re-recorded" : "version stamp refreshed" };
}

export function createGolden(dir: string, script: Script, name: string, force = false): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  if (existsSync(path) && !force) throw new Error(`${path} already exists (use --force to overwrite)`);
  writeGoldenFile(path, record(script, { name }));
  return path;
}

/** Names of the checked-in golden command scripts (`<scriptDir>/<name>.json`), sorted. */
export function listGoldenScripts(scriptDir: string): string[] {
  if (!existsSync(scriptDir)) return [];
  return readdirSync(scriptDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

/**
 * Resolves the source of `fl golden create <arg>`: a built-in scenario, a checked-in golden
 * script (`<scriptDir>/<arg>.json`), or a path to any script file.
 */
export function loadGoldenSource(arg: string, scriptDir: string): Script {
  const builtin = SCENARIOS[arg];
  if (builtin) return builtin();
  const checkedIn = join(scriptDir, `${arg}.json`);
  const path = existsSync(checkedIn) ? checkedIn : arg;
  return parseScript(JSON.parse(readFileSync(path, "utf8")));
}
