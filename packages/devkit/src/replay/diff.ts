/**
 * Replay divergence diagnosis (ADR-0021).
 *
 * Supports:
 * - Two replays (`.json` or `.flr`): jumps to the last trusted matching checkpoint, then steps
 *   tick-by-tick to find the first divergent tick `T`, runs `dumpState` + `diffDumps` at `T`, and
 *   reports the commands applied at tick `T - 1`.
 * - One replay + one ADR-0020 browser engine hash artifact JSON: reports the first divergent
 *   checkpoint window between the replay and the engine report.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Command } from "@faultline/protocol";
import { type DumpDiff, diffDumps, dumpState } from "@faultline/sim/dump";
import { hex } from "../content/diff.ts";
import { type Checkpoint, parseReplayDoc, type ReplayConfig, type ReplayDoc, ReplayFormatError } from "./format.ts";
import { isBinaryReplay, parseReplayFile } from "./load.ts";
import { createSim, runDoc } from "./run.ts";

export interface EngineReplayEntry {
  checkpoints: Checkpoint[];
  elapsedMs?: number;
}

export interface EngineHashArtifact {
  engine: string;
  replays: Record<string, EngineReplayEntry>;
}

export interface ReplayCommandsAtTick {
  tick: number;
  a: Command[];
  b: Command[];
}

export interface ReplaysDiffResult {
  mode: "replays";
  identical: boolean;
  pathA: string;
  pathB: string;
  ticksA: number;
  ticksB: number;
  lastMatchingCheckpoint: number | null;
  firstDivergentTick: number | null;
  hashA: number | null;
  hashB: number | null;
  dumpDiff: DumpDiff | null;
  commands: ReplayCommandsAtTick | null;
  note?: string;
}

export interface EngineDiffResult {
  mode: "engine";
  identical: boolean;
  replay: string;
  engine: string;
  lastMatchingTick: number | null;
  firstDivergentTick: number | null;
  expectedHash: number | null;
  actualHash: number | null;
  window: { fromTick: number; toTick: number } | null;
  divergentCheckpoints: number;
  totalCheckpoints: number;
}

export type ReplayDiffResult = ReplaysDiffResult | EngineDiffResult;

type LoadedInput =
  { kind: "replay"; path: string; doc: ReplayDoc } | { kind: "artifact"; path: string; artifact: EngineHashArtifact };

function isEngineHashArtifact(raw: unknown): raw is EngineHashArtifact {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.engine !== "string") return false;
  if (!r.replays || typeof r.replays !== "object" || Array.isArray(r.replays)) return false;
  return true;
}

function loadInput(path: string): LoadedInput {
  if (!existsSync(path)) throw new ReplayFormatError(`${path}: file not found`);
  const bytes = readFileSync(path);
  if (isBinaryReplay(bytes)) return { kind: "replay", path, doc: parseReplayFile(bytes, basename(path)) };
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    throw new ReplayFormatError(`${path}: invalid JSON (${(err as Error).message})`);
  }
  if (isEngineHashArtifact(raw)) {
    return { kind: "artifact", path, artifact: raw };
  }
  return { kind: "replay", path, doc: parseReplayDoc(raw, basename(path)) };
}

function sameConfig(a: ReplayConfig, b: ReplayConfig): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.players === b.players &&
    a.startingSupply === b.startingSupply &&
    a.chargeTerraform === b.chargeTerraform
  );
}

function commandsMap(doc: ReplayDoc): Map<number, Command[]> {
  const map = new Map<number, Command[]>();
  for (const turn of doc.commands) {
    const existing = map.get(turn.tick);
    if (existing) existing.push(...turn.commands);
    else map.set(turn.tick, [...turn.commands]);
  }
  return map;
}

function commandsEqualBefore(a: ReplayDoc, b: ReplayDoc, limitTick: number): boolean {
  const mapA = commandsMap(a);
  const mapB = commandsMap(b);
  const ticks = new Set<number>();
  for (const t of mapA.keys()) if (t < limitTick) ticks.add(t);
  for (const t of mapB.keys()) if (t < limitTick) ticks.add(t);
  for (const t of ticks) {
    if (JSON.stringify(mapA.get(t) ?? []) !== JSON.stringify(mapB.get(t) ?? [])) return false;
  }
  return true;
}

function findLastTrustedCheckpoint(
  a: ReplayDoc,
  b: ReplayDoc,
  commonTicks: number,
): { tick: number; hash: number } | null {
  if (a.seed !== b.seed || !sameConfig(a.config, b.config)) return null;
  if (JSON.stringify(a.match?.descriptor) !== JSON.stringify(b.match?.descriptor)) return null;
  const bByTick = new Map(b.checkpoints.map((c) => [c.tick, c.hash]));
  const matching: Checkpoint[] = [];
  for (const c of a.checkpoints) {
    if (c.tick > commonTicks) continue;
    if (bByTick.get(c.tick) === c.hash) matching.push(c);
  }
  matching.sort((x, y) => x.tick - y.tick);
  let best: { tick: number; hash: number } | null = null;
  for (const c of matching) {
    if (commandsEqualBefore(a, b, c.tick)) best = c;
    else break;
  }
  return best;
}

interface LiveDivergence {
  tick: number;
  hashA: number;
  hashB: number;
  dumpDiff: DumpDiff;
  commands: ReplayCommandsAtTick | null;
}

function findLiveDivergence(
  docA: ReplayDoc,
  docB: ReplayDoc,
  commonTicks: number,
  trustedCheckpoint: { tick: number; hash: number } | null,
): LiveDivergence | "bad-checkpoint" | null {
  const simA = createSim(docA);
  const simB = createSim(docB);
  for (const t of docA.commands) if (t.tick < commonTicks) simA.enqueue(t.tick, t.commands);
  for (const t of docB.commands) if (t.tick < commonTicks) simB.enqueue(t.tick, t.commands);

  const mapA = commandsMap(docA);
  const mapB = commandsMap(docB);

  const buildDivergence = (tick: number, hashA: number, hashB: number): LiveDivergence => {
    const dumpDiff = diffDumps(dumpState(simA), dumpState(simB));
    const commands = tick > 0 ? { tick: tick - 1, a: mapA.get(tick - 1) ?? [], b: mapB.get(tick - 1) ?? [] } : null;
    return { tick, hashA, hashB, dumpDiff, commands };
  };

  if (trustedCheckpoint && trustedCheckpoint.tick > 0) {
    while (simA.tick < trustedCheckpoint.tick) {
      simA.step();
      simB.step();
    }
    const hA = simA.stateHash();
    const hB = simB.stateHash();
    if (hA !== trustedCheckpoint.hash || hB !== trustedCheckpoint.hash) {
      return "bad-checkpoint";
    }
  } else {
    const hA = simA.stateHash();
    const hB = simB.stateHash();
    if (hA !== hB) return buildDivergence(0, hA, hB);
  }

  while (simA.tick < commonTicks) {
    simA.step();
    simB.step();
    const hA = simA.stateHash();
    const hB = simB.stateHash();
    if (hA !== hB) return buildDivergence(simA.tick, hA, hB);
  }
  return null;
}

function diffReplayDocs(pathA: string, docA: ReplayDoc, pathB: string, docB: ReplayDoc): ReplaysDiffResult {
  const commonTicks = Math.min(docA.ticks, docB.ticks);
  let trusted = findLastTrustedCheckpoint(docA, docB, commonTicks);
  let live = findLiveDivergence(docA, docB, commonTicks, trusted);
  if (live === "bad-checkpoint") {
    trusted = null;
    live = findLiveDivergence(docA, docB, commonTicks, null);
  }
  if (live && live !== "bad-checkpoint") {
    return {
      mode: "replays",
      identical: false,
      pathA,
      pathB,
      ticksA: docA.ticks,
      ticksB: docB.ticks,
      lastMatchingCheckpoint: trusted ? trusted.tick : null,
      firstDivergentTick: live.tick,
      hashA: live.hashA,
      hashB: live.hashB,
      dumpDiff: live.dumpDiff,
      commands: live.commands,
    };
  }

  if (docA.ticks !== docB.ticks) {
    return {
      mode: "replays",
      identical: false,
      pathA,
      pathB,
      ticksA: docA.ticks,
      ticksB: docB.ticks,
      lastMatchingCheckpoint: trusted ? trusted.tick : null,
      firstDivergentTick: commonTicks,
      hashA: null,
      hashB: null,
      dumpDiff: null,
      commands: null,
      note: `states match through tick ${commonTicks}, but replay lengths differ (${docA.ticks} vs ${docB.ticks})`,
    };
  }

  const bByTick = new Map(docB.checkpoints.map((c) => [c.tick, c.hash]));
  const aCheckpoints = [...docA.checkpoints].sort((x, y) => x.tick - y.tick);
  for (const c of aCheckpoints) {
    if (!bByTick.has(c.tick)) continue;
    const bh = bByTick.get(c.tick);
    if (bh !== undefined && bh !== c.hash) {
      return {
        mode: "replays",
        identical: false,
        pathA,
        pathB,
        ticksA: docA.ticks,
        ticksB: docB.ticks,
        lastMatchingCheckpoint: trusted ? trusted.tick : null,
        firstDivergentTick: c.tick,
        hashA: c.hash,
        hashB: bh,
        dumpDiff: null,
        commands: null,
        note: "recorded checkpoints differ even though live re-simulation produced identical hashes",
      };
    }
  }

  return {
    mode: "replays",
    identical: true,
    pathA,
    pathB,
    ticksA: docA.ticks,
    ticksB: docB.ticks,
    lastMatchingCheckpoint: trusted ? trusted.tick : null,
    firstDivergentTick: null,
    hashA: null,
    hashB: null,
    dumpDiff: null,
    commands: null,
  };
}

function resolveArtifactEntry(
  artifactPath: string,
  artifact: EngineHashArtifact,
  replayPath: string,
  doc: ReplayDoc,
): { key: string; entry: EngineReplayEntry } {
  const candidates = [basename(replayPath), `${doc.name}.json`, doc.name];
  for (const key of candidates) {
    if (Object.hasOwn(artifact.replays, key)) return { key, entry: artifact.replays[key] };
  }
  const available = Object.keys(artifact.replays).sort().join(", ") || "(none)";
  throw new ReplayFormatError(
    `${artifactPath}: replay "${basename(replayPath)}" not found in artifact for engine "${artifact.engine}" (available: ${available})`,
  );
}

function diffReplayAgainstEngine(
  replayPath: string,
  doc: ReplayDoc,
  artifactPath: string,
  artifact: EngineHashArtifact,
): EngineDiffResult {
  const { key, entry } = resolveArtifactEntry(artifactPath, artifact, replayPath, doc);
  const expected = [...(doc.checkpoints.length > 0 ? doc.checkpoints : runDoc(doc).checkpoints)].sort(
    (x, y) => x.tick - y.tick,
  );
  const actualByTick = new Map((entry.checkpoints ?? []).map((c) => [c.tick, c.hash]));

  let lastMatchingTick: number | null = null;
  let firstDivergentTick: number | null = null;
  let expectedHash: number | null = null;
  let actualHash: number | null = null;
  let divergentCheckpoints = 0;

  for (const exp of expected) {
    const got = actualByTick.get(exp.tick);
    if (got === exp.hash) {
      if (firstDivergentTick === null) lastMatchingTick = exp.tick;
    } else {
      divergentCheckpoints++;
      if (firstDivergentTick === null) {
        firstDivergentTick = exp.tick;
        expectedHash = exp.hash;
        actualHash = got ?? null;
      }
    }
  }

  return {
    mode: "engine",
    identical: divergentCheckpoints === 0,
    replay: key,
    engine: artifact.engine,
    lastMatchingTick,
    firstDivergentTick,
    expectedHash,
    actualHash,
    window: firstDivergentTick === null ? null : { fromTick: lastMatchingTick ?? 0, toTick: firstDivergentTick },
    divergentCheckpoints,
    totalCheckpoints: expected.length,
  };
}

/** Diffs two replays or one replay against an ADR-0020 engine hash artifact. */
export function diffReplays(pathA: string, pathB: string): ReplayDiffResult {
  const a = loadInput(pathA);
  const b = loadInput(pathB);
  if (a.kind === "replay" && b.kind === "replay") {
    return diffReplayDocs(a.path, a.doc, b.path, b.doc);
  }
  if (a.kind === "replay" && b.kind === "artifact") {
    return diffReplayAgainstEngine(a.path, a.doc, b.path, b.artifact);
  }
  if (a.kind === "artifact" && b.kind === "replay") {
    return diffReplayAgainstEngine(b.path, b.doc, a.path, a.artifact);
  }
  throw new ReplayFormatError("cannot diff two engine hash artifacts without a replay file");
}

function fmtHash(h: number | null): string {
  return h === null ? "missing" : hex(h);
}

/** Formats a `ReplayDiffResult` for human-readable CLI output. */
export function formatReplayDiff(res: ReplayDiffResult): string {
  if (res.mode === "engine") {
    if (res.identical) {
      return `MATCH  ${res.replay} matches engine ${res.engine} (${res.totalCheckpoints} checkpoints)`;
    }
    const win = res.window ? ` (window ticks ${res.window.fromTick}..${res.window.toTick})` : "";
    return [
      `DIVERGED  ${res.replay} vs engine ${res.engine}`,
      `  first divergent tick: ${res.firstDivergentTick}${win}`,
      `  expected: ${fmtHash(res.expectedHash)}  actual: ${fmtHash(res.actualHash)}`,
      `  divergent checkpoints: ${res.divergentCheckpoints}/${res.totalCheckpoints}`,
    ].join("\n");
  }

  if (res.identical) {
    return `MATCH  ${res.pathA} and ${res.pathB} are identical (${res.ticksA} ticks)`;
  }

  const lines: string[] = [
    `DIVERGED  ${res.pathA} vs ${res.pathB}`,
    `  first divergent tick: ${res.firstDivergentTick}`,
  ];
  if (res.lastMatchingCheckpoint !== null) {
    lines.push(`  last matching checkpoint: tick ${res.lastMatchingCheckpoint}`);
  }
  if (res.hashA !== null || res.hashB !== null) {
    lines.push(`  hashA: ${fmtHash(res.hashA)}  hashB: ${fmtHash(res.hashB)}`);
  }
  if (res.note) lines.push(`  note: ${res.note}`);
  if (res.commands) {
    lines.push(`  commands applied at tick ${res.commands.tick}:`);
    lines.push(`    A (${res.commands.a.length}): ${JSON.stringify(res.commands.a)}`);
    lines.push(`    B (${res.commands.b.length}): ${JSON.stringify(res.commands.b)}`);
  }
  if (res.dumpDiff) {
    lines.push(`  differing sections (${res.dumpDiff.sections.length}):`);
    for (const s of res.dumpDiff.sections) {
      const lenNote = s.lengthA !== undefined && s.lengthB !== undefined ? ` (len ${s.lengthA} vs ${s.lengthB})` : "";
      lines.push(`    ${s.name}: ${s.totalDiffs} diff(s)${lenNote}`);
      for (const d of s.diffs) {
        lines.push(`      [${d.index}] ${d.a} -> ${d.b}`);
      }
      if (s.totalDiffs > s.diffs.length) {
        lines.push(`      ... (${s.totalDiffs - s.diffs.length} more)`);
      }
    }
  }
  return lines.join("\n");
}
