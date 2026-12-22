/**
 * `.flr` files (FLR2, ADR-0027): gzip around the `@faultline/protocol` codec, the bridge to and from
 * devkit's ReplayDoc, and the playback verifier.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { CONTENT } from "@faultline/content";
import { decodeMap, toSimMap } from "@faultline/map";
import {
  type Command,
  decodeReplay,
  encodeReplay,
  MAX_REPLAY_BYTES,
  type MatchDescriptor,
  PROCEDURAL_MAP_ID,
  PROCEDURAL_MAP_SIZE,
  type Replay,
  ReplayCodecError,
  type ReplayName,
  ReplayResult,
  simConfigFromDescriptor,
} from "@faultline/protocol";
import { HASH_INTERVAL_TICKS, type Sim, type SimConfig, type SimMap } from "@faultline/sim";
import { paths } from "../paths.ts";
import { newSimFromConfig } from "../sim-adapter.ts";
import { GOLDEN_FORMAT, type ReplayDoc, ReplayFormatError, type Turn, type Versions } from "./format.ts";
import { currentVersions } from "./record.ts";

export interface MapOptions {
  /** FMAP bytes to use when the file embeds none. */
  map?: Uint8Array;
  /** Where the shipped maps live (default: the repo's maps/). */
  mapsDir?: string;
}

/** gzip(FLR2). */
export function writeFlr(replay: Replay): Uint8Array {
  try {
    return gzipSync(encodeReplay(replay), { level: 9 });
  } catch (e) {
    if (e instanceof ReplayCodecError) throw new ReplayFormatError(e.message);
    throw e;
  }
}

/** Reads a gzipped (or already inflated) FLR2 file. Throws only ReplayFormatError. */
export function readFlr(file: Uint8Array, name = "replay.flr"): Replay {
  let raw = file;
  if (file[0] === 0x1f && file[1] === 0x8b) {
    try {
      raw = gunzipSync(file, { maxOutputLength: MAX_REPLAY_BYTES });
    } catch (e) {
      throw new ReplayFormatError(`${name}: invalid gzip stream (${(e as Error).message})`);
    }
  }
  try {
    return decodeReplay(raw);
  } catch (e) {
    if (e instanceof ReplayCodecError) throw new ReplayFormatError(`${name}: ${e.message}`);
    throw e;
  }
}

function fnv1a(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}

/**
 * Builds the sim config for a descriptor, resolving the map by id AND hash: embedded bytes, then
 * `opts.map`, then the shipped maps. Throws ReplayFormatError; never substitutes another map.
 */
export function resolveSimConfig(descriptor: MatchDescriptor, opts: MapOptions = {}): SimConfig {
  const { id, hash } = descriptor.map;
  if (id === PROCEDURAL_MAP_ID) return simConfigFromDescriptor<SimMap>(descriptor, null);
  let bytes = opts.map;
  if (!bytes) {
    const path = join(opts.mapsDir ?? join(paths.root, "maps"), `${id}.fmap`);
    if (!existsSync(path)) throw new ReplayFormatError(`map "${id}" is not embedded and was not found at ${path}`);
    bytes = readFileSync(path);
  }
  const actual = fnv1a(bytes);
  if (actual !== hash) {
    throw new ReplayFormatError(`map "${id}" hash mismatch: replay needs ${hex8(hash)}, found ${hex8(actual)}`);
  }
  try {
    const map = decodeMap(new Uint8Array(bytes));
    return simConfigFromDescriptor(descriptor, { sim: toSimMap(map), biome: map.meta.biome });
  } catch (e) {
    throw new ReplayFormatError(`map "${id}": ${(e as Error).message}`);
  }
}

const hex8 = (n: number) => `0x${n.toString(16).padStart(8, "0")}`;

function createReplaySim(seed: number, config: SimConfig): Sim {
  try {
    return newSimFromConfig({ ...config, seed });
  } catch (e) {
    throw new ReplayFormatError(`cannot build the match: ${(e as Error).message}`);
  }
}

export type ReplayProblem = "versions" | "map" | "setup" | "tick0" | "checkpoint" | "finalHash";

export type ReplayVerdict =
  | { ok: true; ticks: number; checkpoints: number; finalHash: number }
  | { ok: false; problem: ReplayProblem; tick?: number; message: string };

/** ADR-0027 §4: versions, map hash, tick 0, then every checkpoint. Stops at the first mismatch. */
export function verifyReplay(replay: Replay, opts: MapOptions = {}): ReplayVerdict {
  const need = replay.descriptor.versions;
  const have: Versions = currentVersions();
  if (need.sim !== have.sim || need.protocol !== have.protocol || need.content !== have.content) {
    const triple = (v: Versions) => `sim ${v.sim} / protocol ${v.protocol} / content ${hex8(v.content)}`;
    return { ok: false, problem: "versions", message: `replay needs ${triple(need)}; this build is ${triple(have)}` };
  }
  let sim: Sim;
  try {
    const config = resolveSimConfig(replay.descriptor, { ...opts, map: replay.map ?? opts.map });
    sim = createReplaySim(replay.descriptor.seed, config);
  } catch (e) {
    if (!(e instanceof ReplayFormatError)) throw e;
    return { ok: false, problem: e.message.startsWith("map ") ? "map" : "setup", message: e.message };
  }

  const outOfSync = (problem: ReplayProblem, expected: number): ReplayVerdict => ({
    ok: false,
    problem,
    tick: sim.tick,
    message: `out of sync at tick ${sim.tick}: recorded ${hex8(expected)}, got ${hex8(sim.stateHash())}`,
  });
  for (const t of replay.turns) sim.enqueue(t.tick, t.commands);
  for (const c of replay.checkpoints) {
    while (sim.tick < c.tick) sim.step();
    if (sim.stateHash() !== c.hash) return outOfSync(c.tick === 0 ? "tick0" : "checkpoint", c.hash);
  }
  while (sim.tick < replay.endTick) sim.step();
  if (replay.finalHash !== 0 && sim.stateHash() !== replay.finalHash) return outOfSync("finalHash", replay.finalHash);
  return { ok: true, ticks: replay.endTick, checkpoints: replay.checkpoints.length, finalHash: sim.stateHash() };
}

export interface RecordReplayOptions extends MapOptions {
  turns?: Turn[];
  ticks: number;
  hashInterval?: number;
  names?: ReplayName[];
  /** Store the FMAP in the file (for maps that do not ship with the game). */
  embedMap?: boolean;
}

/** Simulates a descriptor and records it, with a checkpoint every `hashInterval` ticks. */
export function recordReplay(descriptor: MatchDescriptor, o: RecordReplayOptions): Replay {
  const sim = createReplaySim(descriptor.seed, resolveSimConfig(descriptor, o));
  const turns = (o.turns ?? []).filter((t) => t.tick < o.ticks);
  for (const t of turns) sim.enqueue(t.tick, t.commands);
  const every = o.hashInterval ?? HASH_INTERVAL_TICKS;
  const checkpoints = [{ tick: 0, hash: sim.stateHash() }];
  while (sim.tick < o.ticks) {
    sim.step();
    if (sim.tick % every === 0 || sim.tick === o.ticks) checkpoints.push({ tick: sim.tick, hash: sim.stateHash() });
  }
  const outcome = sim.outcome;
  const replay: Replay = {
    descriptor,
    startedAtUnixMs: 0,
    names: o.names ?? [],
    turns,
    checkpoints,
    endTick: o.ticks,
    result: outcome
      ? { elimination: ReplayResult.Elimination, control: ReplayResult.Control, timeout: ReplayResult.Timeout }[
          outcome.reason
        ]
      : ReplayResult.Unknown,
    winnerTeam: outcome?.winnerTeam ?? -1,
    finalHash: checkpoints[checkpoints.length - 1].hash,
  };
  if (o.embedMap && o.map) replay.map = o.map;
  return replay;
}

/** The FLR2 view of a replay as a devkit ReplayDoc, so `run` and `diff` treat both file kinds alike. */
export function replayToDoc(replay: Replay, name: string, opts: MapOptions = {}): ReplayDoc {
  const d = replay.descriptor;
  const simConfig = resolveSimConfig(d, { ...opts, map: replay.map ?? opts.map });
  const checkpoints = [...replay.checkpoints];
  if (replay.finalHash !== 0 && checkpoints.at(-1)?.tick !== replay.endTick) {
    checkpoints.push({ tick: replay.endTick, hash: replay.finalHash });
  }
  return {
    format: GOLDEN_FORMAT,
    name,
    description: "",
    versions: { ...d.versions },
    seed: d.seed,
    mode: d.mode,
    config: {
      width: simConfig.map?.width ?? simConfig.width ?? PROCEDURAL_MAP_SIZE,
      height: simConfig.map?.height ?? simConfig.height ?? PROCEDURAL_MAP_SIZE,
      players: d.slots.length,
      startingSupply: d.rules.startingSupply,
      ...(d.rules.fog ? { fog: true } : {}),
    },
    ticks: replay.endTick,
    hashInterval: HASH_INTERVAL_TICKS,
    commands: replay.turns,
    checkpoints,
    match: { descriptor: d, simConfig },
  };
}

/**
 * A scripted (procedural, default-leader) ReplayDoc as an FLR2 replay. Refuses a config that a
 * MatchDescriptor cannot express, so the file always plays back to the same hashes.
 */
export function docToReplay(doc: ReplayDoc): Replay {
  if (doc.match) throw new ReplayFormatError(`${doc.name}: already an FLR2 replay`);
  const { width, height, players, startingSupply, chargeTerraform, fog, ...rest } = doc.config;
  const mode = players === 2 ? "1v1" : players === 4 ? "2v2" : players === 6 ? "3v3" : undefined;
  if (
    !mode ||
    width !== PROCEDURAL_MAP_SIZE ||
    height !== PROCEDURAL_MAP_SIZE ||
    chargeTerraform === false ||
    Object.keys(rest).length > 0
  ) {
    throw new ReplayFormatError(
      `${doc.name}: FLR2 needs 2, 4 or 6 players on a ${PROCEDURAL_MAP_SIZE}x${PROCEDURAL_MAP_SIZE} map with charged terraform; write .json instead`,
    );
  }
  // The sim's own defaults for unnamed players: leaders alternate factions, teams alternate.
  const leader = (slot: number) => {
    const faction = slot % 2 === 0 ? "vanguard" : "verdant";
    return (CONTENT.leaders.find((l) => l.faction === faction) ?? CONTENT.leaders[0]).id;
  };
  const turns = new Map<number, Command[]>();
  for (const t of doc.commands) {
    if (t.tick < doc.ticks) turns.set(t.tick, [...(turns.get(t.tick) ?? []), ...t.commands]);
  }
  const checkpoints = doc.checkpoints.filter((c) => c.tick <= doc.ticks);
  const last = checkpoints.at(-1);
  return {
    descriptor: {
      v: 1,
      matchId: "local",
      versions: { ...doc.versions },
      seed: doc.seed,
      mode,
      map: { id: PROCEDURAL_MAP_ID, hash: 0 },
      slots: Array.from({ length: players }, (_, slot) => ({
        slot,
        team: slot % 2,
        leader: leader(slot),
        controller: "human" as const,
      })),
      rules: {
        disasters: "off",
        startingSupply: startingSupply ?? CONTENT.rules.startingSupply,
        allowUnitlessTerraform: true,
        fog: fog ?? false,
      },
    },
    startedAtUnixMs: 0,
    names: [],
    turns: [...turns].map(([tick, commands]) => ({ tick, commands })),
    checkpoints,
    endTick: doc.ticks,
    result: ReplayResult.Unknown,
    winnerTeam: -1,
    finalHash: last?.tick === doc.ticks ? last.hash : 0,
  };
}
